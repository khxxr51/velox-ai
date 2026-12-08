export const config = { maxDuration: 60 };

const FLUX_MODEL = '@cf/black-forest-labs/flux-1-schnell';
// FLUX.1 [schnell] on Workers AI only reads the first 480 characters reliably.
const MAX_PROMPT_CHARS = 480;
const BOOST_MAX_CHARS = 120;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 60;
const FLUX_TIMEOUT_MS = 8_000;
const BYOK_TIMEOUT_MS = 8_000;
// Tier 0: the visitor's own ComfyUI instance (local GPU or a cloudflared quick tunnel).
// It runs flux1-schnell-fp8 with 4 euler steps, which fits an 8GB laptop GPU in lowvram.
const COMFY_CHECKPOINT = 'flux1-schnell-fp8.safetensors';
const COMFY_TIMEOUT_MS = 45_000;
const COMFY_POLL_INTERVAL_MS = 1_000;
// The whole Cloudflare phase (BYOK + all shared accounts) shares this budget so the
// function always answers quickly even on Vercel's 10s free plan.
const CLOUDFLARE_BUDGET_MS = 7_000;
// Tier 2: unlimited, keyless fallback network. The public guest key is officially provided
// by AI Horde and needs no signup; anonymous jobs simply get the lowest queue priority.
const HORDE_BASE = 'https://aihorde.net/api/v2';
const HORDE_API_KEY = '0000000000';
// SDXL models accept 512x512 instantly in the free anonymous queue (both 1024x1024 and
// 768x768 can stall there), and 20 steps with CFG 7 is each model's quality preset.
const HORDE_MODELS = ['AlbedoBase XL (SDXL)', 'Juggernaut XL'];
const HORDE_WIDTH = 512;
const HORDE_HEIGHT = 512;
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
type ComfyImageRef = { filename: string; subfolder: string; type: string };
type ComfyHistoryEntry = {
  outputs?: Record<string, { images?: Array<{ filename?: unknown; subfolder?: unknown; type?: unknown }> }>;
  status?: { status_str?: unknown };
};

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

// ---------- Tier 0: the visitor's own ComfyUI ----------

// Accepts what users actually paste (a tunnel URL, sometimes without a scheme) and rejects
// anything that is not plain http(s), so the stored value can be interpolated into fetch
// URLs safely.
function normalizeComfyUrl(value: string): string {
  let base = value.trim().replace(/\/+$/, '');
  if (!base) return '';
  if (!/^https?:\/\//i.test(base)) base = `https://${base}`;
  try {
    const parsed = new URL(base);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? base : '';
  } catch {
    return '';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// API-format workflow: checkpoint -> CLIPTextEncode -> EmptyLatentImage 1024x1024 ->
// KSampler (4 steps, cfg 1.0, euler/simple) -> VAEDecode -> SaveImage.
function buildComfyWorkflow(prompt: string): Record<string, unknown> {
  return {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: COMFY_CHECKPOINT } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: prompt, clip: ['1', 1] } },
    '3': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '4': {
      class_type: 'KSampler',
      inputs: {
        seed: Math.floor(Math.random() * 2_147_483_647),
        steps: 4,
        cfg: 1,
        sampler_name: 'euler',
        scheduler: 'simple',
        denoise: 1,
        model: ['1', 0],
        positive: ['2', 0],
        negative: ['2', 0],
        latent_image: ['3', 0],
      },
    },
    '5': { class_type: 'VAEDecode', inputs: { samples: ['4', 0], vae: ['1', 2] } },
    '6': { class_type: 'SaveImage', inputs: { filename_prefix: 'velox', images: ['5', 0] } },
  };
}

function findComfyImage(entry: ComfyHistoryEntry): ComfyImageRef | null {
  for (const output of Object.values(entry.outputs || {})) {
    for (const image of output?.images || []) {
      if (typeof image?.filename === 'string' && image.filename) {
        return {
          filename: image.filename,
          subfolder: typeof image.subfolder === 'string' ? image.subfolder : '',
          type: typeof image.type === 'string' && image.type ? image.type : 'output',
        };
      }
    }
  }
  return null;
}

// Queues the workflow on /prompt, polls /history/<id> until SaveImage reports a file, then
// downloads it from /view and returns base64 + sniffed MIME. Any network failure or timeout
// throws, and the caller silently falls through to the Cloudflare chain.
async function runComfyUI(baseUrl: string, prompt: string, timeoutMs: number): Promise<GeneratedImage> {
  const deadline = Date.now() + timeoutMs;
  const queueResponse = await fetch(`${baseUrl}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: buildComfyWorkflow(prompt), client_id: `velox-${Date.now()}` }),
    signal: AbortSignal.timeout(Math.min(10_000, timeoutMs)),
  });
  const queued = (await queueResponse.json().catch(() => null)) as { prompt_id?: unknown; error?: unknown } | null;
  const promptId = typeof queued?.prompt_id === 'string' ? queued.prompt_id : '';
  if (!queueResponse.ok || !promptId) {
    throw new ModelError('comfyui', queueResponse.status, 'the workflow was rejected');
  }

  while (Date.now() < deadline) {
    await sleep(COMFY_POLL_INTERVAL_MS);
    let entry: ComfyHistoryEntry | undefined;
    try {
      const historyResponse = await fetch(`${baseUrl}/history/${encodeURIComponent(promptId)}`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!historyResponse.ok) continue;
      const history = (await historyResponse.json().catch(() => null)) as Record<string, ComfyHistoryEntry> | null;
      entry = history?.[promptId];
    } catch {
      continue;
    }
    if (!entry) continue;
    if (entry.status?.status_str === 'error') {
      throw new ModelError('comfyui', 500, 'generation failed inside ComfyUI');
    }
    const image = findComfyImage(entry);
    if (!image) continue;

    const params = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder, type: image.type });
    const imageResponse = await fetch(`${baseUrl}/view?${params.toString()}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!imageResponse.ok) throw new ModelError('comfyui', imageResponse.status, 'image download failed');
    const buffer = Buffer.from(await imageResponse.arrayBuffer());
    const mime = sniffMime(buffer);
    if (!mime) throw new ModelError('comfyui', 502, 'the downloaded file is not an image');
    return { base64: buffer.toString('base64'), mime };
  }

  throw new ModelError('comfyui', 504, 'generation timed out');
}

// Random starting point spreads requests evenly across the whole pool, then the remaining
// accounts act as rotation: a 429 means that account spent its daily neuron quota, so the
// next one is tried immediately without logging. Other failures are logged and skipped the
// same way: one bad token cannot break the chain. The shared deadline keeps this phase
// short so the handler can always answer in seconds.
function shuffled<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function runCloudflare(prompt: string, deadline: number): Promise<GeneratedImage> {
  const accounts = parseAccounts();
  if (accounts.length === 0) {
    throw new Error('Cloudflare credentials are not configured');
  }

  let lastError: unknown = null;
  for (const account of shuffled(accounts)) {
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

// Queues an anonymous SDXL job and returns its id at once. All waiting happens in the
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

  // Fair-use quota: the browser sets x-use-horde after its daily free images, so heavy
  // users skip the shared Cloudflare pool and never drain the balance other visitors need.
  const forceHorde = headerValue(req.headers, 'x-use-horde').toLowerCase() === 'true';

  // Two-engine chain that always answers immediately (an optional BYOK account is tried
  // first):
  //   1. Shared Cloudflare accounts, picked in random order and rotated instantly on quota
  //      exhaustion (429).
  //   2. AI Horde: the 512x512 SDXL job is queued and its id is returned as
  //      { pending, hordeId } in well under a second. The browser polls until the image is
  //      ready, so the request never waits inside Vercel (immune to the 10s free-plan limit).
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

  // Tier 0: the visitor's own ComfyUI, configured via the settings screen (x-comfyui-url)
  // or COMFYUI_URL on the server. It is free and unlimited; when the machine is off or the
  // tunnel is stale the attempt fails fast and the chain below still answers.
  let image: GeneratedImage | null = null;
  const comfyUrl = normalizeComfyUrl(
    headerValue(req.headers, 'x-comfyui-url') || process.env.COMFYUI_URL || '',
  );
  if (comfyUrl) {
    image = await attempt('comfyui', () => runComfyUI(comfyUrl, finalPrompt, COMFY_TIMEOUT_MS));
  }

  // Cloudflare must answer inside this budget; anything left then goes to AI Horde.
  const cloudflareDeadline = Date.now() + CLOUDFLARE_BUDGET_MS;

  if (!image && byokComplete) {
    image = await attempt('byok', () =>
      runModel(
        FLUX_MODEL,
        { prompt: finalPrompt, steps: 4 },
        byokId,
        byokToken,
        Math.max(1_000, Math.min(BYOK_TIMEOUT_MS, cloudflareDeadline - Date.now())),
      ),
    );
  }

  if (!image && !forceHorde) {
    image = await attempt('cloudflare', () => runCloudflare(finalPrompt, cloudflareDeadline));
  }

  // Quota used up in the browser or Cloudflare out of credits: queue the 512x512 SDXL job
  // and let the browser poll it.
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
