// Image generation with automatic failover:
// 1. Cloudflare Workers AI (flux-1-schnell) — fast, but the daily free quota is small.
// 2. Agnes AI — silent fallback when Cloudflare fails or is rate limited; walks a model
//    ladder because the exact model id available varies per account.
// The Vercel Hobby plan caps functions at 10s, so Cloudflare gets only 4.5s and any direct
// image URL is handed to the client after a 2s download budget instead of blocking further.

const CLOUDFLARE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const CLOUDFLARE_STEPS = 4;
const CLOUDFLARE_TIMEOUT_MS = 4_500;

const AGNES_ENDPOINT = 'https://apihub.agnes-ai.com/v1/images/generations';
const AGNES_MODELS = ['agnes-image-2.1-flash', 'agnes-image-2.0-flash', 'agnes-image'];
const AGNES_TIMEOUT_MS = 5_000;
const AGNES_RETRY_DELAY_MS = 1_500;
const AGNES_RETRY_LIMIT = 1;

const IMAGE_URL_FETCH_TIMEOUT_MS = 2_000;
const MAX_PROMPT_CHARS = 450;

type HandlerRequest = {
  method?: string;
  body?: { prompt?: unknown } | string;
};

type HandlerResponse = {
  status: (code: number) => HandlerResponse;
  json: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => unknown;
};

type CloudflareError = { code?: unknown; message?: unknown };

type CloudflareResponse = {
  success?: boolean;
  errors?: CloudflareError[];
  result?: { image?: unknown } | string;
};

type CloudflareAccount = { accountId: string; token: string };

type AgnesResponse = {
  data?: Array<{ b64_json?: unknown; url?: unknown }> | { b64_json?: unknown; url?: unknown };
  result?: { b64_json?: unknown; url?: unknown };
  error?: { message?: unknown } | string;
  message?: unknown;
};

type ImageResult = { image?: string; imageUrl?: string };

class ImageError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ImageError';
    this.status = status;
  }
}

function splitList(value: string | undefined): string[] {
  return (value || '')
    .split(',')
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function cloudflareAccounts(): CloudflareAccount[] {
  const ids = splitList(process.env.CLOUDFLARE_ACCOUNT_ID);
  const tokens = splitList(process.env.CLOUDFLARE_API_TOKEN);
  if (ids.length === 0 || tokens.length === 0) return [];
  const count = Math.max(ids.length, tokens.length);
  const accounts: CloudflareAccount[] = [];
  for (let i = 0; i < count; i++) {
    const accountId = ids[i] ?? (ids.length === 1 ? ids[0] : undefined);
    const token = tokens[i] ?? (tokens.length === 1 ? tokens[0] : undefined);
    if (accountId && token) accounts.push({ accountId, token });
  }
  return accounts;
}

function agnesKeys(): string[] {
  return splitList(process.env.AGNES_API_KEY);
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
  // Array.from keeps surrogate pairs (emoji) intact when cutting at 450 characters.
  return Array.from(cleaned).slice(0, MAX_PROMPT_CHARS).join('').trim();
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- Cloudflare Workers AI ----------

function upstreamMessage(data: CloudflareResponse | null): string {
  if (!data || !Array.isArray(data.errors)) return '';
  return data.errors
    .map((entry) => (typeof entry?.message === 'string' ? entry.message : ''))
    .filter(Boolean)
    .join(' | ');
}

function cloudflareEndpoint(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${CLOUDFLARE_MODEL}`;
}

async function requestCloudflare(account: CloudflareAccount, prompt: string): Promise<string> {
  const response = await fetch(cloudflareEndpoint(account.accountId), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${account.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prompt, steps: CLOUDFLARE_STEPS }),
    signal: AbortSignal.timeout(CLOUDFLARE_TIMEOUT_MS),
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  if (contentType.includes('application/json')) {
    const data = (await response.json().catch(() => null)) as CloudflareResponse | null;
    if (!response.ok || data?.success === false) {
      const upstream = upstreamMessage(data);
      console.warn(`[api/image] Cloudflare responded ${response.status}${upstream ? `: ${upstream.slice(0, 160)}` : ''}`);
      throw new ImageError(response.status || 502, upstream || `HTTP ${response.status}`);
    }
    const image =
      data && typeof data.result === 'object' && data.result !== null ? data.result.image : data?.result;
    if (typeof image !== 'string' || image.length === 0) {
      throw new ImageError(502, 'لم يُرجع محرك الصور أي بيانات للصورة.');
    }
    return /^data:image\//i.test(image) ? image : `data:image/jpeg;base64,${image}`;
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    throw new ImageError(response.status || 502, buffer.toString('utf8').slice(0, 200) || `HTTP ${response.status}`);
  }
  if (buffer.length === 0) throw new ImageError(502, 'وصلت صورة فارغة من محرك الصور.');
  const mime = contentType.startsWith('image/') ? contentType.split(';')[0].trim().toLowerCase() : 'image/png';
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

async function generateWithCloudflare(prompt: string, accounts: CloudflareAccount[]): Promise<string> {
  let lastError: ImageError | null = null;
  for (const account of accounts) {
    try {
      return await requestCloudflare(account, prompt);
    } catch (error) {
      if (error instanceof ImageError) {
        lastError = error;
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      lastError = new ImageError(502, message);
    }
  }
  throw lastError ?? new ImageError(502, 'تعذّر الاتصال بمحرك الصور.');
}

// ---------- Agnes AI ----------

function agnesMessage(data: AgnesResponse | null): string {
  if (!data) return '';
  if (typeof data.error === 'string' && data.error) return data.error;
  if (
    data.error &&
    typeof data.error === 'object' &&
    typeof data.error.message === 'string' &&
    data.error.message
  ) {
    return data.error.message;
  }
  if (typeof data.message === 'string' && data.message) return data.message;
  return '';
}

function agnesItem(data: AgnesResponse | null): { b64_json?: unknown; url?: unknown } | null {
  if (!data) return null;
  const list = data.data;
  if (Array.isArray(list) && list.length > 0) return list[0];
  if (list && !Array.isArray(list) && typeof list === 'object') return list;
  if (data.result && typeof data.result === 'object') return data.result;
  return null;
}

// Download the generated image within a 2s budget; otherwise return the URL so the
// response reaches the client before Vercel cuts the function off.
async function resolveRemoteImage(url: string): Promise<ImageResult> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_URL_FETCH_TIMEOUT_MS) });
    if (!response.ok) return { imageUrl: url };
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0) return { imageUrl: url };
    const mime = contentType.startsWith('image/') ? contentType.split(';')[0].trim().toLowerCase() : 'image/jpeg';
    return { image: `data:${mime};base64,${buffer.toString('base64')}` };
  } catch {
    return { imageUrl: url };
  }
}

async function requestAgnes(key: string, model: string, prompt: string): Promise<ImageResult> {
  const response = await fetch(AGNES_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ model, prompt, response_format: 'b64_json' }),
    signal: AbortSignal.timeout(AGNES_TIMEOUT_MS),
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  if (contentType.includes('application/json')) {
    const data = (await response.json().catch(() => null)) as AgnesResponse | null;
    if (!response.ok) {
      const upstream = agnesMessage(data);
      console.warn(`[api/image] Agnes ${model} responded ${response.status}${upstream ? `: ${upstream.slice(0, 160)}` : ''}`);
      throw new ImageError(response.status || 502, upstream || `HTTP ${response.status}`);
    }
    const item = agnesItem(data);
    const b64 = item?.b64_json;
    if (typeof b64 === 'string' && b64) {
      return { image: /^data:image\//i.test(b64) ? b64 : `data:image/jpeg;base64,${b64}` };
    }
    const url = item?.url;
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
      return await resolveRemoteImage(url);
    }
    const upstream = agnesMessage(data);
    throw new ImageError(502, upstream || 'لم يُرجع محرك الصور أي بيانات للصورة.');
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    throw new ImageError(response.status || 502, buffer.toString('utf8').slice(0, 200) || `HTTP ${response.status}`);
  }
  if (buffer.length === 0) throw new ImageError(502, 'وصلت صورة فارغة من محرك الصور.');
  const mime = contentType.startsWith('image/') ? contentType.split(';')[0].trim().toLowerCase() : 'image/png';
  return { image: `data:${mime};base64,${buffer.toString('base64')}` };
}

async function agnesAttempt(key: string, model: string, prompt: string): Promise<ImageResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await requestAgnes(key, model, prompt);
    } catch (error) {
      if (error instanceof ImageError && error.status === 429 && attempt < AGNES_RETRY_LIMIT) {
        await wait(AGNES_RETRY_DELAY_MS);
        continue;
      }
      throw error;
    }
  }
}

async function generateWithAgnes(prompt: string, keys: string[]): Promise<ImageResult> {
  let lastError: ImageError | null = null;

  for (const key of keys) {
    for (const model of AGNES_MODELS) {
      try {
        return await agnesAttempt(key, model, prompt);
      } catch (error) {
        if (error instanceof ImageError) {
          lastError = error;
          // 400/404 usually means the model id is unknown for this account: try the next one.
          if (error.status === 400 || error.status === 404) continue;
          break;
        }
        lastError = new ImageError(502, error instanceof Error ? error.message : String(error));
        break;
      }
    }
  }

  throw lastError ?? new ImageError(502, 'تعذّر الاتصال بمحرك الصور.');
}

// ---------- request handler ----------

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

  const cfAccounts = cloudflareAccounts();
  const keys = agnesKeys();
  if (cfAccounts.length === 0 && keys.length === 0) {
    return res.status(500).json({ error: 'مفاتيح Cloudflare و Agnes غير مضافة في Vercel' });
  }

  let cloudflareError: ImageError | null = null;

  if (cfAccounts.length > 0) {
    try {
      const image = await generateWithCloudflare(prompt, cfAccounts);
      return res.status(200).json({ image });
    } catch (error) {
      cloudflareError = error instanceof ImageError ? error : new ImageError(502, String(error));
      console.warn('[api/image] Cloudflare failed, falling back to Agnes:', cloudflareError.message);
    }
  }

  if (keys.length > 0) {
    try {
      const result = await generateWithAgnes(prompt, keys);
      return res.status(200).json(result);
    } catch (error) {
      const status = error instanceof ImageError && error.status >= 400 && error.status <= 599 ? error.status : 502;
      const message = error instanceof ImageError && error.message ? error.message : 'تعذّر الاتصال بمحرك الصور.';
      console.error('[api/image] Agnes failed:', message);
      return res.status(status).json({ error: message });
    }
  }

  const status = cloudflareError && cloudflareError.status >= 400 && cloudflareError.status <= 599 ? cloudflareError.status : 502;
  return res.status(status).json({ error: cloudflareError?.message || 'تعذّر الاتصال بمحرك الصور.' });
}
