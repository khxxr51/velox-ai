// Official Z.AI text-to-image endpoint. cogview-3-flash is the free model; the account allows a
// single concurrent request, so a 429 waits 2s and retries (twice) before the next key is tried.
// The generated URL is temporary, so the image is downloaded here and returned as a data URL.

const ZAI_ENDPOINT = 'https://api.z.ai/api/paas/v4/images/generations';
const MODEL = 'cogview-3-flash';
const IMAGE_SIZE = '1024x1024';
const MAX_PROMPT_CHARS = 500;
const RATE_LIMIT_DELAY_MS = 2000;
const RATE_LIMIT_RETRIES = 2;
const GENERATE_TIMEOUT_MS = 20_000;
const IMAGE_FETCH_TIMEOUT_MS = 20_000;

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
    .map((key) => key.trim())
    .filter(Boolean);
}

function cleanPrompt(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\u0000/g, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PROMPT_CHARS);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestGeneration(apiKey: string, prompt: string): Promise<string> {
  const response = await fetch(ZAI_ENDPOINT, {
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
    const upstream =
      typeof data?.error?.message === 'string'
        ? data.error.message
        : typeof data?.message === 'string'
          ? data.message
          : '';
    console.warn(`[api/image] Z.AI responded ${response.status}${upstream ? `: ${upstream.slice(0, 160)}` : ''}`);
    throw new ZaiError(response.status, upstream || `HTTP ${response.status}`);
  }

  const url = data?.data?.[0]?.url;
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    throw new ZaiError(502, 'لم يُرجع محرك الصور رابطاً صالحاً.');
  }
  return url;
}

async function generateImageUrl(prompt: string, keys: string[]): Promise<string> {
  let lastError: unknown = null;
  for (const key of keys) {
    for (let attempt = 0; attempt <= RATE_LIMIT_RETRIES; attempt++) {
      if (attempt > 0) await wait(RATE_LIMIT_DELAY_MS);
      try {
        return await requestGeneration(key, prompt);
      } catch (error) {
        lastError = error;
        const retryable = error instanceof ZaiError && error.status === 429;
        if (retryable && attempt < RATE_LIMIT_RETRIES) continue;
        break;
      }
    }
  }
  throw lastError ?? new ZaiError(502, 'تعذّر الاتصال بمحرك الصور.');
}

// The hosted URL expires shortly after generation, so the bytes are fetched now and embedded as
// a data URL the client can store in its gallery immediately.
async function downloadAsDataUrl(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new ZaiError(502, 'تعذّر تحميل الصورة الناتجة من محرك الصور.');
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const mime = contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/jpeg';
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length === 0) throw new ZaiError(502, 'وصلت صورة فارغة من محرك الصور.');
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function mapError(error: unknown): { status: number; message: string } {
  if (error instanceof ZaiError) {
    if (error.status === 429) {
      return { status: 429, message: 'خدمة الصور مزدحمة حالياً. أعد المحاولة بعد لحظات.' };
    }
    if (error.status === 401 || error.status === 403) {
      return { status: 403, message: 'تعذّر التحقق من مفتاح Z.AI. راجع إعدادات المفتاح.' };
    }
    if (/sensitive|unsafe|敏感|不安全/i.test(error.message)) {
      return { status: 400, message: 'رفض المحرك هذا الوصف. جرّب وصفاً مختلفاً.' };
    }
    return { status: 502, message: 'تعذّر توليد الصورة الآن. أعد المحاولة بعد لحظات.' };
  }
  const raw = error instanceof Error ? error.message : String(error);
  console.error('[api/image] unexpected error:', raw);
  return { status: 502, message: 'تعذّر الاتصال بمحرك الصور. أعد المحاولة بعد لحظات.' };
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
    return res.status(500).json({ error: 'مفتاح Z.AI غير مهيأ على الخادم.' });
  }

  try {
    const imageUrl = await generateImageUrl(prompt, keys);
    const image = await downloadAsDataUrl(imageUrl);
    return res.status(200).json({ image });
  } catch (error) {
    const mapped = mapError(error);
    return res.status(mapped.status).json({ error: mapped.message });
  }
}
