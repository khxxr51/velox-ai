// Cloudflare Workers AI image generation (flux-1-schnell, 4 steps). One account allows a
// limited number of requests per day, so multiple account/token pairs can be rotated on
// 429 until one succeeds. The Vercel Hobby plan caps functions at 10s per request.

const MODEL = '@cf/black-forest-labs/flux-1-schnell';
const MAX_PROMPT_CHARS = 480;
const STEPS = 4;
const REQUEST_TIMEOUT_MS = 8_500;
const QUOTA_MESSAGE = 'تم استهلاك الحصة المجانية لليوم، ويتجدد الرصيد تلقائياً الساعة 03:00 فجراً بتوقيت دمشق.';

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

class ImageError extends Error {
  status: number;
  quota: boolean;

  constructor(status: number, message: string, quota = false) {
    super(message);
    this.name = 'ImageError';
    this.status = status;
    this.quota = quota;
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

function cleanPrompt(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Array.from keeps surrogate pairs (emoji) intact when cutting at 480 characters.
  return Array.from(cleaned).slice(0, MAX_PROMPT_CHARS).join('').trim();
}

function upstreamMessage(data: CloudflareResponse | null): string {
  if (!data || !Array.isArray(data.errors)) return '';
  return data.errors
    .map((entry) => (typeof entry?.message === 'string' ? entry.message : ''))
    .filter(Boolean)
    .join(' | ');
}

function looksLikeQuota(status: number, data: CloudflareResponse | null): boolean {
  if (status === 429) return true;
  const message = upstreamMessage(data);
  const codes = Array.isArray(data?.errors)
    ? data.errors.map((entry) => Number(entry?.code)).filter((code) => Number.isFinite(code))
    : [];
  if (codes.some((code) => code === 3040 || code === 3036 || code === 4006)) return true;
  return /daily|free allocation|quota|neuron|rate.?limit|too many requests/i.test(message);
}

function endpointFor(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${MODEL}`;
}

async function requestImage(account: CloudflareAccount, prompt: string): Promise<string> {
  const response = await fetch(endpointFor(account.accountId), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${account.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prompt, steps: STEPS }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  if (contentType.includes('application/json')) {
    const data = (await response.json().catch(() => null)) as CloudflareResponse | null;
    if (!response.ok || data?.success === false) {
      const upstream = upstreamMessage(data);
      console.warn(`[api/image] Cloudflare responded ${response.status}${upstream ? `: ${upstream.slice(0, 160)}` : ''}`);
      throw new ImageError(
        response.status || 502,
        upstream || `HTTP ${response.status}`,
        looksLikeQuota(response.status, data),
      );
    }

    const image =
      data && typeof data.result === 'object' && data.result !== null ? data.result.image : data?.result;
    if (typeof image !== 'string' || image.length === 0) {
      throw new ImageError(502, 'لم يُرجع محرك الصور أي بيانات للصورة.');
    }
    // Some responses already carry a full data URI; plain base64 is JPEG from flux-1-schnell.
    return /^data:image\//i.test(image) ? image : `data:image/jpeg;base64,${image}`;
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (!response.ok) {
    const text = buffer.toString('utf8').slice(0, 200);
    throw new ImageError(
      response.status || 502,
      text || `HTTP ${response.status}`,
      looksLikeQuota(response.status, null),
    );
  }
  if (buffer.length === 0) {
    throw new ImageError(502, 'وصلت صورة فارغة من محرك الصور.');
  }
  const mime = contentType.startsWith('image/') ? contentType.split(';')[0].trim().toLowerCase() : 'image/png';
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

async function generateImage(prompt: string, accounts: CloudflareAccount[]): Promise<string> {
  let lastError: ImageError | null = null;
  let allQuotaExhausted = true;

  for (const account of accounts) {
    try {
      return await requestImage(account, prompt);
    } catch (error) {
      if (error instanceof ImageError) {
        lastError = error;
        if (!error.quota) allQuotaExhausted = false;
        continue;
      }
      allQuotaExhausted = false;
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[api/image] request failed:', message);
      lastError = new ImageError(502, message);
    }
  }

  if (allQuotaExhausted) throw new ImageError(429, QUOTA_MESSAGE, true);
  throw lastError ?? new ImageError(502, 'تعذّر الاتصال بمحرك الصور.');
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

  const accounts = cloudflareAccounts();
  if (accounts.length === 0) {
    return res.status(500).json({ error: 'مفاتيح Cloudflare غير مضافة في Vercel' });
  }

  try {
    const image = await generateImage(prompt, accounts);
    return res.status(200).json({ image });
  } catch (error) {
    if (error instanceof ImageError && error.quota) {
      return res.status(429).json({ error: QUOTA_MESSAGE });
    }
    const status = error instanceof ImageError && error.status >= 400 && error.status <= 599 ? error.status : 502;
    const message =
      error instanceof ImageError && error.message ? error.message : 'تعذّر الاتصال بمحرك الصور.';
    console.error('[api/image] generation failed:', message);
    return res.status(status).json({ error: message });
  }
}
