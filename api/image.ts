const LUCID_MODEL = '@cf/leonardo/lucid-origin';
const FLUX_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const MAX_PROMPT_CHARS = 2000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 15;
// The whole request must stay under Vercel's 10s hard limit: 7s for Lucid Origin, then the
// remainder for the FLUX fallback, with a small margin for JSON/base64 overhead.
const LUCID_TIMEOUT_MS = 7_000;
const FLUX_TIMEOUT_MS = 2_900;
const SHORT_PROMPT_CHARS = 120;
const QUALITY_SUFFIX =
  ', masterpiece, ultra-detailed, photorealistic lighting, rich textures, 8k uhd, sharp focus, professional composition';
const QUALITY_WORDS =
  /masterpiece|ultra[- ]detailed|photorealistic|\b8k\b|\buhd\b|sharp focus|professional composition|hyper[- ]?realistic|highly detailed|\bhdr\b/i;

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

// Short or plain prompts still produce professional output: append cinematic quality guidance
// once, never duplicating the full suffix, and keep within the model's prompt limit.
function boostPrompt(prompt: string): string {
  const cleaned = prompt.trim().replace(/\s+/g, ' ');
  const hasQuality = QUALITY_WORDS.test(cleaned);
  const isShort = cleaned.length < SHORT_PROMPT_CHARS;
  if (hasQuality && !isShort) return cleaned;
  if (cleaned.toLowerCase().includes('8k uhd, sharp focus, professional composition')) return cleaned;
  const baseLimit = MAX_PROMPT_CHARS - QUALITY_SUFFIX.length;
  const base = cleaned.length > baseLimit ? cleaned.slice(0, baseLimit).trimEnd() : cleaned;
  return `${base}${QUALITY_SUFFIX}`;
}

function toBase64String(value: unknown): string {
  if (typeof value !== 'string') return '';
  const stripped = value.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  return stripped.length > 32 ? stripped : '';
}

function looksLikeImage(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  const png = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8;
  const webp = buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  const gif = buffer.toString('ascii', 0, 3) === 'GIF';
  return png || jpeg || webp || gif;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

// Runs one Workers AI text-to-image model and always returns raw base64, whether the endpoint
// answered with JSON (result.image) or with image/png / image/jpeg bytes.
async function runModel(
  model: string,
  input: Record<string, unknown>,
  accountId: string,
  apiToken: string,
  timeoutMs: number,
): Promise<string> {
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
      detail = payload?.errors?.map((e) => e.message).filter(Boolean).join(' | ') || '';
    } catch {
      detail = raw.toString('utf8').slice(0, 200);
    }
    throw new Error(`${model} HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }

  if (contentType.startsWith('image/') || looksLikeImage(raw)) {
    return raw.toString('base64');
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
  if (image) return image;

  const detail = payload?.errors?.map((e) => e.message).filter(Boolean).join(' | ');
  throw new Error(`${model} returned no image${detail ? `: ${detail}` : ''}`);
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

  // Primary: Leonardo Lucid Origin at 896x896, 14 steps — fast enough for the 10s budget while
  // keeping strong quality. Hitting the 7s timeout (or any error) falls back silently to FLUX.1
  // [schnell] at max steps.
  const image = await (async (): Promise<string> => {
    try {
      return await runModel(
        LUCID_MODEL,
        {
          prompt: boostedPrompt,
          width: 896,
          height: 896,
          num_steps: 14,
          guidance: 4.5,
        },
        accountId,
        apiToken,
        LUCID_TIMEOUT_MS,
      );
    } catch (primaryError) {
      console.warn(`[api/image] ${LUCID_MODEL} failed (${describeError(primaryError)}), falling back to flux`);
    }

    try {
      return await runModel(
        FLUX_MODEL,
        { prompt: boostedPrompt, steps: 8 },
        accountId,
        apiToken,
        FLUX_TIMEOUT_MS,
      );
    } catch (fallbackError) {
      console.error(`[api/image] ${FLUX_MODEL} failed too (${describeError(fallbackError)})`);
      throw fallbackError;
    }
  })().catch(() => null);

  if (!image) {
    return res.status(502).json({ error: 'تعذّر توليد الصورة حالياً. أعد المحاولة بعد لحظات.' });
  }

  return res.status(200).json({ image: `data:image/jpeg;base64,${image}` });
}
