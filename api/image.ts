// Image generation on Vercel Edge Runtime (25s budget instead of the Hobby 10s limit).
// Order: Agnes AI first (rich models, slower), Cloudflare Workers AI as a fast fallback.
// Edge exposes the Web Fetch API only, so everything here uses Request/Response, Uint8Array
// and btoa — no Node Buffer.

import { clientIp, guardClient, guardRateLimit, webHeaderGetter } from './_security';

export const config = { runtime: 'edge' };

const AGNES_ENDPOINT = 'https://apihub.agnes-ai.com/v1/images/generations';
const AGNES_MODELS = ['agnes-image-2.1-flash', 'agnes-image-2.0-flash', 'agnes-image'];
const AGNES_TIMEOUT_MS = 18_000;
const AGNES_RETRY_DELAY_MS = 1_500;
const AGNES_RETRY_LIMIT = 1;

const CLOUDFLARE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const CLOUDFLARE_STEPS = 4;
const CLOUDFLARE_TIMEOUT_MS = 6_000;

// Image-to-image editing with the free FLUX.2 [klein] model. It accepts multipart/form-data
// with the source image capped at 768x768, so the client downsizes to that ceiling.
const CLOUDFLARE_EDIT_MODEL = '@cf/black-forest-labs/flux-2-klein-4b';
const CLOUDFLARE_EDIT_TIMEOUT_MS = 20_000;
const MAX_EDIT_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_EDIT_IMAGE_CHARS = Math.ceil((MAX_EDIT_IMAGE_BYTES * 4) / 3) + 16;
const MAX_RAW_PROMPT_CHARS = 4000;

const IMAGE_URL_FETCH_TIMEOUT_MS = 2_000;
const MAX_PROMPT_CHARS = 450;

const DEFAULT_DIMENSION = 1024;
const TEXT_MIN_DIMENSION = 256;
const TEXT_MAX_DIMENSION = 1280;
const EDIT_MAX_DIMENSION = 768;

type CloudflareError = { code?: unknown; message?: unknown };

type CloudflareResponse = {
  success?: boolean;
  errors?: CloudflareError[];
  result?: { image?: unknown } | string;
  image?: unknown;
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

// Cloudflare answered 200 but the payload carried no usable image. Unlike generic upstream
// failures, this one is surfaced verbatim (JSON snippet included) so the cause is visible.
class CloudflarePayloadError extends ImageError {
  constructor(message: string) {
    super(502, message);
    this.name = 'CloudflarePayloadError';
  }
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// Every success response carries the image under all common field names so any client
// build (image, imageUrl or url) finds it without a second round trip.
function imageSuccess(image: string): Response {
  return json({ success: true, image, imageUrl: image, url: image }, 200);
}

// Upstream provider text (quota ids, URLs, model names) is logged server-side only; clients
// always receive a generic, safe Arabic message.
function publicImageError(status: number, action: 'edit' | 'generate'): string {
  if (status === 429) return 'طلبات الصور كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.';
  if (status === 401 || status === 403) return 'تعذّر التحقق من محرك الصور حالياً. أعد المحاولة بعد لحظات.';
  if (status === 413) return 'الصورة أو الوصف أكبر من الحد المسموح. جرّب حجماً أصغر.';
  return action === 'edit'
    ? 'تعذّر تعديل الصورة حالياً. أعد المحاولة بعد لحظات.'
    : 'تعذّر إنشاء الصورة حالياً. أعد المحاولة بعد لحظات.';
}

// Payload errors keep their exact Cloudflare description; everything else stays behind the
// generic public message so upstream details never leak.
function imageFailureBody(failure: ImageError, action: 'edit' | 'generate'): string {
  if (failure instanceof CloudflarePayloadError) return failure.message;
  const status = failure.status >= 400 && failure.status <= 599 ? failure.status : 502;
  return publicImageError(status, action);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// Accepts either a raw base64 string or a full data URL and returns the decoded bytes.
function base64ToBytes(value: string): Uint8Array | null {
  const comma = value.indexOf(',');
  const payload = (comma >= 0 ? value.slice(comma + 1) : value).replace(/\s+/g, '');
  if (!payload || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  try {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function splitList(value: string | undefined): string[] {
  return (value || '')
    .split(',')
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function agnesKeys(): string[] {
  return splitList(process.env.AGNES_API_KEY);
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
  // Array.from keeps surrogate pairs (emoji) intact when cutting at 450 characters.
  return Array.from(cleaned).slice(0, MAX_PROMPT_CHARS).join('').trim();
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- Arabic prompt translation ----------

const GEMINI_TRANSLATE_MODEL = 'gemini-2.5-flash-lite';
const GEMINI_TRANSLATE_TIMEOUT_MS = 5_000;
const ARABIC_RANGE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

function hasArabic(value: string): boolean {
  return ARABIC_RANGE.test(value);
}

function stripArabic(value: string): string {
  return value
    .replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,]+|[\s,]+$/g, '')
    .trim();
}

// Text-to-image providers expect English prompts. Arabic descriptions are translated through
// Gemini flash-lite within a hard 5s budget; any failure falls back to stripping the Arabic
// words so the remaining English description still reaches the provider.
async function translateToEnglish(prompt: string): Promise<string> {
  const key = splitList(process.env.GEMINI_API_KEY)[0] || splitList(process.env.VITE_GEMINI_API_KEY)[0];
  if (!key) return '';
  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TRANSLATE_MODEL}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: `Translate this image description into one clean, professional English image-generation prompt. Keep every visual detail, remove duplicates, and output ONLY the English prompt with no quotes and no explanations:\n${prompt}`,
                },
              ],
            },
          ],
          systemInstruction: {
            parts: [
              {
                text: 'You convert image requests into English Stable Diffusion prompts. Output only the English prompt. Never output Arabic words, quotes, explanations or code fences.',
              },
            ],
          },
          generationConfig: { temperature: 0.2, maxOutputTokens: 256 },
        }),
        signal: AbortSignal.timeout(GEMINI_TRANSLATE_TIMEOUT_MS),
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
    const english = stripArabic(raw).replace(/\s+/g, ' ').trim().slice(0, 600);
    return english;
  } catch {
    return '';
  }
}

async function ensureEnglishPrompt(prompt: string): Promise<string> {
  if (!hasArabic(prompt)) return prompt;
  const translated = await translateToEnglish(prompt);
  if (translated) return translated;
  const english = stripArabic(prompt);
  // Never fail the drawing for a missing translation: keep whatever English remains, or a
  // neutral quality prompt when the description was Arabic-only.
  return english || 'high quality detailed visual, 8k resolution, sharp focus, masterpiece';
}

function isDimensionError(error: ImageError): boolean {
  if (error.status === 400 || error.status === 413 || error.status === 422) return true;
  return /dimension|size|resolution|width|height/i.test(error.message);
}

// A single Cloudflare account can run out of free neurons/quota; the caller silently rotates
// to the next comma-separated account instead of surfacing this to the user.
function isAccountExhausted(error: ImageError): boolean {
  return error.status === 402 || error.status === 429 || /quota|neurons|balance|credit|exhaust/i.test(error.message);
}

// flux-1-schnell only accepts multiples of 64 between 256 and 1280; anything invalid falls
// back to the default square and out-of-range values are clamped instead of rejected.
function clampDimension(value: unknown, fallback: number, min: number, max: number): number {
  const raw = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  const requested = Number.isFinite(raw) && raw > 0 ? raw : fallback;
  const clamped = Math.min(max, Math.max(min, requested));
  return Math.min(max, Math.max(min, Math.round(clamped / 64) * 64));
}

// Snap every request to one of the three verified Cloudflare sizes so generation never fails
// on an unsupported width/height: 1:1 -> 1024x1024, 9:16 -> 768x1024, 16:9 -> 1024x768.
function presetDimensions(width: number, height: number): { width: number; height: number } {
  if (height > width) return { width: 768, height: 1024 };
  if (width > height) return { width: 1024, height: 768 };
  return { width: 1024, height: 1024 };
}

function mimeFromContentType(contentType: string, fallback: string): string {
  const lower = contentType.toLowerCase();
  return lower.startsWith('image/') ? lower.split(';')[0].trim() : fallback;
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
// response reaches the client before the runtime kills the request.
async function resolveRemoteImage(url: string): Promise<ImageResult> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_URL_FETCH_TIMEOUT_MS) });
    if (!response.ok) return { imageUrl: url };
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.length === 0) return { imageUrl: url };
    const mime = mimeFromContentType(response.headers.get('content-type') || '', 'image/jpeg');
    return { image: `data:${mime};base64,${bytesToBase64(buffer)}` };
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

  const buffer = new Uint8Array(await response.arrayBuffer());
  if (!response.ok) {
    const text = new TextDecoder().decode(buffer.subarray(0, 400));
    throw new ImageError(response.status || 502, text || `HTTP ${response.status}`);
  }
  if (buffer.length === 0) throw new ImageError(502, 'وصلت صورة فارغة من محرك الصور.');
  const mime = mimeFromContentType(contentType, 'image/png');
  return { image: `data:${mime};base64,${bytesToBase64(buffer)}` };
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

// ---------- Cloudflare Workers AI ----------

function cloudflareMessage(data: CloudflareResponse | null): string {
  if (!data || !Array.isArray(data.errors)) return '';
  return data.errors
    .map((entry) => (typeof entry?.message === 'string' ? entry.message : ''))
    .filter(Boolean)
    .join(' | ');
}

function cloudflareEndpoint(accountId: string, model: string = CLOUDFLARE_MODEL): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${model}`;
}

// flux-1-schnell returns { result: { image: "<base64>" }, success: true }, some models nest
// differently ({ result: "<base64>" } or { image: "<base64>" }), and others stream raw bytes
// with an image/* content type; all three are normalised to a data URL here.
async function cloudflareImageFromResponse(response: Response): Promise<string> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  if (contentType.includes('application/json')) {
    const data = (await response.json().catch(() => null)) as CloudflareResponse | null;
    if (!response.ok || data?.success === false) {
      const upstream = cloudflareMessage(data);
      console.warn(`[api/image] Cloudflare responded ${response.status}${upstream ? `: ${upstream.slice(0, 160)}` : ''}`);
      throw new ImageError(response.status || 502, upstream || `HTTP ${response.status}`);
    }
    const result = data?.result;
    const fromResult = result && typeof result === 'object' ? result.image : result;
    const image = typeof fromResult === 'string' && fromResult ? fromResult : data?.image;
    if (typeof image !== 'string' || image.length === 0) {
      throw new CloudflarePayloadError(
        `رد غير متوقع من Cloudflare: ${JSON.stringify(data ?? null).slice(0, 200)}`,
      );
    }
    return /^data:image\//i.test(image) ? image : `data:image/jpeg;base64,${image}`;
  }

  const buffer = new Uint8Array(await response.arrayBuffer());
  if (!response.ok) {
    throw new ImageError(response.status || 502, new TextDecoder().decode(buffer.subarray(0, 400)) || `HTTP ${response.status}`);
  }
  if (buffer.length === 0) {
    throw new CloudflarePayloadError(
      `رد غير متوقع من Cloudflare: استجابة فارغة (content-type: ${contentType || 'غير معروف'})`,
    );
  }
  const mime = contentType.startsWith('image/') ? contentType.split(';')[0].trim() : 'image/png';
  return `data:${mime};base64,${bytesToBase64(buffer)}`;
}

async function requestCloudflare(
  account: CloudflareAccount,
  prompt: string,
  width: number,
  height: number,
): Promise<string> {
  const response = await fetch(cloudflareEndpoint(account.accountId), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${account.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prompt, steps: CLOUDFLARE_STEPS, width, height }),
    signal: AbortSignal.timeout(CLOUDFLARE_TIMEOUT_MS),
  });
  return cloudflareImageFromResponse(response);
}

async function requestCloudflareEdit(
  account: CloudflareAccount,
  prompt: string,
  image: Uint8Array,
  width: number,
  height: number,
): Promise<string> {
  // flux-2-klein-4b only accepts multipart/form-data; leave Content-Type unset so fetch
  // adds the multipart boundary automatically. Output is capped at 768x768 server-side.
  const form = new FormData();
  form.append('prompt', prompt);
  form.append('input_image_0', new Blob([image], { type: 'image/jpeg' }), 'input.jpg');
  form.append('width', String(width));
  form.append('height', String(height));

  const response = await fetch(cloudflareEndpoint(account.accountId, CLOUDFLARE_EDIT_MODEL), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${account.token}`,
    },
    body: form,
    signal: AbortSignal.timeout(CLOUDFLARE_EDIT_TIMEOUT_MS),
  });
  return cloudflareImageFromResponse(response);
}

async function generateWithCloudflare(
  prompt: string,
  accounts: CloudflareAccount[],
  width: number,
  height: number,
): Promise<string> {
  let lastError: ImageError | null = null;
  for (const account of accounts) {
    try {
      return await requestCloudflare(account, prompt, width, height);
    } catch (error) {
      if (error instanceof ImageError) {
        lastError = error;
        if (isAccountExhausted(error)) {
          console.warn(`[api/image] Cloudflare account exhausted, trying next: ${error.message.slice(0, 120)}`);
        }
        continue;
      }
      lastError = new ImageError(502, error instanceof Error ? error.message : String(error));
    }
  }
  throw lastError ?? new ImageError(502, 'تعذّر الاتصال بمحرك الصور.');
}

// Image editing rotates through the same comma-separated Cloudflare accounts as text-to-image.
async function generateWithCloudflareEdit(
  prompt: string,
  image: Uint8Array,
  accounts: CloudflareAccount[],
  width = EDIT_MAX_DIMENSION,
  height = EDIT_MAX_DIMENSION,
): Promise<string> {
  let lastError: ImageError | null = null;
  for (const account of accounts) {
    try {
      return await requestCloudflareEdit(account, prompt, image, width, height);
    } catch (error) {
      if (error instanceof ImageError) {
        lastError = error;
        if (isAccountExhausted(error)) {
          console.warn(`[api/image] Cloudflare edit account exhausted, trying next: ${error.message.slice(0, 120)}`);
        }
        continue;
      }
      lastError = new ImageError(502, error instanceof Error ? error.message : String(error));
    }
  }
  throw lastError ?? new ImageError(502, 'تعذّر الاتصال بمحرك الصور.');
}

// ---------- request handler ----------

export default async function handler(request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'طريقة الطلب غير مدعومة.' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' },
    });
  }

  const getHeader = webHeaderGetter(request.headers);
  const blocked = guardClient(getHeader);
  if (blocked) {
    return json({ error: blocked.error }, blocked.status);
  }
  const limited = guardRateLimit('image', clientIp(getHeader, 'anonymous'));
  if (limited) {
    return json({ error: limited.error }, limited.status);
  }

  const body = (await request.json().catch(() => null)) as
    | { prompt?: unknown; image?: unknown; init_image?: unknown; width?: unknown; height?: unknown }
    | null;

  if (typeof body?.prompt === 'string' && body.prompt.length > MAX_RAW_PROMPT_CHARS) {
    return json({ error: 'وصف الصورة طويل جداً. اختصره ثم أعد المحاولة.' }, 400);
  }
  let prompt = cleanPrompt(body?.prompt);
  if (!prompt) {
    return json({ error: 'يرجى إرسال وصف الصورة المطلوب.' }, 400);
  }
  // Arabic descriptions are translated to English here, before any provider sees the prompt.
  prompt = await ensureEnglishPrompt(prompt);
  const requestedWidth = clampDimension(body?.width, DEFAULT_DIMENSION, TEXT_MIN_DIMENSION, TEXT_MAX_DIMENSION);
  const requestedHeight = clampDimension(body?.height, DEFAULT_DIMENSION, TEXT_MIN_DIMENSION, TEXT_MAX_DIMENSION);
  const { width, height } = presetDimensions(requestedWidth, requestedHeight);

  const sourceField = typeof body?.image === 'string' ? body.image : typeof body?.init_image === 'string' ? body.init_image : '';
  if (sourceField.length > MAX_EDIT_IMAGE_CHARS) {
    return json({ error: 'حجم الصورة المرفقة كبير جداً على التعديل. جرّب صورة أصغر.' }, 413);
  }
  const sourceImage = sourceField ? base64ToBytes(sourceField) : null;
  if (sourceField && !sourceImage) {
    return json({ error: 'الصورة المرفقة غير صالحة. أعد رفعها بصيغة PNG أو JPEG.' }, 400);
  }
  if (sourceImage && sourceImage.length > MAX_EDIT_IMAGE_BYTES) {
    return json({ error: 'حجم الصورة المرفقة كبير جداً على التعديل. جرّب صورة أصغر.' }, 413);
  }

  const accounts = cloudflareAccounts();

  // An uploaded image turns the request into image-to-image editing on Cloudflare
  // (Agnes only supports text-to-image). Without one, keep the usual text-to-image pipeline.
  if (sourceImage) {
    if (accounts.length === 0) {
      return json({ error: 'خدمة تعديل الصور غير مهيأة على الخادم حالياً.' }, 500);
    }
    // Pin the reference face and identity ahead of the user's instruction so flux-2-klein-4b
    // keeps the uploaded subject recognizable instead of drifting into a new person.
    const editPrompt = `In image 0, strictly preserve the exact face, facial features, eyes, nose, mouth, identity, and natural proportions of the subject in image 0 without altering their face. Keep high photorealistic 8k quality, sharp focus, and natural lighting. Apply this edit to image 0: ${prompt}`.slice(0, 600);
    try {
      const image = await generateWithCloudflareEdit(editPrompt, sourceImage, accounts);
      return imageSuccess(image);
    } catch (error) {
      const failure = error instanceof ImageError ? error : new ImageError(502, String(error));
      // Some flux-2-klein-4b rollouts reject 768x768; retry at 512x512 silently.
      if (isDimensionError(failure)) {
        try {
          const image = await generateWithCloudflareEdit(editPrompt, sourceImage, accounts, 512, 512);
          return imageSuccess(image);
        } catch (fallbackError) {
          const fallbackFailure =
            fallbackError instanceof ImageError ? fallbackError : new ImageError(502, String(fallbackError));
          console.error('[api/image] Cloudflare edit failed at 512:', fallbackFailure.message);
          const status =
            fallbackFailure.status >= 400 && fallbackFailure.status <= 599 ? fallbackFailure.status : 502;
          return json({ error: imageFailureBody(fallbackFailure, 'edit') }, status);
        }
      }
      console.error('[api/image] Cloudflare edit failed:', failure.message);
      const status = failure.status >= 400 && failure.status <= 599 ? failure.status : 502;
      return json({ error: imageFailureBody(failure, 'edit') }, status);
    }
  }

  const keys = agnesKeys();
  if (keys.length === 0 && accounts.length === 0) {
    return json({ error: 'خدمة توليد الصور غير مهيأة على الخادم حالياً.' }, 500);
  }

  let agnesError: ImageError | null = null;

  if (keys.length > 0) {
    try {
      const result = await generateWithAgnes(prompt, keys);
      const resolved = result.image || result.imageUrl;
      if (!resolved) throw new ImageError(502, 'لم يُرجع محرك الصور أي بيانات للصورة.');
      return imageSuccess(resolved);
    } catch (error) {
      agnesError = error instanceof ImageError ? error : new ImageError(502, String(error));
      console.warn('[api/image] Agnes failed, falling back to Cloudflare:', agnesError.message);
    }
  }

  if (accounts.length > 0) {
    try {
      const image = await generateWithCloudflare(prompt, accounts, width, height);
      return imageSuccess(image);
    } catch (error) {
      const failure = error instanceof ImageError ? error : new ImageError(502, String(error));
      console.error('[api/image] Cloudflare failed:', failure.message);
      const status = failure.status >= 400 && failure.status <= 599 ? failure.status : 502;
      return json({ error: imageFailureBody(failure, 'generate') }, status);
    }
  }

  const status = agnesError && agnesError.status >= 400 && agnesError.status <= 599 ? agnesError.status : 502;
  return json({ error: publicImageError(status, 'generate') }, status);
}
