const FLUX_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const LUCID_MODEL = '@cf/leonardo/lucid-origin';
const SDXL_MODEL = '@cf/stabilityai/stable-diffusion-xl-base-1.0';
// Cloudflare rejects oversized prompts, so everything is hard-clamped to 480 chars and the
// quality booster only applies to short prompts.
const MAX_PROMPT_CHARS = 480;
const BOOST_MAX_CHARS = 100;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 60;
// The whole request must stay under Vercel's 10s hard limit: FLUX is primary and gets the
// largest slice, leaving enough budget for two silent fallbacks plus JSON/base64 overhead.
const FLUX_TIMEOUT_MS = 4_500;
const LUCID_TIMEOUT_MS = 3_000;
const SDXL_TIMEOUT_MS = 1_800;
const QUALITY_SUFFIX =
  ', masterpiece, ultra-detailed, photorealistic lighting, rich textures, 8k uhd, sharp focus, professional composition';

type HandlerRequest = {
  method?: string;
  body?: { prompt?: unknown } | string;
  headers?: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string };
};

type HandlerResponse = {
  status: (code: number) => HandlerResponse;
  json: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => unknown;
};

type CloudflarePayload = {
  success?: boolean;
  errors?: Array<{ message?: string }>;
  result?: { image?: unknown; base64?: unknown };
  image?: unknown;
};

type GeneratedImage = { base64: string; mime: string };

const hits = new Map<string, number[]>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_REQUESTS) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    for (const [key, stamps] of hits) {
      if (!stamps.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(key);
    }
  }
  return false;
}

// Prompts over 100 chars are already descriptive: return them as-is (hard-clamped to 480).
// Only short prompts get the quality suffix, and the result never exceeds the 480-char limit.
function boostPrompt(prompt: string): string {
  const cleaned = prompt.trim().replace(/\s+/g, ' ');
  if (cleaned.length > BOOST_MAX_CHARS) return cleaned.slice(0, MAX_PROMPT_CHARS);
  if (cleaned.toLowerCase().includes('8k uhd, sharp focus, professional composition')) {
    return cleaned.slice(0, MAX_PROMPT_CHARS);
  }
  const baseLimit = MAX_PROMPT_CHARS - QUALITY_SUFFIX.length;
  const base = cleaned.length > baseLimit ? cleaned.slice(0, baseLimit).trimEnd() : cleaned;
  return `${base}${QUALITY_SUFFIX}`;
}

function toBase64String(value: unknown): string {
  if (typeof value !== 'string') return '';
  const stripped = value.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  return stripped.length > 32 ? stripped : '';
}

// Models answer with different formats (FLUX and Lucid return JPEG, SDXL returns PNG), so the
// real container is sniffed from the magic bytes instead of assuming one MIME type.
function sniffMime(buffer: Buffer): string {
  if (buffer.length >= 8) {
    if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    if (buffer.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  }
  return '';
}

class ModelError extends Error {
  model: string;
  status: number;

  constructor(model: string, status: number, message: string) {
    super(message);
    this.name = 'ModelError';
    this.model = model;
    this.status = status;
  }
}

function describeError(error: unknown): string {
  if (error instanceof ModelError) {
    return `${error.model} HTTP ${error.status}${error.message ? `: ${error.message}` : ''}`;
  }
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

// Runs one Workers AI text-to-image model and always returns base64 plus the detected MIME,
// whether the endpoint answered with JSON (result.image) or raw image/png / image/jpeg bytes.
async function runModel(
  model: string,
  input: Record<string, unknown>,
  accountId: string,
  apiToken: string,
  timeoutMs: number,
): Promise<GeneratedImage> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const raw = Buffer.from(await response.arrayBuffer());

  if (!response.ok) {
    let detail = '';
    try {
      const payload = JSON.parse(raw.toString('utf8')) as CloudflarePayload;
      detail = payload?.errors?.[0]?.message || '';
    } catch {
      detail = raw.toString('utf8').slice(0, 200);
    }
    throw new ModelError(model, response.status, detail);
  }

  const binaryMime = sniffMime(raw);
  if (contentType.startsWith('image/') || binaryMime) {
    return { base64: raw.toString('base64'), mime: binaryMime || contentType.split(';')[0] || 'image/jpeg' };
  }

  let payload: CloudflarePayload | null = null;
  try {
    payload = JSON.parse(raw.toString('utf8')) as CloudflarePayload;
  } catch {
    payload = null;
  }

  const image =
    toBase64String(payload?.result?.image) ||
    toBase64String(payload?.image) ||
    toBase64String(payload?.result?.base64);
  if (image) {
    const head = Buffer.from(image.slice(0, 64), 'base64');
    return { base64: image, mime: sniffMime(head) || 'image/jpeg' };
  }

  const detail = payload?.errors?.[0]?.message || 'returned no image';
  throw new ModelError(model, response.status, detail);
}

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'طلبات كثيرة جداً. انتظر دقيقة ثم أعد المحاولة.' });
  }

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {};
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim().slice(0, MAX_PROMPT_CHARS) : '';
  if (!prompt) {
    return res.status(400).json({ error: 'يرجى إرسال وصف الصورة المطلوب.' });
  }

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) {
    return res.status(500).json({ error: 'مفاتيح Cloudflare غير مهيأة على الخادم.' });
  }

  const boostedPrompt = boostPrompt(prompt);

  // Primary: FLUX.1 [schnell] at max steps (8) — prime quality in ~3s, under the 10s budget and
  // without the content restrictions that trip up some models on famous names. Any failure falls
  // back silently to Lucid Origin (896x896, 12 steps), then to SDXL base 1.0.
  let lastError: unknown = null;
  const image = await (async (): Promise<GeneratedImage | null> => {
    try {
      return await runModel(FLUX_MODEL, { prompt: boostedPrompt, steps: 8 }, accountId, apiToken, FLUX_TIMEOUT_MS);
    } catch (fluxError) {
      lastError = fluxError;
      console.warn(`[api/image] ${FLUX_MODEL} failed (${describeError(fluxError)}), falling back to lucid`);
    }

    try {
      return await runModel(
        LUCID_MODEL,
        { prompt: boostedPrompt, width: 896, height: 896, num_steps: 12 },
        accountId,
        apiToken,
        LUCID_TIMEOUT_MS,
      );
    } catch (lucidError) {
      lastError = lucidError;
      console.warn(`[api/image] ${LUCID_MODEL} failed (${describeError(lucidError)}), falling back to sdxl`);
    }

    try {
      return await runModel(SDXL_MODEL, { prompt: boostedPrompt }, accountId, apiToken, SDXL_TIMEOUT_MS);
    } catch (sdxlError) {
      lastError = sdxlError;
      console.error(`[api/image] ${SDXL_MODEL} failed too (${describeError(sdxlError)})`);
    }

    return null;
  })();

  if (!image) {
    return res.status(502).json({ error: `تعذّر توليد الصورة: ${describeError(lastError)}` });
  }

  return res.status(200).json({ image: `data:${image.mime};base64,${image.base64}` });
}
