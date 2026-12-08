// Z.AI text-to-image: cogview-3-flash (free tier, one concurrent request per account).
// The Vercel Hobby plan caps function execution at 10s, so the generated image is only
// embedded as base64 when the download finishes within 3s; otherwise the direct URL is
// returned so the response is not cut off.

const ZAI_ENDPOINTS = [
  'https://api.z.ai/api/paas/v4/images/generations',
  'https://open.bigmodel.cn/api/paas/v4/images/generations',
];
const MODEL = 'cogview-3-flash';
const IMAGE_SIZE = '1024x1024';
const MAX_PROMPT_CHARS = 400;
const RATE_LIMIT_DELAY_MS = 2000;
const RATE_LIMIT_RETRIES = 2;
// Generation + 3s download must stay below the 10s function limit.
const GENERATE_TIMEOUT_MS = 7_000;
const IMAGE_FETCH_TIMEOUT_MS = 3_000;

type HandlerRequest = {
  method?: string;
  body?: { prompt?: unknown } | string;
};

type HandlerResponse = {
  status: (code: number) => HandlerResponse;
  json: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => unknown;
};

type ZaiResponse = {
  data?: Array<{ url?: unknown }>;
  error?: { code?: unknown; message?: unknown };
  code?: unknown;
  message?: unknown;
};

class ZaiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ZaiError';
    this.status = status;
  }
}

function apiKeys(): string[] {
  return (process.env.ZAI_API_KEY || '')
    .split(',')
    .map((key) => key.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function cleanPrompt(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Array.from keeps surrogate pairs (emoji) intact when cutting at 400 characters.
  return Array.from(cleaned).slice(0, MAX_PROMPT_CHARS).join('').trim();
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function upstreamMessage(data: ZaiResponse | null): string {
  if (!data) return '';
  if (typeof data.error?.message === 'string' && data.error.message) return data.error.message;
  if (typeof data.message === 'string' && data.message) return data.message;
  if (typeof data.error?.code === 'string' && data.error.code) return data.error.code;
  if (typeof data.code === 'string' && data.code) return data.code;
  return '';
}

async function requestGeneration(endpoint: string, apiKey: string, prompt: string): Promise<string> {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model: MODEL, prompt, size: IMAGE_SIZE }),
    signal: AbortSignal.timeout(GENERATE_TIMEOUT_MS),
  });

  const data = (await response.json().catch(() => null)) as ZaiResponse | null;

  if (!response.ok) {
    const upstream = upstreamMessage(data);
    console.warn(`[api/image] ${endpoint} responded ${response.status}${upstream ? `: ${upstream.slice(0, 160)}` : ''}`);
    throw new ZaiError(response.status, upstream || `HTTP ${response.status}`);
  }

  const url = data?.data?.[0]?.url;
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new ZaiError(502, upstreamMessage(data) || 'لم يُرجع محرك الصور رابطاً صالحاً.');
  }
  return url;
}

async function requestWithRateLimitRetry(endpoint: string, apiKey: string, prompt: string): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestGeneration(endpoint, apiKey, prompt);
    } catch (error) {
      if (error instanceof ZaiError && error.status === 429 && attempt < RATE_LIMIT_RETRIES) {
        await wait(RATE_LIMIT_DELAY_MS);
        continue;
      }
      throw error;
    }
  }
}

async function generateImageUrl(prompt: string, keys: string[]): Promise<string> {
  let lastError: unknown = null;
  for (const key of keys) {
    for (const endpoint of ZAI_ENDPOINTS) {
      try {
        return await requestWithRateLimitRetry(endpoint, key, prompt);
      } catch (error) {
        lastError = error;
        // 401/404 may mean the key belongs to the other regional endpoint; try the fallback.
        if (error instanceof ZaiError && (error.status === 401 || error.status === 404)) continue;
        break;
      }
    }
  }
  throw lastError ?? new ZaiError(502, 'تعذّر الاتصال بمحرك الصور.');
}

async function downloadAsDataUrl(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new ZaiError(502, `تعذّر تحميل الصورة الناتجة (HTTP ${response.status}).`);
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const mime = contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/jpeg';
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) throw new ZaiError(502, 'وصلت صورة فارغة من محرك الصور.');
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function errorPayload(error: unknown): { status: number; message: string } {
  if (error instanceof ZaiError) {
    const status = error.status >= 400 && error.status <= 599 ? error.status : 502;
    return { status, message: error.message || `HTTP ${error.status}` };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { status: 502, message: message || 'تعذّر الاتصال بمحرك الصور.' };
}

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {};
  const prompt = cleanPrompt((body as { prompt?: unknown }).prompt);
  if (!prompt) {
    return res.status(400).json({ error: 'يرجى إرسال وصف الصورة المطلوب.' });
  }

  const keys = apiKeys();
  if (keys.length === 0) {
    return res.status(500).json({ error: 'مفتاح ZAI_API_KEY غير مضاف في Vercel' });
  }

  let imageUrl: string;
  try {
    imageUrl = await generateImageUrl(prompt, keys);
  } catch (error) {
    console.error('[api/image] generation failed:', error);
    const mapped = errorPayload(error);
    return res.status(mapped.status).json({ error: mapped.message });
  }

  // The hosted URL expires shortly, so embed the bytes when the 3s budget allows;
  // otherwise hand the direct URL to the client before Vercel kills the response.
  try {
    const image = await downloadAsDataUrl(imageUrl);
    return res.status(200).json({ image });
  } catch (error) {
    console.warn('[api/image] returning direct URL:', error instanceof Error ? error.message : error);
    return res.status(200).json({ imageUrl });
  }
}
