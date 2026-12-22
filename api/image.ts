// /api/image — Cloudflare Workers AI image generation and editing.
// Vercel runs this file as native ESM (package.json "type": "module"), so it must not import
// any local helper: extensionless relative imports crash the function at load with
// FUNCTION_INVOCATION_FAILED (HTTP 500, empty body). Everything needed lives in this file,
// every path answers JSON, and the whole handler is wrapped in one try/catch.

import { createHash } from 'node:crypto';
import { getAvailableKeys, getNextKey, markKeyCooldown } from './_lib/keyPool.js';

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
// 8 MB of binary becomes ~11 MB of base64, plus the prompt and JSON framing.
const MAX_BODY_BYTES = 12 * 1024 * 1024;

// gemini-2.5-flash is retired for new users (HTTP 404 "no longer available"); never call it.
const GEMINI_MODELS = ['gemini-3.5-flash-lite'];
const GEMINI_TIMEOUT_MS = 5_000;
const ARABIC_RANGE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

// ---------- inline client guard / rate limit (no local imports) ----------

type HeaderGetter = (name: string) => string | null;

const TOKEN_VERIFY_TIMEOUT_MS = 4_000;

function headerGetter(headers?: Record<string, unknown>): HeaderGetter {
  return (name) => {
    const value = headers?.[name.toLowerCase()];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
    return null;
  };
}

function readEnv(...names: string[]): string {
  for (const name of names) {
    const value = (process.env[name] || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
    if (value) return value;
  }
  return '';
}

function supabaseApiUrl(): string {
  const raw = readEnv('SUPABASE_URL', 'VITE_SUPABASE_URL');
  if (!raw) return '';
  const bareRef = raw.match(/^[a-z0-9]{20}$/i);
  if (bareRef) return `https://${bareRef[0].toLowerCase()}.supabase.co`;
  try {
    const parsed = new URL(raw);
    const refFromPath = parsed.pathname.match(/\/project\/([a-z0-9]{20})/i);
    if (refFromPath) return `https://${refFromPath[1].toLowerCase()}.supabase.co`;
    if (/^[a-z0-9]{20}\.supabase\.co$/i.test(parsed.hostname)) {
      return `https://${parsed.hostname.toLowerCase()}`;
    }
  } catch {
    // fall through to the known project URL
  }
  return '';
}

function bearerToken(get: HeaderGetter): string | null {
  return (get('authorization') || '').match(/^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i)?.[1] ?? null;
}

// Reject expired JWTs locally (exp is checked before any Supabase round-trip). Tokens
// without a numeric exp are treated as invalid.
function jwtExpiryMs(token: string): number | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

// Only a Supabase-confirmed access token authorises image generation. X-Velox-Client and
// X-Velox-Secret are public constants, so accepting them was an authentication bypass.
// No cache: every request re-verifies with /auth/v1/user, so revocation takes effect at once.
async function verifyAccessToken(token: string): Promise<string | null> {
  const expMs = jwtExpiryMs(token);
  if (expMs === null || expMs <= Date.now()) return null;
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return null;
  try {
    const response = await fetch(`${supabaseApiUrl()}/auth/v1/user`, {
      method: 'GET',
      headers: { apikey: anonKey, Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TOKEN_VERIFY_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json().catch(() => null)) as { id?: unknown } | null;
    return typeof data?.id === 'string' && data.id ? data.id : null;
  } catch {
    return null;
  }
}

async function authenticate(get: HeaderGetter): Promise<string | null> {
  const token = bearerToken(get);
  if (!token) return null;
  return verifyAccessToken(token);
}

const imageHits = new Map<string, number[]>();
const IMAGE_RATE_MAX = 6;
const IMAGE_RATE_WINDOW_MS = 60_000;

// Keyed by the verified user id so the quota follows the account, not a spoofable IP.
function imageRateLimited(userId: string): boolean {
  const now = Date.now();
  const recent = (imageHits.get(userId) || []).filter((stamp) => now - stamp < IMAGE_RATE_WINDOW_MS);
  if (recent.length >= IMAGE_RATE_MAX) {
    imageHits.set(userId, recent);
    return true;
  }
  recent.push(now);
  imageHits.set(userId, recent);
  if (imageHits.size > 5000) {
    for (const [key, stamps] of imageHits) {
      if (!stamps.some((stamp) => now - stamp < IMAGE_RATE_WINDOW_MS)) imageHits.delete(key);
    }
  }
  return false;
}

// check_rate_limit is executable only by service_role. The decision is fail-closed: a
// missing key, transport error, non-2xx answer or unreadable body is 'unavailable' and the
// caller answers 503 instead of allowing the request.
const RATE_RPC_TIMEOUT_MS = 1_500;

// check_rate_limit rejects keys longer than 120 characters. A long subject is hashed instead
// of rejected, so the key is always `scope:sha256_<32 hex>`-shaped and well under the limit.
const RATE_KEY_MAX = 120;

function rateKey(scope: string, subject: string): string {
  const raw = `${scope}:${subject}`;
  if (raw.length <= RATE_KEY_MAX) return raw;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  return `${scope}:sha256_${digest}`;
}

type RateLimitState = 'allowed' | 'limited' | 'unavailable';

async function globalRateLimit(
  scope: string,
  subject: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitState> {
  const serviceKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!serviceKey) return 'unavailable';
  try {
    const response = await fetch(`${supabaseApiUrl()}/rest/v1/rpc/check_rate_limit`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        p_key: rateKey(scope, subject),
        p_limit: limit,
        p_window_seconds: windowSeconds,
      }),
      signal: AbortSignal.timeout(RATE_RPC_TIMEOUT_MS),
    });
    if (!response.ok) return 'unavailable';
    const allowed = await response.json().catch(() => null);
    if (typeof allowed !== 'boolean') return 'unavailable';
    return allowed ? 'allowed' : 'limited';
  } catch {
    return 'unavailable';
  }
}

// Server-only incident reporter (fire-and-forget, never blocks the user).
async function reportGuardianIncident(scope: string, message: string): Promise<void> {
  try {
    const serviceKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
    const url = supabaseApiUrl();
    if (!serviceKey || !url) return;
    const severity = /failover|down|timeout|crash|fatal|500/i.test(message) ? 'critical' : 'warning';
    const response = await fetch(`${url}/rest/v1/guardian_incidents`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      },
      body: JSON.stringify({
        scope,
        severity,
        message: message.slice(0, 500),
        diagnosis: 'recorded from /api/image',
        action: 'log',
        path: null,
        stack: null,
        resolved: false,
      }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return;
  } catch {
    // Reporting must never break the request path.
  }
}

// ---------- environment ----------

function readList(primary: string | undefined, secondary: string | undefined): string[] {
  return (primary || secondary || '')
    .split(/[,\n\r]+/)
    .map((value) => value.trim().replace(/^["'`]+|["'`]+$/g, '').trim())
    .filter(Boolean);
}

function readGeminiKeys(): string[] {
  const raw = readEnv('GEMINI_API_KEY', 'GEMINI_API_KEYS');
  return raw
    .split(/[,\n\r]+/)
    .map((k) => k.trim().replace(/^["'`]+|["'`]+$/g, '').trim())
    .filter(Boolean);
}

type CloudflareAccount = { accountId: string; token: string };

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

// ---------- prompt ----------

function cleanPrompt(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, MAX_PROMPT_CHARS).join('').trim();
}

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
  const keys = readGeminiKeys();
  const key = keys.length ? keys[Math.floor(Math.random() * keys.length)] : '';
  if (!key) return '';
  for (const model of GEMINI_MODELS) {
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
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
      if (!response.ok) continue;
      const data = (await response.json().catch(() => null)) as
        | { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> }
        | null;
      const raw = (data?.candidates?.[0]?.content?.parts ?? [])
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join(' ')
        .replace(/```[a-z]*|```/gi, ' ')
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
        .trim();
      const translated = stripArabic(raw).slice(0, 900);
      if (translated) return translated;
    } catch {
      // Fall through to the next model.
    }
  }
  return '';
}

async function ensureEnglishPrompt(prompt: string): Promise<string> {
  if (!hasArabic(prompt)) return prompt;
  const translated = await translateToEnglish(prompt);
  if (translated) return translated;
  // Translation is best-effort: keep any English part, otherwise use a neutral prompt.
  return stripArabic(prompt) || 'high quality detailed image, 8k resolution, sharp focus';
}

// ---------- dimensions / uploaded image ----------

type RasterMime = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

// Multiples of 64 inside 512..1024, exactly what both Cloudflare models accept.
function snapDimension(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  const requested = Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  const clamped = Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(requested)));
  return Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.round(clamped / SIZE_STEP) * SIZE_STEP));
}

// The client declares no MIME for edit payloads, so the real format is read from the file
// signature; anything that is not a supported raster image is rejected before it reaches
// Cloudflare (no SVG/HTML/executable payloads can be smuggled through base64).
function sniffRaster(bytes: Buffer): RasterMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 6 && bytes.toString('ascii', 0, 3) === 'GIF') return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function decodeImage(value: string): { bytes: Buffer; mime: RasterMime } | null {
  const payload = (value.includes(',') ? value.slice(value.indexOf(',') + 1) : value).replace(/\s+/g, '');
  if (!payload || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  try {
    const bytes = Buffer.from(payload, 'base64');
    if (bytes.length < 32) return null;
    const mime = sniffRaster(bytes);
    return mime ? { bytes, mime } : null;
  } catch {
    return null;
  }
}

// ---------- Cloudflare ----------

class UpstreamError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
  }
}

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
    const bytes = Buffer.from(await response.arrayBuffer()).toString('base64');
    if (!response.ok) throw new UpstreamError(response.status || 502, `HTTP ${response.status}`);
    if (!bytes) throw new UpstreamError(502, 'وصلت صورة فارغة من Cloudflare');
    const mime = contentType.startsWith('image/') ? contentType.split(';')[0].trim() : 'image/jpeg';
    return `data:${mime};base64,${bytes}`;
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

function shouldCooldown(error: UpstreamError): boolean {
  return error.status === 429 || error.status === 502 || error.status === 503;
}

// Provider error bodies may contain endpoint names, account ids or schema details. Only our
// own Arabic messages are surfaced; everything else is logged server-side and replaced with
// a stable Arabic notice that still names the operation and status, so a failure is
// actionable ("edit failed (HTTP 403)") instead of a vague dead end.
function publicImageError(error: UpstreamError, operation: 'generate' | 'edit' = 'generate'): string {
  const what = operation === 'edit' ? 'تعديل' : 'توليد';
  if (error.status === 504) return `انتهت مهلة ${what} الصورة. أعد المحاولة.`;
  if (error.status === 429) return 'خدمة توليد الصور مشغولة الآن. أعد المحاولة بعد لحظات.';
  const message = error.message.trim();
  if (message && !/[A-Za-z]{3,}/.test(message)) return message;
  return `تعذّر ${what} الصورة الآن (HTTP ${error.status || 502}). أعد المحاولة بعد لحظات.`;
}

// A 400/422 mentioning the size fields means this rollout of flux-1-schnell no longer
// accepts width/height, so the same account is retried with prompt + steps only.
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
  mime: RasterMime,
  width: number,
  height: number,
  deadline: number,
): Promise<string> {
  const timeLeft = deadline - Date.now();
  if (timeLeft < 1_500) throw new UpstreamError(504, 'انتهت مهلة تعديل الصورة');

  // flux-2-klein-4b takes multipart/form-data only; fetch adds the boundary automatically
  // when Content-Type is left unset. The real detected MIME/ext override any client claim.
  const extension = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : mime === 'image/gif' ? 'gif' : 'jpg';
  const form = new FormData();
  form.append('prompt', prompt);
  form.append('input_image_0', new Blob([Uint8Array.from(image)], { type: mime }), `input.${extension}`);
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
  for (let index = 0; index < accounts.length; index++) {
    const account = accounts[index];
    if (deadline - Date.now() < 1_500) break;
    try {
      return await attempt(account);
    } catch (error) {
      lastError = toUpstreamError(error);
      if (shouldCooldown(lastError)) markKeyCooldown('cloudflare', index);
      const id = account.accountId.slice(0, 6);
      console.warn(`[api/image] ${label} failed on account ${id}…: ${lastError.message.slice(0, 160)}`);
    }
  }
  throw lastError ?? new UpstreamError(502, 'فشل التوليد من Cloudflare');
}

const GEMINI_IMAGE_MODEL = 'gemini-2.5-flash-image';
const GEMINI_IMAGE_TIMEOUT_MS = 30_000;
const POLLINATIONS_TIMEOUT_MS = 25_000;

// ---------- Gemini Image (Nano Banana) ----------

async function generateWithGemini(
  prompt: string,
  width: number,
  height: number,
  source?: { bytes: Buffer; mime: RasterMime } | null,
): Promise<string> {
  const keys = getAvailableKeys('gemini', readGeminiKeys());
  const key = keys.length ? keys[0] : getNextKey('gemini');
  if (!key) throw new UpstreamError(403, 'مفتاح Gemini غير مهيأ');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_IMAGE_MODEL}:generateContent?key=${encodeURIComponent(key)}`;
  // Nano Banana edits through the same endpoint: text part + inlineData image part.
  // parts order matters — the reference image first anchors identity, then the edit ask.
  const parts: Array<Record<string, unknown>> = source
    ? [
        { inlineData: { mimeType: source.mime, data: source.bytes.toString('base64') } },
        { text: prompt },
      ]
    : [{ text: prompt }];
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseModalities: ['IMAGE'],
        responseMimeType: 'image/png',
      },
    }),
    signal: AbortSignal.timeout(GEMINI_IMAGE_TIMEOUT_MS),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    const status = response.status || 502;
    if (status === 429 || status === 502 || status === 503) {
      const index = keys.indexOf(key);
      if (index >= 0) markKeyCooldown('gemini', index);
    }
    throw new UpstreamError(status, text.slice(0, 300) || `HTTP ${response.status}`);
  }
  const data = (await response.json().catch(() => null)) as
    | { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string }; text?: string }> } }> }
    | null;
  for (const candidate of data?.candidates ?? []) {
    for (const part of candidate?.content?.parts ?? []) {
      if (part.inlineData?.data && part.inlineData?.mimeType?.startsWith('image/')) {
        return `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`;
      }
    }
  }
  throw new UpstreamError(502, 'لم يُرجع Gemini صورة في الاستجابة');
}

// ---------- Pollinations (free fallback) ----------

async function generateWithPollinations(
  prompt: string,
  width: number,
  height: number,
): Promise<string> {
  const params = new URLSearchParams({
    model: 'flux',
    nologo: 'true',
    enhance: 'true',
    width: String(width),
    height: String(height),
    seed: String(Math.floor(Math.random() * 1_000_000)),
  });
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?${params}`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(POLLINATIONS_TIMEOUT_MS),
    redirect: 'follow',
  });
  if (!response.ok) {
    throw new UpstreamError(response.status || 502, `Pollinations HTTP ${response.status}`);
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.startsWith('image/')) {
    throw new UpstreamError(502, 'استجابة Pollinations ليست صورة');
  }
  const bytes = Buffer.from(await response.arrayBuffer()).toString('base64');
  if (!bytes) throw new UpstreamError(502, 'وصلت صورة فارغة من Pollinations');
  const mime = contentType.split(';')[0].trim() || 'image/jpeg';
  return `data:${mime};base64,${bytes}`;
}

// ---------- handler ----------

export default async function handler(req: any, res: any) {
  try {
    res.setHeader?.('Access-Control-Allow-Origin', '*');
    res.setHeader?.('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader?.('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req?.method && req.method === 'OPTIONS') {
      return res.status(204).end?.();
    }
    if (req?.method && req.method !== 'POST') {
      if (typeof res.setHeader === 'function') res.setHeader('Allow', 'POST');
      return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
    }

    if (!supabaseApiUrl()) {
      return res.status(503).json({ error: 'خدمة إنشاء الصور غير مهيأة على الخادم.' });
    }

    const get = headerGetter(req?.headers);
    const userId = await authenticate(get);
    if (!userId) {
      return res.status(401).json({ error: 'يجب تسجيل الدخول للمتابعة. أرسل Access Token صالحاً.' });
    }
    if (imageRateLimited(userId)) {
      return res.status(429).json({ error: 'طلبات الصور كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.' });
    }
    const rateState = await globalRateLimit('image', userId, IMAGE_RATE_MAX, IMAGE_RATE_WINDOW_MS / 1000);
    if (rateState === 'unavailable') {
      return res.status(503).json({ error: 'خدمة تحديد الطلبات غير متاحة الآن. أعد المحاولة بعد لحظات.' });
    }
    if (rateState === 'limited') {
      return res.status(429).json({ error: 'طلبات الصور كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.' });
    }

    const contentLength = Number(req?.headers?.['content-length'] || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return res.status(413).json({ error: 'حجم الطلب كبير جداً. الحد الأقصى 12 ميجابايت.' });
    }

    const accounts = cloudflareAccounts();
    const userGeminiKey = (req.headers?.['x-user-gemini-key'] as string || '').trim();
    const geminiKeys = userGeminiKey ? [userGeminiKey] : readGeminiKeys();
    const geminiKey = geminiKeys.length ? geminiKeys[0] : '';

    let body: any = {};
    try {
      body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    } catch {
      return res.status(400).json({ error: 'صيغة الطلب غير صالحة.' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'صيغة الطلب غير صالحة.' });
    }
    if (typeof body.prompt === 'string' && body.prompt.length > MAX_RAW_PROMPT_CHARS) {
      return res.status(400).json({ error: 'وصف الصورة طويل جداً. اختصره ثم أعد المحاولة.' });
    }

    let prompt = cleanPrompt(body.prompt);
    if (!prompt) return res.status(400).json({ error: 'يرجى إرسال وصف الصورة المطلوب.' });
    prompt = await ensureEnglishPrompt(prompt);

    const rawImage = [body.image, body.init_image, body.source_image, body.input_image].find(
      (value): value is string => typeof value === 'string' && value.trim().length > 0,
    ) || '';
    if (rawImage.length > Math.ceil(MAX_IMAGE_BYTES * 1.4)) {
      return res.status(413).json({ error: 'حجم الصورة المرفقة كبير جداً على التعديل. جرّب صورة أصغر.' });
    }
    const sourceImage = rawImage ? decodeImage(rawImage) : null;
    if (rawImage && !sourceImage) {
      return res.status(400).json({ error: 'الصورة المرفقة غير صالحة. أعد رفعها بصيغة PNG أو JPEG أو WebP أو GIF.' });
    }
    if (sourceImage && sourceImage.bytes.length > MAX_IMAGE_BYTES) {
      return res.status(413).json({ error: 'حجم الصورة المرفقة كبير جداً على التعديل. جرّب صورة أصغر.' });
    }

    const deadline = Date.now() + OVERALL_DEADLINE_MS;
    const requestedModel = typeof body.model === 'string' ? body.model.trim().toLowerCase() : 'auto';

    if (sourceImage) {
      const width = snapDimension(body.width, EDIT_DEFAULT_SIZE);
      const height = snapDimension(body.height, EDIT_DEFAULT_SIZE);
      const editPrompt = `Edit input_image_0: keep the exact same composition, subject identity, face, pose, framing, background and geometry. Change ONLY this: ${prompt}. Do not redraw unrelated elements.`.slice(0, 1200);

      // Explicit Nano Banana edit: try Gemini first; if it's unavailable or rejects,
      // fall back to Cloudflare flux editing (the chosen engine must actually receive
      // the reference image — previously the edit branch ignored body.model entirely
      // and always went to Cloudflare, so "Nano Banana" edits silently failed whenever
      // Cloudflare keys were absent or rejected).
      if (requestedModel === 'nano-banana' || requestedModel === 'gemini') {
        if (geminiKey) {
          try {
            const image = await generateWithGemini(editPrompt, width, height, sourceImage);
            return res.status(200).json({ success: true, image });
          } catch (err: unknown) {
            const failure = toUpstreamError(err);
            console.error('[api/image] Gemini edit failed, falling back:', failure.status, failure.message.slice(0, 200));
          }
        }
        // No Gemini key or Gemini rejected: fall through to Cloudflare edit below.
      }

      if (accounts.length === 0) {
        return res.status(500).json({ error: 'تعديل الصور يتطلب Cloudflare أو مفتاح Gemini. المفاتيح غير مهيأة.' });
      }
      try {
        const image = await rotateAccounts(
          accounts,
          deadline,
          (account) => editWithAccount(account, editPrompt, sourceImage.bytes, sourceImage.mime, width, height, deadline),
          'edit',
        );
        return res.status(200).json({ success: true, image });
      } catch (err: unknown) {
        const failure = toUpstreamError(err);
        console.error('[api/image] Edit failed:', failure.status, failure.message.slice(0, 200));
        return res.status(failure.status === 504 ? 504 : 502).json({ error: publicImageError(failure, 'edit') });
      }
    }

    const width = snapDimension(body.width, GEN_DEFAULT_SIZE);
    const height = snapDimension(body.height, GEN_DEFAULT_SIZE);

    const useGemini = requestedModel === 'nano-banana' || requestedModel === 'gemini';
    const useFreeFlux = requestedModel === 'flux-free';

    if (useGemini) {
      if (geminiKey) {
        try {
          const image = await generateWithGemini(prompt, width, height);
          return res.status(200).json({ success: true, image });
        } catch (err: unknown) {
          const failure = toUpstreamError(err);
          console.error('[api/image] Gemini failed, falling back:', failure.status, failure.message.slice(0, 200));
        }
      }
      // No Gemini key or Gemini rejected: fall through to Cloudflare below.
    }

    if (useFreeFlux || (accounts.length > 0)) {
      try {
        if (accounts.length > 0) {
          const image = await rotateAccounts(
            accounts,
            deadline,
            (account) => generateFromAccount(account, prompt, width, height, deadline),
            'generate',
          );
          return res.status(200).json({ success: true, image });
        }
        const image = await generateWithPollinations(prompt, width, height);
        return res.status(200).json({ success: true, image });
      } catch (err: unknown) {
        const failure = toUpstreamError(err);
        if (accounts.length > 0 && failure.status !== 504) {
          try {
            const image = await generateWithPollinations(prompt, width, height);
            return res.status(200).json({ success: true, image });
          } catch {
            // fall through to error
          }
        }
        console.error('[api/image] Flux free failed:', failure.status, failure.message.slice(0, 200));
        return res.status(failure.status === 504 ? 504 : 502).json({ error: publicImageError(failure) });
      }
    }

    // Auto mode: try Gemini first (if key available), then Cloudflare, then Pollinations
    if (geminiKey) {
      try {
        const image = await generateWithGemini(prompt, width, height);
        return res.status(200).json({ success: true, image });
      } catch (err: unknown) {
        console.warn('[api/image] Gemini auto failed, falling back:', (err as Error)?.message?.slice(0, 160));
      }
    }

    if (accounts.length > 0) {
      try {
        const image = await rotateAccounts(
          accounts,
          deadline,
          (account) => generateFromAccount(account, prompt, width, height, deadline),
          'generate',
        );
        return res.status(200).json({ success: true, image });
      } catch (err: unknown) {
        console.warn('[api/image] Cloudflare auto failed, falling back to Pollinations:', (err as Error)?.message?.slice(0, 160));
      }
    }

    try {
      const image = await generateWithPollinations(prompt, width, height);
      return res.status(200).json({ success: true, image });
    } catch (err: unknown) {
      const failure = toUpstreamError(err);
      console.error('[api/image] All providers failed:', failure.status, failure.message.slice(0, 200));
      void reportGuardianIncident('image', `all image providers failed: ${failure.message.slice(0, 200)}`);
      return res.status(failure.status === 504 ? 504 : 502).json({ error: publicImageError(failure) });
    }
  } catch (err: unknown) {
    const failure = toUpstreamError(err);
    console.error('[api/image] request failed:', failure.status, failure.message.slice(0, 200));
    return res.status(failure.status === 504 ? 504 : 502).json({ error: publicImageError(failure) });
  }
}
