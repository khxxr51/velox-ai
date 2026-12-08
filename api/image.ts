export const config = { maxDuration: 60 };

const FLUX_MODEL = '@cf/black-forest-labs/flux-1-schnell';
// FLUX.1 [schnell] on Workers AI only reads the first 480 characters reliably.
const MAX_PROMPT_CHARS = 480;
const BOOST_MAX_CHARS = 120;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 60;
const FLUX_TIMEOUT_MS = 8_000;
const BYOK_TIMEOUT_MS = 8_000;
// The whole Cloudflare phase (BYOK + all shared accounts) shares this budget so the
// function always answers quickly even on Vercel's 10s free plan.
const CLOUDFLARE_BUDGET_MS = 7_000;
// Tier 2: keyless Pollinations Classic image API. Free anonymous calls are capped at
// 768x768 (larger sizes are silently clamped) and limited to one image per IP every 45s,
// after which it answers 402 with Retry-After -- which is why AI Horde stays the last tier.
// A cold generation measures ~12s, so the 9s guess was raised to 15s to actually finish.
const POLLINATIONS_BASE = 'https://image.pollinations.ai/prompt';
const POLLINATIONS_TIMEOUT_MS = 15_000;
const POLLINATIONS_SIZE = 768;
const POLLINATIONS_PROMPT_MAX = 260;
const POLLINATIONS_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Tier 3: unlimited, keyless fallback network. The public guest key is officially provided
// by AI Horde and needs no signup; anonymous jobs simply get the lowest queue priority.
const HORDE_BASE = 'https://aihorde.net/api/v2';
const HORDE_API_KEY = '0000000000';
// SDXL models accept 768x768 instantly in the free anonymous queue (1024x1024 is rejected
// there), and 20 steps with CFG 7 is each model's standard quality preset.
const HORDE_MODELS = ['AlbedoBase XL (SDXL)', 'Juggernaut XL'];
const HORDE_WIDTH = 768;
const HORDE_HEIGHT = 768;
const HORDE_STEPS = 20;
const HORDE_CFG = 7;
// Submitting a job takes under a second; polling happens in the browser, never in Vercel.
const HORDE_SUBMIT_TIMEOUT_MS = 3_000;
const HORDE_MAX_PROMPT_CHARS = 2_000;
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
type CloudflareAccount = { accountId: string; apiToken: string; position: number };

// Node lowercases incoming header names, but the handler is also used by local shims that
// keep the caller's casing, so the lookup is always case-insensitive.
function headerValue(headers: Record<string, unknown> | undefined, name: string): string {
  if (!headers) return '';
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const raw = Array.isArray(value) ? value[0] : value;
    return typeof raw === 'string' ? raw.trim() : '';
  }
  return '';
}

// The account id is interpolated into the Workers AI URL, so it is clamped to URL-safe
// characters; both checks match real Cloudflare credential shapes without being brittle.
function isValidAccountId(value: string): boolean {
  return /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

function isValidApiToken(value: string): boolean {
  return /^[\x21-\x7e]{16,512}$/.test(value);
}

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

// Prompts over 120 chars are already descriptive: return them as-is (hard-clamped to 480).
// Only short prompts get the quality suffix, and the result never exceeds the 480-char limit.
function boostPrompt(prompt: string): string {
  const cleaned = prompt.trim().replace(/\s+/g, ' ');
  if (cleaned.length === 0) return '';
  if (cleaned.length > BOOST_MAX_CHARS) return cleaned.slice(0, MAX_PROMPT_CHARS);
  if (cleaned.toLowerCase().includes('8k uhd, sharp focus, professional composition')) {
    return cleaned.slice(0, MAX_PROMPT_CHARS);
  }
  const baseLimit = MAX_PROMPT_CHARS - QUALITY_SUFFIX.length;
  const base = cleaned.length > baseLimit ? cleaned.slice(0, baseLimit).trimEnd() : cleaned;
  return `${base}${QUALITY_SUFFIX}`.slice(0, MAX_PROMPT_CHARS);
}

function splitEnv(value: string | undefined): string[] {
  return (value || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

// CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN accept comma-separated lists that are
// paired by position (id1,id2 -> token1,token2). Extra entries on either side are ignored.
function parseAccounts(): CloudflareAccount[] {
  const ids = splitEnv(process.env.CLOUDFLARE_ACCOUNT_ID);
  const tokens = splitEnv(process.env.CLOUDFLARE_API_TOKEN);
  const count = Math.min(ids.length, tokens.length);
  if (ids.length !== tokens.length) {
    console.warn(
      `[api/image] ${ids.length} account id(s) vs ${tokens.length} token(s) configured; using the first ${count} pair(s)`,
    );
  }
  return Array.from({ length: count }, (_, index) => ({
    accountId: ids[index],
    apiToken: tokens[index],
    position: index + 1,
  }));
}

function toBase64String(value: unknown): string {
  if (typeof value !== 'string') return '';
  const stripped = value.trim().replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  return stripped.length > 32 ? stripped : '';
}

// Models answer with different formats (FLUX returns JPEG, some render PNG), so the real
// container is sniffed from the magic bytes instead of assuming one MIME type.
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
// flux-2 models only accept multipart/form-data, so a FormData body is passed through as-is
// (fetch sets the multipart boundary itself; never set Content-Type manually for it).
async function runModel(
  model: string,
  body: Record<string, unknown> | FormData,
  accountId: string,
  apiToken: string,
  timeoutMs: number,
): Promise<GeneratedImage> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
  const isForm = typeof FormData !== 'undefined' && body instanceof FormData;
  const headers: Record<string, string> = { Authorization: `Bearer ${apiToken}` };
  if (!isForm) headers['Content-Type'] = 'application/json';

  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: isForm ? (body as FormData) : JSON.stringify(body),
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

  // Binary answer (image/png or image/jpeg bytes) -> wrap straight into a data URI.
  const binaryMime = sniffMime(raw);
  if (contentType.startsWith('image/') || binaryMime) {
    return { base64: raw.toString('base64'), mime: binaryMime || 'image/png' };
  }

  // JSON answer -> { result: { image: "<base64>" } } (also tolerate top-level image/base64).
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

// Rotates through every Cloudflare account in order. A 429 means that account spent its
// daily neuron quota, so the next account is tried immediately without logging. Other
// failures are logged and skipped the same way: one bad token cannot break the chain.
// The shared deadline keeps this phase short so the handler can always answer in seconds.
async function runCloudflare(prompt: string, deadline: number): Promise<GeneratedImage> {
  const accounts = parseAccounts();
  if (accounts.length === 0) {
    throw new Error('Cloudflare credentials are not configured');
  }

  let lastError: unknown = null;
  for (const account of accounts) {
    const remaining = deadline - Date.now();
    if (remaining < 500) break;
    try {
      return await runModel(
        FLUX_MODEL,
        { prompt: prompt.slice(0, MAX_PROMPT_CHARS), steps: 4 },
        account.accountId,
        account.apiToken,
        Math.min(FLUX_TIMEOUT_MS, remaining),
      );
    } catch (error) {
      lastError = error;
      const quotaExhausted = error instanceof ModelError && error.status === 429;
      if (!quotaExhausted) {
        console.warn(`[api/image] Cloudflare account #${account.position} failed (${describeError(error)})`);
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error('every Cloudflare account failed');
}

// ---------- Pollinations: keyless byte relay ----------

function cleanPollinationsPrompt(prompt: string): string {
  return prompt
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, POLLINATIONS_PROMPT_MAX);
}

// Fetches the JPEG/PNG once, server-side, and hands the browser ready base64 bytes. The
// user's machine never contacts Pollinations, so no CORS or ad-blocker can break the image.
async function runPollinations(prompt: string): Promise<GeneratedImage> {
  const clean = cleanPollinationsPrompt(prompt);
  if (!clean) throw new ModelError('pollinations', 400, 'empty prompt');

  const seed = Math.floor(Math.random() * 999_999);
  const url =
    `${POLLINATIONS_BASE}/${encodeURIComponent(clean)}` +
    `?width=${POLLINATIONS_SIZE}&height=${POLLINATIONS_SIZE}&model=flux&nologo=true&private=true&seed=${seed}`;

  const response = await fetch(url, {
    signal: AbortSignal.timeout(POLLINATIONS_TIMEOUT_MS),
    headers: {
      'User-Agent': POLLINATIONS_UA,
      Accept: 'image/jpeg,image/png,image/*',
    },
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const raw = Buffer.from(await response.arrayBuffer());

  // Some Pollinations edge nodes deliver the finished JPEG together with a 5xx status, so
  // a valid image body always wins; only non-image bodies are treated as failures.
  const binaryMime = sniffMime(raw);
  if (binaryMime) {
    return { base64: raw.toString('base64'), mime: binaryMime };
  }

  if (!response.ok) {
    throw new ModelError('pollinations', response.status, raw.toString('utf8').slice(0, 200));
  }

  if (contentType.startsWith('image/') && raw.length > 0) {
    return { base64: raw.toString('base64'), mime: 'image/jpeg' };
  }

  throw new ModelError('pollinations', response.status, 'returned no image');
}

// ---------- AI Horde: submit-only, the browser polls ----------

async function hordeFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${HORDE_BASE}${path}`, {
    ...init,
    signal: AbortSignal.timeout(HORDE_SUBMIT_TIMEOUT_MS),
    headers: {
      'Content-Type': 'application/json',
      apikey: HORDE_API_KEY,
      ...(init.headers as Record<string, string> | undefined),
    },
  });
}

function cleanHordePrompt(prompt: string): string {
  return prompt
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, HORDE_MAX_PROMPT_CHARS);
}

async function submitHordeJob(prompt: string, withModels: boolean): Promise<string> {
  const payload: Record<string, unknown> = {
    prompt,
    params: {
      width: HORDE_WIDTH,
      height: HORDE_HEIGHT,
      steps: HORDE_STEPS,
      n: 1,
      cfg_scale: HORDE_CFG,
    },
    nsfw: false,
    censor_nsfw: true,
    trusted_workers: false,
    slow_workers: true,
    r2: true,
  };
  if (withModels) payload.models = HORDE_MODELS;

  const response = await hordeFetch('/generate/async', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => null);
  const id = typeof data?.id === 'string' ? data.id : '';
  if (!response.ok || !id) {
    throw new ModelError('aihorde', response.status, data?.message || 'job was rejected');
  }
  return id;
}

// Queues an anonymous FLUX job and returns its id at once. All waiting happens in the
// browser (see src/App.tsx), so no Vercel execution limit can ever cut the request off.
async function startHordeJob(rawPrompt: string): Promise<string> {
  const prompt = cleanHordePrompt(rawPrompt);
  if (!prompt) throw new ModelError('aihorde', 400, 'empty prompt');

  try {
    return await submitHordeJob(prompt, true);
  } catch (error) {
    // An unknown/retired model name must never sink the request: retry unfiltered.
    if (error instanceof ModelError && error.status >= 400 && error.status < 500) {
      return await submitHordeJob(prompt, false);
    }
    throw error;
  }
}

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  // Cloudflare must answer inside this budget; anything left then goes to AI Horde.
  const cloudflareDeadline = Date.now() + CLOUDFLARE_BUDGET_MS;

  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'طلبات كثيرة جداً. انتظر دقيقة ثم أعد المحاولة.' });
  }

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {};
  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt.trim()) {
    return res.status(400).json({ error: 'يرجى إرسال وصف الصورة المطلوب.' });
  }

  const finalPrompt = boostPrompt(prompt);

  // BYOK: the visitor's own Cloudflare credentials, sent as headers from the settings screen.
  const byokId = headerValue(req.headers, 'x-cf-account-id');
  const byokToken = headerValue(req.headers, 'x-cf-api-token');
  const byokComplete = Boolean(byokId && byokToken);
  if ((byokId || byokToken) && !byokComplete) {
    return res.status(400).json({ error: 'أكمل بيانات مفتاح Cloudflare: أرسل Account ID و API Token معاً.' });
  }
  if (byokComplete && (!isValidAccountId(byokId) || !isValidApiToken(byokToken))) {
    return res.status(400).json({ error: 'بيانات مفتاح Cloudflare غير صالحة. تحقق من Account ID و API Token.' });
  }

  // Three-tier chain that always answers immediately (an optional BYOK account is tried
  // first):
  //   1. Shared server accounts, rotated instantly on quota exhaustion (429).
  //   2. Pollinations "flux": fetched here and relayed as base64 in ~4s, keyless.
  //   3. AI Horde: the job is queued and its id is returned as { pending, hordeId } in
  //      well under a second. The browser polls until the image is ready, so the request
  //      never waits inside Vercel (immune to the 10s free-plan limit).
  let lastError: unknown = null;
  const attempt = async (name: string, run: () => Promise<GeneratedImage>): Promise<GeneratedImage | null> => {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      console.warn(`[api/image] ${name} failed (${describeError(error)})`);
      return null;
    }
  };

  let image = byokComplete
    ? await attempt('byok', () =>
        runModel(
          FLUX_MODEL,
          { prompt: finalPrompt, steps: 4 },
          byokId,
          byokToken,
          Math.max(1_000, Math.min(BYOK_TIMEOUT_MS, cloudflareDeadline - Date.now())),
        ),
      )
    : null;

  if (!image) image = await attempt('cloudflare', () => runCloudflare(finalPrompt, cloudflareDeadline));

  if (!image) image = await attempt('pollinations', () => runPollinations(finalPrompt));

  // Only when both keyless tiers failed: queue the SDXL job and let the browser poll it.
  if (!image) {
    try {
      const hordeId = await startHordeJob(finalPrompt);
      return res.status(200).json({ pending: true, hordeId });
    } catch (error) {
      lastError = error;
      console.warn(`[api/image] aihorde submit failed (${describeError(error)})`);
    }
  }

  if (!image) {
    return res.status(502).json({ error: `تعذّر توليد الصورة: ${describeError(lastError)}` });
  }

  return res.status(200).json({ image: `data:${image.mime};base64,${image.base64}` });
}
