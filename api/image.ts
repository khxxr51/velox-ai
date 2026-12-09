// /api/image — Cloudflare Workers AI image generation and editing.
// Runs on the Node serverless runtime like the rest of the API, so it can use req/res and
// Buffer, and every code path answers with JSON (never an empty {} body).

import { clientIp, guardClient, guardRateLimit, nodeHeaderGetter } from './_security';

const CF_API_BASE = 'https://api.cloudflare.com/client/v4/accounts';
const GEN_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const EDIT_MODEL = '@cf/black-forest-labs/flux-2-klein-4b';
const GEN_STEPS = 4;

const GEN_TIMEOUT_MS = 18_000;
const EDIT_TIMEOUT_MS = 28_000;
const OVERALL_DEADLINE_MS = 42_000;

const GEN_DEFAULT_SIZE = 1024;
const EDIT_DEFAULT_SIZE = 768;
const MIN_SIZE = 512;
const MAX_SIZE = 1024;
const SIZE_STEP = 64;

const MAX_PROMPT_CHARS = 1000;
const MAX_RAW_PROMPT_CHARS = 4000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

const GEMINI_MODEL = 'gemini-2.5-flash-lite';
const GEMINI_TIMEOUT_MS = 5_000;
const ARABIC_RANGE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

type HandlerRequest = {
  method?: string;
  body?: unknown;
  headers?: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string };
};

type HandlerResponse = {
  status: (code: number) => HandlerResponse;
  json: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => unknown;
};

type CloudflareAccount = { accountId: string; token: string };

// Carries the exact upstream status/message so the rotation loop can decide whether to
// retry the same account (schema rejection) or move to the next pair.
class UpstreamError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
  }
}

function sendJson(res: HandlerResponse, status: number, body: unknown): unknown {
  res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res.setHeader?.('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

function sendImage(res: HandlerResponse, image: string): unknown {
  return sendJson(res, 200, { success: true, image, imageUrl: image, url: image });
}

// ---------- environment ----------

function readList(primary: string | undefined, secondary: string | undefined): string[] {
  return (primary || secondary || '')
    .split(',')
    .map((value) => value.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function cloudflareAccounts(): CloudflareAccount[] {
  const rawAccounts = readList(process.env.CLOUDFLARE_ACCOUNT_ID, process.env.CF_ACCOUNT_ID);
  const rawTokens = readList(process.env.CLOUDFLARE_API_TOKEN, process.env.CF_API_TOKEN);
  const count = Math.max(rawAccounts.length, rawTokens.length);
  const accounts: CloudflareAccount[] = [];
  for (let i = 0; i < count; i++) {
    // A single account id (or token) is reused for every entry of the longer list.
    const accountId = rawAccounts[i] ?? (rawAccounts.length === 1 ? rawAccounts[0] : '');
    const token = rawTokens[i] ?? (rawTokens.length === 1 ? rawTokens[0] : '');
    if (accountId && token) accounts.push({ accountId, token });
  }
  return accounts;
}

// ---------- request body ----------

function parseBody(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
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
  // Array.from keeps emoji/surrogate pairs intact when cutting the prompt length.
  return Array.from(cleaned).slice(0, MAX_PROMPT_CHARS).join('').trim();
}

// ---------- Arabic prompt translation ----------

function hasArabic(value: string): boolean {
  return ARABIC_RANGE.test(value);
}

function stripArabic(value: string): string {
  return value
    .replace(new RegExp(ARABIC_RANGE.source, 'g'), ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,]+|[\s,]+$/g, '')
    .trim();
}

async function translateToEnglish(prompt: string): Promise<string> {
  const key = readList(process.env.GEMINI_API_KEY, process.env.VITE_GEMINI_API_KEY)[0];
  if (!key) return '';
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: `Translate into one English image-generation prompt, keep every visual detail, output only the prompt:\n${prompt}` }] }],
          systemInstruction: {
            parts: [{ text: 'You convert image requests into English image prompts. Output only the English prompt, never Arabic, quotes or explanations.' }],
          },
          generationConfig: { temperature: 0.2, maxOutputTokens: 256 },
        }),
        signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      },
    );
    if (!response.ok) return '';
    const data = (await response.json().catch(() => null)) as
      | { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> }
      | null;
    const raw = (data?.candidates?.[0]?.content?.parts ?? [])
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join(' ')
      .replace(/```[a-z]*|```/gi, ' ')
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
      .trim();
    return stripArabic(raw).slice(0, 900);
  } catch {
    return '';
  }
}

async function ensureEnglishPrompt(prompt: string): Promise<string> {
  if (!hasArabic(prompt)) return prompt;
  const translated = await translateToEnglish(prompt);
  if (translated) return translated;
  // Translation is best-effort: keep any English part, otherwise use a neutral prompt.
  return stripArabic(prompt) || 'high quality detailed image, 8k resolution, sharp focus';
}

// ---------- dimensions ----------

// Multiples of 64 inside 512..1024, exactly what both Cloudflare models accept.
function snapDimension(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  const requested = Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  const clamped = Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(requested)));
  return Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(clamped / SIZE_STEP) * SIZE_STEP));
}

// ---------- uploaded image ----------

function decodeImage(value: string): Buffer | null {
  const payload = (value.includes(',') ? value.slice(value.indexOf(',') + 1) : value).replace(/\s+/g, '');
  if (!payload) return null;
  try {
    const bytes = Buffer.from(payload, 'base64');
    return bytes.length > 0 ? bytes : null;
  } catch {
    return null;
  }
}

// ---------- Cloudflare ----------

function endpoint(accountId: string, model: string): string {
  return `${CF_API_BASE}/${encodeURIComponent(accountId)}/ai/run/${model}`;
}

function cloudflareError(data: unknown): string {
  const payload = data as { errors?: Array<{ message?: unknown }>; error?: unknown; message?: unknown } | null;
  if (payload && Array.isArray(payload.errors)) {
    const joined = payload.errors
      .map((entry) => (typeof entry?.message === 'string' ? entry.message : ''))
      .filter(Boolean)
      .join(' | ');
    if (joined) return joined;
  }
  if (typeof payload?.error === 'string' && payload.error) return payload.error;
  if (payload?.error && typeof payload.error === 'object') {
    const message = (payload.error as { message?: unknown }).message;
    if (typeof message === 'string' && message) return message;
  }
  if (typeof payload?.message === 'string' && payload.message) return payload.message;
  return '';
}

function toDataUrl(image: string): string {
  const trimmed = image.trim();
  if (!trimmed) return '';
  return /^data:image\//i.test(trimmed) ? trimmed : `data:image/jpeg;base64,${trimmed}`;
}

// Reads every Cloudflare response shape: raw image bytes, { result: { image } },
// { result: "<base64>" } or { image: "<base64>" }.
async function readCloudflareImage(response: Response): Promise<string> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  if (contentType.startsWith('image/') || contentType.includes('octet-stream')) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!response.ok) throw new UpstreamError(response.status || 502, `HTTP ${response.status}`);
    if (bytes.length === 0) throw new UpstreamError(502, 'وصلت صورة فارغة من Cloudflare');
    const mime = contentType.startsWith('image/') ? contentType.split(';')[0].trim() : 'image/jpeg';
    return `data:${mime};base64,${bytes.toString('base64')}`;
  }

  const text = await response.text();
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  const payload = data as
    | { success?: boolean; result?: { image?: unknown; images?: unknown[] } | string; image?: unknown }
    | null;

  if (!response.ok || payload?.success === false) {
    const message = cloudflareError(data) || (text.trim() ? text.trim().slice(0, 300) : `HTTP ${response.status}`);
    throw new UpstreamError(response.status || 502, message);
  }

  const result = payload?.result;
  const candidates: unknown[] = [
    result && typeof result === 'object' ? result.image : undefined,
    typeof result === 'string' ? result : undefined,
    result && typeof result === 'object' ? result.images?.[0] : undefined,
    payload?.image,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const image = toDataUrl(candidate);
      if (image) return image;
    }
  }

  throw new UpstreamError(502, cloudflareError(data) || 'لم يُرجع Cloudflare صورة في الاستجابة');
}

function toUpstreamError(error: unknown): UpstreamError {
  if (error instanceof UpstreamError) return error;
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return new UpstreamError(504, 'انتهت مهلة الاتصال بـ Cloudflare');
    }
    return new UpstreamError(502, error.message || 'فشل الاتصال بـ Cloudflare');
  }
  return new UpstreamError(502, 'فشل التوليد من Cloudflare');
}

// Any 400/422 that mentions the size fields means this deployment of flux-1-schnell no
// longer accepts width/height, so the same account is retried with prompt + steps only.
function rejectedDimensions(failure: UpstreamError): boolean {
  if (failure.status !== 400 && failure.status !== 413 && failure.status !== 422) return false;
  return /width|height|dimension|size|additional|unexpected|allowed|schema/i.test(failure.message);
}

async function generateFromAccount(
  account: CloudflareAccount,
  prompt: string,
  width: number,
  height: number,
  deadline: number,
): Promise<string> {
  const bodies: Array<Record<string, unknown>> = [
    { prompt, width, height, steps: GEN_STEPS },
    { prompt, steps: GEN_STEPS },
  ];
  let lastError: UpstreamError | null = null;

  for (let index = 0; index < bodies.length; index++) {
    const timeLeft = deadline - Date.now();
    if (timeLeft < 1_500) break;
    try {
      const response = await fetch(endpoint(account.accountId, GEN_MODEL), {
        method: 'POST',
        headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(bodies[index]),
        signal: AbortSignal.timeout(Math.min(GEN_TIMEOUT_MS, timeLeft)),
      });
      return await readCloudflareImage(response);
    } catch (error) {
      lastError = toUpstreamError(error);
      if (index === 0 && rejectedDimensions(lastError)) continue;
      throw lastError;
    }
  }

  throw lastError ?? new UpstreamError(502, 'فشل التوليد من Cloudflare');
}

async function editWithAccount(
  account: CloudflareAccount,
  prompt: string,
  image: Buffer,
  width: number,
  height: number,
  deadline: number,
): Promise<string> {
  const timeLeft = deadline - Date.now();
  if (timeLeft < 1_500) throw new UpstreamError(504, 'انتهت مهلة تعديل الصورة');

  // flux-2-klein-4b takes multipart/form-data only; fetch adds the boundary automatically
  // when Content-Type is left unset.
  const form = new FormData();
  form.append('prompt', prompt);
  form.append('input_image_0', new Blob([Uint8Array.from(image)], { type: 'image/jpeg' }), 'input.jpg');
  form.append('width', String(width));
  form.append('height', String(height));

  const response = await fetch(endpoint(account.accountId, EDIT_MODEL), {
    method: 'POST',
    headers: { Authorization: `Bearer ${account.token}` },
    body: form,
    signal: AbortSignal.timeout(Math.min(EDIT_TIMEOUT_MS, timeLeft)),
  });
  return readCloudflareImage(response);
}

async function rotateAccounts(
  accounts: CloudflareAccount[],
  deadline: number,
  attempt: (account: CloudflareAccount) => Promise<string>,
  label: string,
): Promise<string> {
  let lastError: UpstreamError | null = null;
  for (const account of accounts) {
    if (deadline - Date.now() < 1_500) break;
    try {
      return await attempt(account);
    } catch (error) {
      lastError = toUpstreamError(error);
      const id = account.accountId.slice(0, 6);
      console.warn(`[api/image] ${label} failed on account ${id}…: ${lastError.message.slice(0, 160)}`);
    }
  }
  throw lastError ?? new UpstreamError(502, 'فشل التوليد من Cloudflare');
}

// ---------- handler ----------

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  const startedAt = Date.now();

  try {
    if (req.method !== 'POST') {
      res.setHeader?.('Allow', 'POST');
      return sendJson(res, 405, { error: 'طريقة الطلب غير مدعومة.' });
    }

    const getHeader = nodeHeaderGetter(req.headers);
    const blocked = guardClient(getHeader);
    if (blocked) return sendJson(res, blocked.status, { error: blocked.error });

    const ip = req.ip || req.socket?.remoteAddress || clientIp(getHeader, 'unknown');
    const limited = guardRateLimit('image', ip);
    if (limited) return sendJson(res, limited.status, { error: limited.error });

    const accounts = cloudflareAccounts();
    if (accounts.length === 0) {
      return sendJson(res, 500, { error: 'مفاتيح Cloudflare غير مقروءة في Vercel' });
    }

    const body = parseBody(req.body);
    if (typeof body.prompt === 'string' && body.prompt.length > MAX_RAW_PROMPT_CHARS) {
      return sendJson(res, 400, { error: 'وصف الصورة طويل جداً. اختصره ثم أعد المحاولة.' });
    }

    let prompt = cleanPrompt(body.prompt);
    if (!prompt) return sendJson(res, 400, { error: 'يرجى إرسال وصف الصورة المطلوب.' });
    prompt = await ensureEnglishPrompt(prompt);

    const rawImage = firstString(body.image, body.init_image, body.source_image, body.input_image);
    const sourceImage = rawImage ? decodeImage(rawImage) : null;
    if (rawImage && !sourceImage) {
      return sendJson(res, 400, { error: 'الصورة المرفقة غير صالحة. أعد رفعها بصيغة PNG أو JPEG.' });
    }
    if (sourceImage && sourceImage.length > MAX_IMAGE_BYTES) {
      return sendJson(res, 413, { error: 'حجم الصورة المرفقة كبير جداً على التعديل. جرّب صورة أصغر.' });
    }

    const deadline = startedAt + OVERALL_DEADLINE_MS;

    if (sourceImage) {
      const width = snapDimension(body.width, EDIT_DEFAULT_SIZE);
      const height = snapDimension(body.height, EDIT_DEFAULT_SIZE);
      const editPrompt = `Keep the face, identity and proportions of the subject in image 0. Apply this edit: ${prompt}`.slice(0, 900);
      try {
        const image = await rotateAccounts(
          accounts,
          deadline,
          (account) => editWithAccount(account, editPrompt, sourceImage, width, height, deadline),
          'edit',
        );
        return sendImage(res, image);
      } catch (error) {
        const failure = toUpstreamError(error);
        console.error('[api/image] edit failed:', failure.message);
        return sendJson(res, 502, { error: failure.message || 'فشل تعديل الصورة من Cloudflare' });
      }
    }

    const width = snapDimension(body.width, GEN_DEFAULT_SIZE);
    const height = snapDimension(body.height, GEN_DEFAULT_SIZE);
    try {
      const image = await rotateAccounts(
        accounts,
        deadline,
        (account) => generateFromAccount(account, prompt, width, height, deadline),
        'generate',
      );
      return sendImage(res, image);
    } catch (error) {
      const failure = toUpstreamError(error);
      console.error('[api/image] generation failed:', failure.message);
      return sendJson(res, 502, { error: failure.message || 'فشل التوليد من Cloudflare' });
    }
  } catch (error) {
    console.error('[api/image] unhandled error:', error);
    // Absolute last resort: still answer with JSON so the client never receives {}.
    try {
      return sendJson(res, 500, { error: 'تعذّر إنشاء الصورة حالياً. أعد المحاولة بعد لحظات.' });
    } catch {
      return res.status(500).json({ error: 'تعذّر إنشاء الصورة حالياً. أعد المحاولة بعد لحظات.' });
    }
  }
}
