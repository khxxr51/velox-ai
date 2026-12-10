// /api/tasks — Scheduled AI Tasks ("المهام الذكية المجدولة").
//
// Vercel runs this file as native ESM (package.json "type": "module"), so it must not import
// any local helper: extensionless relative imports crash the function at load with
// FUNCTION_INVOCATION_FAILED. Everything needed lives in this single file.
//
// Endpoints (all management calls require a Supabase-verified Bearer token):
//   GET    /api/tasks               list the caller's tasks (no image payload)
//   GET    /api/tasks?id=<uuid>     one task including its last result image
//   POST   /api/tasks               create a task (max 3 active per user)
//   PATCH  /api/tasks?id=<uuid>     update title/instructions/type/schedule/timezone/webhook/is_active
//   DELETE /api/tasks?id=<uuid>     delete a task
//   POST   /api/tasks?action=run&id=<uuid>   immediate run (5 runs/hour, atomic claim lock)
//   GET|POST /api/tasks?action=cron          daily scheduler entry point (CRON_SECRET only)
//
// Vercel Hobby limits: the only cron schedule available is daily. vercel.json runs
// "0 5 * * *" against ?action=cron, so each task executes at most once per day unless an
// external free scheduler (e.g. cron-job.org) calls the same endpoint with the same secret.
//
// Reliability: every generation step has its own conservative timeout, the run outcome is
// written to Postgres before the invocation ends (finish_task_run), and the 5-minute lease
// (locked_until) is released on success, failure and timeout. A crashed invocation is
// recovered by the lease expiring; the run_id guard makes finish idempotent.

import { createHash, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { GoogleGenAI } from '@google/genai';

type HeaderGetter = (name: string) => string | null;

type VercelRequest = {
  method?: string;
  url?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  headers?: Record<string, unknown>;
};

type VercelResponse = {
  status: (code: number) => VercelResponse;
  json: (body: unknown) => void;
  setHeader?: (name: string, value: string) => void;
};

const FALLBACK_SUPABASE_URL = 'https://bzuffzoguoknpkfygbuf.supabase.co';
const TOKEN_VERIFY_TIMEOUT_MS = 4_000;
const REST_TIMEOUT_MS = 10_000;
const RPC_TIMEOUT_MS = 8_000;

// ---------- limits ----------

const MAX_ACTIVE_TASKS = 3;
const MAX_TITLE_CHARS = 120;
const MAX_INSTRUCTION_CHARS = 1500;
const MAX_RESULT_CHARS = 6000;
const MAX_IMAGE_DATA_CHARS = 2_500_000;
const MAX_WEBHOOK_CHARS = 2048;
const LOCK_SECONDS = 300;
const LIST_LIMIT = 50;

// Conservative per-step timeouts. Vercel Hobby kills functions strictly at maxDuration, so
// the whole invocation stays well below it and every result is saved before returning.
const TEXT_STEP_TIMEOUT_MS = 7_000;
const IMAGE_STEP_TIMEOUT_MS = 20_000;
const TASK_TOTAL_BUDGET_MS = 45_000;
const CRON_TOTAL_BUDGET_MS = 50_000;
const CRON_MAX_TASKS = 10;
const WEBHOOK_TIMEOUT_MS = 5_000;

const RUN_RATE_LIMIT = 5;
const RUN_RATE_WINDOW_SECONDS = 3_600;

const TASK_TYPES = ['text', 'text_image'] as const;
const SCHEDULES = ['daily', 'weekly', 'once'] as const;

type TaskType = (typeof TASK_TYPES)[number];
type Schedule = (typeof SCHEDULES)[number];

const INTERNAL_FIELDS = [
  'user_id',
  'is_running',
  'run_id',
  'locked_until',
  'next_run_at',
  'last_run_at',
  'last_status',
  'last_result',
  'last_result_image',
  'last_error',
  'last_webhook_status',
  'created_at',
  'updated_at',
];

const UPDATE_FIELDS = ['title', 'instructions', 'task_type', 'schedule', 'timezone', 'webhook_url', 'is_active'];

const LIST_FIELDS = [
  'id',
  'title',
  'instructions',
  'task_type',
  'schedule',
  'timezone',
  'webhook_url',
  'is_active',
  'is_running',
  'locked_until',
  'next_run_at',
  'last_run_at',
  'last_status',
  'last_result',
  'last_error',
  'last_webhook_status',
  'created_at',
].join(',');

// ---------- env / auth ----------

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
  const raw = readEnv('SUPABASE_URL', 'VITE_SUPABASE_URL') || FALLBACK_SUPABASE_URL;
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
  return FALLBACK_SUPABASE_URL;
}

function bearerToken(get: HeaderGetter): string | null {
  return (get('authorization') || '').match(/^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i)?.[1] ?? null;
}

// Local expiry gate: expired JWTs never reach Supabase. Tokens without numeric exp are invalid.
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

// No token cache: every request re-confirms the token with Supabase, so sign-out or revocation
// rejects the very next task request instead of up to 15s later.
async function verifyAccessToken(token: string, timeoutMs = TOKEN_VERIFY_TIMEOUT_MS): Promise<string | null> {
  const expMs = jwtExpiryMs(token);
  if (expMs === null || expMs <= Date.now()) return null;
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return null;
  try {
    const response = await fetch(`${supabaseApiUrl()}/auth/v1/user`, {
      method: 'GET',
      headers: { apikey: anonKey, Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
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

// ---------- shared rate limit (service_role only, fail-closed) ----------

const RATE_RPC_TIMEOUT_MS = 1_500;
const RATE_KEY_MAX = 120;

function rateKey(scope: string, subject: string): string {
  const raw = `${scope}:${subject}`;
  if (raw.length <= RATE_KEY_MAX) return raw;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  return `${scope}:sha256_${digest}`;
}

type RateLimitState = 'allowed' | 'limited' | 'unavailable';

async function globalRateLimit(scope: string, subject: string, limit: number, windowSeconds: number): Promise<RateLimitState> {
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

// ---------- tiny helpers ----------

type JsonResult = { ok: boolean; status: number; data: any };

async function readJson(response: Response): Promise<any> {
  const text = await response.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseBody(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const proto = Object.getPrototypeOf(raw);
    if (proto === Object.prototype || proto === null) return raw as Record<string, unknown>;
  }
  return {};
}

function readQuery(req: VercelRequest): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = req.query;
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string') out[key] = value;
      else if (Array.isArray(value) && typeof value[0] === 'string') out[key] = value[0];
    }
  }
  if (req.url) {
    try {
      const parsed = new URL(req.url, 'http://localhost');
      parsed.searchParams.forEach((value, key) => {
        if (!(key in out)) out[key] = value;
      });
    } catch {
      // ignore an unparsable url; req.query already provided what Vercel parsed
    }
  }
  return out;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function cleanText(value: unknown, maxChars: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(CONTROL_CHARS, '').trim();
  if (!cleaned || cleaned.length > maxChars) return null;
  return cleaned;
}

function cleanTitle(value: unknown): string | null {
  const text = cleanText(value, MAX_TITLE_CHARS + 50);
  if (text === null) return null;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length >= 1 && collapsed.length <= MAX_TITLE_CHARS ? collapsed : null;
}

const TIMEZONE_PATTERN = /^[A-Za-z0-9_+\-/]{1,64}$/;

function cleanTimezone(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return 'UTC';
  if (typeof value !== 'string') return null;
  const tz = value.trim();
  return TIMEZONE_PATTERN.test(tz) ? tz : null;
}

function isTaskType(value: unknown): value is TaskType {
  return value === 'text' || value === 'text_image';
}

function isSchedule(value: unknown): value is Schedule {
  return typeof value === 'string' && (SCHEDULES as readonly string[]).includes(value);
}

// ---------- Supabase REST / RPC ----------

async function restRequest(opts: {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  token: string;
  apikey: string;
  body?: unknown;
  prefer?: string;
  timeoutMs?: number;
}): Promise<JsonResult> {
  try {
    const response = await fetch(`${supabaseApiUrl()}${opts.path}`, {
      method: opts.method,
      headers: {
        apikey: opts.apikey,
        Authorization: `Bearer ${opts.token}`,
        Accept: 'application/json',
        ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.prefer ? { Prefer: opts.prefer } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? REST_TIMEOUT_MS),
    });
    return { ok: response.ok, status: response.status, data: await readJson(response) };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

type RpcResult = { ok: boolean; data: any };

async function callRpc(name: string, args: Record<string, unknown>, serviceKey: string): Promise<RpcResult> {
  if (!serviceKey) return { ok: false, data: null };
  try {
    const response = await fetch(`${supabaseApiUrl()}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, data: null };
    return { ok: true, data: await readJson(response) };
  } catch {
    return { ok: false, data: null };
  }
}

// ---------- webhook SSRF hardening ----------

class WebhookRejected extends Error {}

function canonicalIpv4(host: string): string | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^(0|[1-9]\d{0,2})$/.test(part) ? Number(part) : NaN));
  if (octets.some((octet) => !Number.isInteger(octet) || octet > 255)) return null;
  return octets.join('.');
}

// Rejects loopback, private, link-local, CGNAT, documentation/benchmark and multicast/reserved
// IPv4 space. Anything not clearly public is refused.
function isForbiddenIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

// Only global unicast 2000::/3 is acceptable. Loopback, IPv4-mapped, unique-local,
// link-local, multicast, NAT64, Teredo and documentation ranges are all refused.
function isForbiddenIpv6(ip: string): boolean {
  const value = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (value === '::' || value === '::1') return true;
  if (value.startsWith('::ffff:')) return true;
  if (/^f[cd]/.test(value)) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (/^ff/.test(value)) return true;
  if (value.startsWith('64:ff9b:')) return true;
  if (/^2001:0?db8:/.test(value)) return true;
  if (value.startsWith('2001:0:')) return true;
  return !/^[23]/.test(value);
}

function isForbiddenAddress(address: string): boolean {
  return address.includes(':') ? isForbiddenIpv6(address) : isForbiddenIpv4(address);
}

// https only, no credentials, no custom port, no obviously-local names, max length enforced.
function parseWebhookUrl(raw: string): URL {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_WEBHOOK_CHARS) {
    throw new WebhookRejected('رابط Webhook غير صالح أو أطول من الحد المسموح.');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new WebhookRejected('رابط Webhook غير صالح.');
  }
  if (url.protocol !== 'https:') {
    throw new WebhookRejected('يجب أن يبدأ رابط Webhook بـ https:// فقط (روابط http مرفوضة).');
  }
  if (url.username || url.password) {
    throw new WebhookRejected('رابط Webhook لا يمكن أن يحتوي على اسم مستخدم أو كلمة مرور.');
  }
  if (url.port && url.port !== '443') {
    throw new WebhookRejected('رابط Webhook يجب أن يستخدم المنفذ 443 فقط.');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) throw new WebhookRejected('رابط Webhook لا يحتوي على نطاق صالح.');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.home.arpa')
  ) {
    throw new WebhookRejected('رابط Webhook يشير إلى عنوان محلي محظور.');
  }
  return url;
}

// Resolves every A and AAAA record and refuses the whole host when ANY record is not public,
// which blocks DNS rebinding to private infrastructure.
async function resolvePublicAddresses(hostname: string): Promise<string[]> {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host.includes(':') || /^[\d.]+$/.test(host)) {
    const canonical = host.includes(':') ? host : canonicalIpv4(host);
    if (!canonical || isForbiddenAddress(canonical)) {
      throw new WebhookRejected('رابط Webhook يشير إلى عنوان IP محفوظ أو خاص.');
    }
    return [canonical];
  }
  let records: Array<{ address: string }>;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new WebhookRejected('تعذّر التحقق من نطاق Webhook (DNS). أعد المحاولة أو استخدم نطاقاً آخر.');
  }
  if (!records.length) {
    throw new WebhookRejected('نطاق Webhook لا يُرجع أي عنوان.');
  }
  for (const record of records) {
    if (isForbiddenAddress(record.address)) {
      throw new WebhookRejected('رابط Webhook يشير إلى عنوان غير عام (محاولة SSRF/DNS Rebinding محظورة).');
    }
  }
  return records.map((record) => record.address);
}

async function assertSafeWebhook(raw: string): Promise<URL> {
  const url = parseWebhookUrl(raw);
  await resolvePublicAddresses(url.hostname);
  return url;
}

type WebhookStatus = 'skipped' | 'sent' | 'blocked' | 'failed' | `http_${number}`;

async function sendWebhook(task: ClaimedTask, status: string, result: string | null, hasImage: boolean): Promise<WebhookStatus> {
  if (!task.webhook_url) return 'skipped';
  let url: URL;
  try {
    url = parseWebhookUrl(task.webhook_url);
  } catch {
    return 'blocked';
  }
  // Re-validate the host immediately before the request; redirects are refused outright.
  try {
    await resolvePublicAddresses(url.hostname);
  } catch {
    return 'blocked';
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'VeloxAI-ScheduledTasks/1.0',
      },
      body: JSON.stringify({
        event: 'task.completed',
        task_id: task.id,
        title: task.title,
        status,
        result: (result || '').slice(0, 4000),
        image_included: hasImage,
        delivered_at: new Date().toISOString(),
      }),
    });
    await drainResponse(response);
    return response.ok ? 'sent' : `http_${response.status}`;
  } catch {
    return 'failed';
  }
}

async function drainResponse(response: Response): Promise<void> {
  try {
    const reader = response.body?.getReader();
    if (!reader) return;
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength ?? 0;
      if (total > 16_384) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch {
    // The body of a webhook receiver is irrelevant; failures here never matter.
  }
}

// ---------- Gemini text generation ----------

class StepTimeoutError extends Error {
  constructor(step: string) {
    super(`${step} timed out`);
    this.name = 'StepTimeoutError';
  }
}

class TaskFailure extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number, step: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StepTimeoutError(step)), Math.max(1, ms));
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type GenAIClass = typeof import('@google/genai').GoogleGenAI;
let genaiClassPromise: Promise<GenAIClass> | null = null;

function loadGenAIClass(): Promise<GenAIClass> {
  if (!genaiClassPromise) {
    genaiClassPromise = import('@google/genai')
      .then((mod) => mod.GoogleGenAI)
      .catch((error) => {
        genaiClassPromise = null;
        throw new TaskFailure(`تعذّر تحميل مزوّد Gemini: ${error instanceof Error ? error.message : String(error)}`);
      });
  }
  return genaiClassPromise;
}

const MODELS = ['gemini-3.5-flash-lite', 'gemini-2.5-flash'];
const ARABIC_RANGE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

function extractText(result: unknown): string {
  const candidate = (result as { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> } | null)
    ?.candidates?.[0];
  const joined = (candidate?.content?.parts || [])
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('')
    .trim();
  if (joined) return joined;
  const fallback = (result as { text?: unknown } | null)?.text;
  return typeof fallback === 'string' ? fallback.trim() : '';
}

function taskSystemInstruction(): string {
  return [
    'أنت Velox AI. نفّذ مهمة المستخدم المجدولة بدقة وأجب بالعربية الفصحى المبسطة.',
    'اكتب النتيجة النهائية الجاهزة فقط (تقرير أو ملخص أو محتوى)، بدون مقدمات وبدون ذكر أنك نموذج أو أنك نفّذت طلباً.',
    'لا تستخدم أدوات أو بحثاً خارجياً. إن كانت المعلومات لحظية فاذكر ذلك بجملة واحدة.',
    'حافظ على التنسيق البسيط، ولا تتجاوز 3500 حرف.',
  ].join(' ');
}

async function generateTaskText(task: ClaimedTask, deadline: number): Promise<string> {
  const apiKey = readEnv('GEMINI_API_KEY');
  if (!apiKey) throw new TaskFailure('خدمة المحادثة غير مهيأة على الخادم حالياً.');
  const GoogleGenAI = await loadGenAIClass();
  const ai = new GoogleGenAI({ apiKey });
  const contents = `عنوان المهمة: ${task.title}\n\nالتعليمات:\n${task.instructions}\n\nنفّذ التعليمات الآن وأعطني النتيجة النهائية.`;
  let lastError: unknown = null;

  for (const model of MODELS) {
    const remaining = deadline - Date.now();
    if (remaining < 1_000) break;
    const attemptMs = Math.min(TEXT_STEP_TIMEOUT_MS, remaining - 500);
    if (attemptMs < 1_000) throw new StepTimeoutError('text');
    try {
      const result = await withTimeout(
        ai.models.generateContent({
          model,
          contents,
          config: { systemInstruction: taskSystemInstruction() },
        }),
        attemptMs,
        'text',
      );
      const text = extractText(result);
      if (text) return text;
      lastError = new TaskFailure('لم يُرجع النموذج نصاً.');
    } catch (error) {
      lastError = error;
      if (error instanceof StepTimeoutError && deadline - Date.now() < TEXT_STEP_TIMEOUT_MS) {
        break;
      }
    }
  }

  if (lastError instanceof StepTimeoutError) throw lastError;
  throw lastError instanceof Error ? lastError : new TaskFailure('تعذّر توليد نتيجة المهمة.');
}

// ---------- prompt translation + Cloudflare image ----------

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

async function translateToEnglish(prompt: string, deadline: number): Promise<string> {
  const apiKey = readEnv('GEMINI_API_KEY');
  if (!apiKey) return '';
  const source = prompt.slice(0, 1200);
  for (const model of MODELS) {
    const remaining = deadline - Date.now();
    if (remaining < 1_500) return '';
    try {
      const response = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  {
                    text: `Turn this scheduled-task result into ONE vivid English image-generation prompt. Output only the prompt:\n${source}`,
                  },
                ],
              },
            ],
            systemInstruction: {
              parts: [{ text: 'You write English image prompts only. Never Arabic, quotes or explanations.' }],
            },
            generationConfig: { temperature: 0.3, maxOutputTokens: 200 },
          }),
          signal: AbortSignal.timeout(Math.min(TEXT_STEP_TIMEOUT_MS, remaining - 500)),
        },
      );
      if (!response.ok) continue;
      const data = (await response.json().catch(() => null)) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>;
      } | null;
      const raw = (data?.candidates?.[0]?.content?.parts ?? [])
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join(' ')
        .replace(/```[a-z]*|```/gi, ' ')
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
        .trim();
      const translated = stripArabic(raw).slice(0, 900);
      if (translated) return translated;
    } catch {
      // fall through to the next model or the neutral prompt
    }
  }
  return '';
}

const CF_API_BASE = 'https://api.cloudflare.com/client/v4/accounts';
const CF_GEN_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const CF_GEN_STEPS = 4;

type CloudflareAccount = { accountId: string; token: string };

function readEnvList(primary: string | undefined, secondary: string | undefined): string[] {
  return (primary || secondary || '')
    .split(',')
    .map((value) => value.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

function cloudflareAccounts(): CloudflareAccount[] {
  const rawAccounts = readEnvList(process.env.CLOUDFLARE_ACCOUNT_ID, process.env.CF_ACCOUNT_ID);
  const rawTokens = readEnvList(process.env.CLOUDFLARE_API_TOKEN, process.env.CF_API_TOKEN);
  const count = Math.max(rawAccounts.length, rawTokens.length);
  const accounts: CloudflareAccount[] = [];
  for (let index = 0; index < count; index++) {
    const accountId = rawAccounts[index] ?? (rawAccounts.length === 1 ? rawAccounts[0] : '');
    const token = rawTokens[index] ?? (rawTokens.length === 1 ? rawTokens[0] : '');
    if (accountId && token) accounts.push({ accountId, token });
  }
  return accounts;
}

function toDataUrl(image: string): string {
  const trimmed = image.trim();
  if (!trimmed) return '';
  return /^data:image\//i.test(trimmed) ? trimmed : `data:image/jpeg;base64,${trimmed}`;
}

async function readCloudflareImage(response: Response): Promise<string> {
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.startsWith('image/') || contentType.includes('octet-stream')) {
    const bytes = Buffer.from(await response.arrayBuffer()).toString('base64');
    if (!response.ok) throw new TaskFailure(`فشل توليد الصورة (HTTP ${response.status}).`);
    if (!bytes) throw new TaskFailure('وصلت صورة فارغة من Cloudflare.');
    const mime = contentType.startsWith('image/') ? contentType.split(';')[0].trim() : 'image/jpeg';
    return `data:${mime};base64,${bytes}`;
  }
  const text = await response.text().catch(() => '');
  let payload: any = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok || payload?.success === false) {
    throw new TaskFailure(`فشل توليد الصورة (HTTP ${response.status}).`);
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
  throw new TaskFailure('لم يُرجع Cloudflare صورة.');
}

async function generateImageFromAccount(
  account: CloudflareAccount,
  prompt: string,
  deadline: number,
): Promise<string> {
  const bodies: Array<Record<string, unknown>> = [
    { prompt, width: 1024, height: 1024, steps: CF_GEN_STEPS },
    { prompt, steps: CF_GEN_STEPS },
  ];
  let lastError: Error | null = null;
  for (let index = 0; index < bodies.length; index++) {
    const remaining = deadline - Date.now();
    if (remaining < 1_500) throw new StepTimeoutError('image');
    try {
      const response = await fetch(
        `${CF_API_BASE}/${encodeURIComponent(account.accountId)}/ai/run/${CF_GEN_MODEL}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(bodies[index]),
          signal: AbortSignal.timeout(Math.min(IMAGE_STEP_TIMEOUT_MS, remaining)),
        },
      );
      return await readCloudflareImage(response);
    } catch (error) {
      lastError = error instanceof Error ? error : new TaskFailure('فشل توليد الصورة.');
      if (index === 0 && /width|height|dimension|schema/i.test(lastError.message)) continue;
      throw lastError;
    }
  }
  throw lastError ?? new TaskFailure('فشل توليد الصورة.');
}

async function generateTaskImage(prompt: string, deadline: number): Promise<string | null> {
  const accounts = cloudflareAccounts();
  if (accounts.length === 0) throw new TaskFailure('توليد الصور غير مهيأ على الخادم حالياً.');
  let lastError: Error | null = null;
  for (const account of accounts) {
    if (deadline - Date.now() < 1_500) throw new StepTimeoutError('image');
    try {
      const image = await generateImageFromAccount(account, prompt, deadline);
      return image.length <= MAX_IMAGE_DATA_CHARS ? image : null;
    } catch (error) {
      lastError = error instanceof Error ? error : new TaskFailure('فشل توليد الصورة.');
      if (error instanceof StepTimeoutError) throw error;
    }
  }
  throw lastError ?? new TaskFailure('فشل توليد الصورة.');
}

// ---------- task run pipeline ----------

type ClaimedTask = {
  id: string;
  user_id: string;
  title: string;
  instructions: string;
  task_type: TaskType;
  schedule: Schedule;
  timezone: string;
  webhook_url: string | null;
  run_id: string;
};

type RunOutcome = 'completed' | 'failed' | 'timeout';

function nextRunAt(schedule: Schedule): string | null {
  const now = Date.now();
  if (schedule === 'daily') return new Date(now + 24 * 60 * 60 * 1000).toISOString();
  if (schedule === 'weekly') return new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();
  return null;
}

function normalizeClaim(raw: any): ClaimedTask | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!isUuid(raw.id) || !isUuid(raw.run_id) || !isUuid(raw.user_id)) return null;
  return {
    id: raw.id,
    user_id: raw.user_id,
    title: typeof raw.title === 'string' ? raw.title : 'مهمة',
    instructions: typeof raw.instructions === 'string' ? raw.instructions : '',
    task_type: raw.task_type === 'text_image' ? 'text_image' : 'text',
    schedule: isSchedule(raw.schedule) ? raw.schedule : 'daily',
    timezone: typeof raw.timezone === 'string' ? raw.timezone : 'UTC',
    webhook_url: typeof raw.webhook_url === 'string' && raw.webhook_url ? raw.webhook_url : null,
    run_id: raw.run_id,
  };
}

async function executeClaimedTask(task: ClaimedTask, budgetMs: number): Promise<{ status: RunOutcome; error: string | null }> {
  const deadline = Date.now() + budgetMs;
  let status: RunOutcome = 'failed';
  let result: string | null = null;
  let image: string | null = null;
  let error: string | null = null;
  let webhookStatus: WebhookStatus = 'skipped';

  try {
    const text = await generateTaskText(task, deadline);
    result = text.slice(0, MAX_RESULT_CHARS);
    if (task.task_type === 'text_image') {
      const source = result;
      const imagePrompt = hasArabic(source) ? await translateToEnglish(source, deadline) : source.slice(0, 900);
      const finalPrompt = (imagePrompt || stripArabic(source) || 'high quality illustration, 8k, sharp focus').slice(0, 900);
      image = await generateTaskImage(finalPrompt, deadline);
    }
    status = 'completed';
  } catch (failure) {
    status = failure instanceof StepTimeoutError ? 'timeout' : 'failed';
    const raw = failure instanceof Error ? failure.message : String(failure);
    error =
      status === 'timeout'
        ? 'انتهت المهلة قبل اكتمال التنفيذ. حُرِّر القفل تلقائياً وستعمل المهمة في التشغيل القادم.'
        : raw.slice(0, 300);
  }

  if (status === 'completed') {
    webhookStatus = await sendWebhook(task, status, result, Boolean(image));
  }

  // Persist the outcome before the invocation ends. finish_task_run only applies while this
  // run_id still owns the task, so a duplicate or late invocation cannot overwrite results.
  const serviceKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  const finished = await callRpc(
    'finish_task_run',
    {
      p_task_id: task.id,
      p_run_id: task.run_id,
      p_status: status,
      p_result: result,
      p_result_image: image,
      p_error: error,
      p_next_run_at: task.schedule === 'once' ? null : nextRunAt(task.schedule),
      p_deactivate: task.schedule === 'once',
      p_webhook_status: webhookStatus,
    },
    serviceKey,
  );
  if (!finished.ok || finished.data !== true) {
    console.error('[api/tasks] finish_task_run did not apply; the lease will expire and retry safely.');
  }

  return { status, error };
}

// ---------- request validation ----------

type ValidatedTaskInput = {
  title: string;
  instructions: string;
  task_type: TaskType;
  schedule: Schedule;
  timezone: string;
  webhook_url: string | null;
};

async function validateTaskFields(
  body: Record<string, unknown>,
  opts: { partial: boolean },
): Promise<{ ok: true; value: Partial<ValidatedTaskInput>; error?: undefined } | { ok: false; error: string }> {
  const forbidden = INTERNAL_FIELDS.filter((field) => field in body);
  if (forbidden.length > 0) {
    return { ok: false, error: 'لا يمكن للواجهة تمرير أو تعديل حقول التنفيذ الداخلية للمهمة.' };
  }

  const value: Partial<ValidatedTaskInput> = {};

  if (!opts.partial || 'title' in body) {
    const title = cleanTitle(body.title);
    if (title === null) return { ok: false, error: `العنوان مطلوب (1 إلى ${MAX_TITLE_CHARS} حرف).` };
    value.title = title;
  }

  if (!opts.partial || 'instructions' in body) {
    const instructions = cleanText(body.instructions, MAX_INSTRUCTION_CHARS);
    if (instructions === null) {
      return { ok: false, error: `التعليمات مطلوبة (1 إلى ${MAX_INSTRUCTION_CHARS} حرف).` };
    }
    value.instructions = instructions;
  }

  if (!opts.partial || 'task_type' in body) {
    const requested = body.task_type === undefined ? 'text' : body.task_type;
    if (!isTaskType(requested)) return { ok: false, error: 'نوع المهمة يجب أن يكون text أو text_image.' };
    value.task_type = requested;
  }

  if (!opts.partial || 'schedule' in body) {
    const requested = body.schedule === undefined ? 'daily' : body.schedule;
    if (!isSchedule(requested)) return { ok: false, error: 'التكرار يجب أن يكون daily أو weekly أو once.' };
    value.schedule = requested;
  }

  if (!opts.partial || 'timezone' in body) {
    const timezone = cleanTimezone(body.timezone);
    if (timezone === null) return { ok: false, error: 'المنطقة الزمنية غير صالحة.' };
    value.timezone = timezone;
  }

  if (!opts.partial || 'webhook_url' in body) {
    const rawWebhook = body.webhook_url;
    if (rawWebhook === undefined || rawWebhook === null || rawWebhook === '') {
      value.webhook_url = null;
    } else if (typeof rawWebhook !== 'string') {
      return { ok: false, error: 'رابط Webhook غير صالح.' };
    } else {
      try {
        await assertSafeWebhook(rawWebhook.trim());
        value.webhook_url = rawWebhook.trim();
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'رابط Webhook غير صالح.' };
      }
    }
  }

  return { ok: true, value };
}

// ---------- handlers ----------

function sessionError(res: VercelResponse) {
  return res.status(401).json({ error: 'يجب تسجيل الدخول للمتابعة. أرسل Access Token صالحاً.' });
}

function upstreamError(res: VercelResponse) {
  return res.status(503).json({ error: 'تعذّر الوصول إلى خدمة المهام حالياً. أعد المحاولة بعد لحظات.' });
}

function mapRestFailure(res: VercelResponse, result: JsonResult) {
  if (result.status === 401 || result.status === 403) return sessionError(res);
  if (result.status === 0 || result.status >= 500) return upstreamError(res);
  return res.status(result.status || 502).json({ error: 'تعذّر إكمال طلب المهام الآن.' });
}

async function handleList(req: VercelRequest, res: VercelResponse, userId: string, id: string | null) {
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return upstreamError(res);
  const token = bearerToken(headerGetter(req.headers)) as string;

  if (id) {
    if (!isUuid(id)) return res.status(400).json({ error: 'معرّف المهمة غير صالح.' });
    const result = await restRequest({
      method: 'GET',
      path: `/rest/v1/user_tasks?user_id=eq.${encodeURIComponent(userId)}&id=eq.${encodeURIComponent(id)}&select=*&limit=1`,
      token,
      apikey: anonKey,
    });
    if (!result.ok) return mapRestFailure(res, result);
    const row = Array.isArray(result.data) ? result.data[0] : null;
    if (!row) return res.status(404).json({ error: 'المهمة غير موجودة.' });
    return res.status(200).json({ task: row });
  }

  const result = await restRequest({
    method: 'GET',
    path: `/rest/v1/user_tasks?user_id=eq.${encodeURIComponent(userId)}&select=${LIST_FIELDS}&order=created_at.desc&limit=${LIST_LIMIT}`,
    token,
    apikey: anonKey,
  });
  if (!result.ok) return mapRestFailure(res, result);
  return res.status(200).json({ tasks: Array.isArray(result.data) ? result.data : [] });
}

async function handleCreate(req: VercelRequest, res: VercelResponse, userId: string) {
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return upstreamError(res);
  const token = bearerToken(headerGetter(req.headers)) as string;
  const body = parseBody(req.body);
  const validated = await validateTaskFields(body, { partial: false });
  if (!validated.ok) return res.status(400).json({ error: validated.error });

  // Friendly early check; the database trigger is the authoritative race-free cap.
  const countResult = await restRequest({
    method: 'GET',
    path: `/rest/v1/user_tasks?user_id=eq.${encodeURIComponent(userId)}&is_active=eq.true&select=id`,
    token,
    apikey: anonKey,
  });
  if (countResult.ok && Array.isArray(countResult.data) && countResult.data.length >= MAX_ACTIVE_TASKS) {
    return res.status(400).json({
      error: `الحد الأقصى ${MAX_ACTIVE_TASKS} مهام نشطة لكل مستخدم. أوقف مهمة أو احذفها أولاً.`,
    });
  }

  // user_id always comes from the verified token; execution fields are never accepted.
  const insertResult = await restRequest({
    method: 'POST',
    path: '/rest/v1/user_tasks',
    token,
    apikey: anonKey,
    prefer: 'return=representation',
    body: {
      user_id: userId,
      title: validated.value.title,
      instructions: validated.value.instructions,
      task_type: validated.value.task_type,
      schedule: validated.value.schedule,
      timezone: validated.value.timezone,
      webhook_url: validated.value.webhook_url,
      is_active: true,
    },
  });

  if (!insertResult.ok) {
    if (insertResult.status === 400 || insertResult.status === 409) {
      const code = typeof insertResult.data?.code === 'string' ? insertResult.data.code : '';
      const message = typeof insertResult.data?.message === 'string' ? insertResult.data.message : '';
      if (code === 'P0001' || /task_limit_reached/.test(message)) {
        return res.status(400).json({
          error: `الحد الأقصى ${MAX_ACTIVE_TASKS} مهام نشطة لكل مستخدم. أوقف مهمة أو احذفها أولاً.`,
        });
      }
      return res.status(400).json({ error: 'بيانات المهمة غير صالحة. تحقق من الحقول ثم أعد المحاولة.' });
    }
    return mapRestFailure(res, insertResult);
  }

  const row = Array.isArray(insertResult.data) ? insertResult.data[0] : null;
  if (!row) return upstreamError(res);
  return res.status(201).json({ task: row });
}

async function handleUpdate(req: VercelRequest, res: VercelResponse, userId: string, id: string | null) {
  if (!isUuid(id)) return res.status(400).json({ error: 'معرّف المهمة غير صالح.' });
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return upstreamError(res);
  const token = bearerToken(headerGetter(req.headers)) as string;
  const body = parseBody(req.body);
  const validated = await validateTaskFields(body, { partial: true });
  if (!validated.ok) return res.status(400).json({ error: validated.error });

  const patch: Record<string, unknown> = {};
  for (const field of UPDATE_FIELDS) {
    if (field in validated.value) patch[field] = (validated.value as Record<string, unknown>)[field];
  }
  if ('is_active' in body) {
    if (typeof body.is_active !== 'boolean') return res.status(400).json({ error: 'قيمة التفعيل غير صالحة.' });
    patch.is_active = body.is_active;
  }
  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: 'لا توجد حقول قابلة للتعديل في الطلب.' });
  }

  const result = await restRequest({
    method: 'PATCH',
    path: `/rest/v1/user_tasks?user_id=eq.${encodeURIComponent(userId)}&id=eq.${encodeURIComponent(id)}`,
    token,
    apikey: anonKey,
    prefer: 'return=representation',
    body: patch,
  });
  if (!result.ok) {
    if (result.status === 400 || result.status === 409) {
      return res.status(400).json({ error: 'تعذّر حفظ التعديل. تحقق من الحقول أو حد المهام النشطة.' });
    }
    return mapRestFailure(res, result);
  }
  const row = Array.isArray(result.data) ? result.data[0] : null;
  if (!row) return res.status(404).json({ error: 'المهمة غير موجودة.' });
  return res.status(200).json({ task: row });
}

async function handleDelete(req: VercelRequest, res: VercelResponse, userId: string, id: string | null) {
  if (!isUuid(id)) return res.status(400).json({ error: 'معرّف المهمة غير صالح.' });
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return upstreamError(res);
  const token = bearerToken(headerGetter(req.headers)) as string;

  const result = await restRequest({
    method: 'DELETE',
    path: `/rest/v1/user_tasks?user_id=eq.${encodeURIComponent(userId)}&id=eq.${encodeURIComponent(id)}`,
    token,
    apikey: anonKey,
    prefer: 'return=representation',
  });
  if (!result.ok) return mapRestFailure(res, result);
  const rows = Array.isArray(result.data) ? result.data : [];
  if (rows.length === 0) return res.status(404).json({ error: 'المهمة غير موجودة.' });
  return res.status(200).json({ ok: true });
}

async function handleRun(req: VercelRequest, res: VercelResponse, userId: string, id: string | null) {
  if (!isUuid(id)) return res.status(400).json({ error: 'معرّف المهمة غير صالح.' });
  const serviceKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!serviceKey) return upstreamError(res);
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return upstreamError(res);
  const token = bearerToken(headerGetter(req.headers)) as string;

  const rateState = await globalRateLimit('taskrun', userId, RUN_RATE_LIMIT, RUN_RATE_WINDOW_SECONDS);
  if (rateState === 'unavailable') {
    return res.status(503).json({ error: 'خدمة تحديد الطلبات غير متاحة الآن. أعد المحاولة بعد لحظات.' });
  }
  if (rateState === 'limited') {
    return res.status(429).json({ error: 'تجاوزت حد التشغيل الفوري (5 تشغيلات في الساعة). أعد المحاولة لاحقاً.' });
  }

  const claim = await callRpc('claim_task_run', { p_task_id: id, p_user_id: userId, p_lock_seconds: LOCK_SECONDS }, serviceKey);
  if (!claim.ok) return upstreamError(res);

  const task = normalizeClaim(claim.data);
  if (!task) {
    // Distinguish "not yours / missing" from "already running" and "inactive" without leaking
    // anything from another account: the service query is already scoped to the verified user.
    const probe = await restRequest({
      method: 'GET',
      path: `/rest/v1/user_tasks?user_id=eq.${encodeURIComponent(userId)}&id=eq.${encodeURIComponent(id)}&select=id,is_active,is_running,locked_until&limit=1`,
      token,
      apikey: anonKey,
    });
    const row = probe.ok && Array.isArray(probe.data) ? probe.data[0] : null;
    if (!row) return res.status(404).json({ error: 'المهمة غير موجودة.' });
    if (!row.is_active) return res.status(409).json({ error: 'المهمة موقوفة. فعّلها أولاً ثم أعد المحاولة.' });
    return res.status(409).json({ error: 'المهمة قيد التنفيذ حالياً. انتظر حتى ينتهي التشغيل الحالي.' });
  }

  const outcome = await executeClaimedTask(task, TASK_TOTAL_BUDGET_MS);
  return res.status(200).json({
    ok: outcome.status === 'completed',
    taskId: task.id,
    status: outcome.status,
    error: outcome.error,
  });
}

function cronSecretValid(get: HeaderGetter): boolean {
  const expected = readEnv('CRON_SECRET');
  if (!expected) return false;
  const provided = bearerToken(get);
  if (!provided) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

async function handleCron(req: VercelRequest, res: VercelResponse) {
  if (req.method && req.method.toUpperCase() !== 'GET' && req.method.toUpperCase() !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!readEnv('CRON_SECRET')) {
    return res.status(503).json({ error: 'المجدول غير مهيأ: أضف CRON_SECRET في متغيرات Vercel ثم أعد النشر.' });
  }
  if (!cronSecretValid(headerGetter(req.headers))) {
    return res.status(401).json({ error: 'غير مصرّح.' });
  }
  const serviceKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!serviceKey) return upstreamError(res);

  const deadline = Date.now() + CRON_TOTAL_BUDGET_MS;
  const results: Array<{ taskId: string; status: RunOutcome }> = [];
  let processed = 0;

  while (processed < CRON_MAX_TASKS && deadline - Date.now() > 8_000) {
    const claim = await callRpc('claim_due_task', { p_lock_seconds: LOCK_SECONDS }, serviceKey);
    if (!claim.ok) {
      if (processed === 0) return upstreamError(res);
      break;
    }
    const task = normalizeClaim(claim.data);
    if (!task) break;
    const budget = Math.min(TASK_TOTAL_BUDGET_MS, deadline - Date.now() - 1_000);
    const outcome = await executeClaimedTask(task, budget);
    results.push({ taskId: task.id, status: outcome.status });
    processed++;
  }

  return res.status(200).json({ ok: true, processed, results });
}

// ---------- entry point ----------

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res.setHeader?.('Cache-Control', 'no-store');

  try {
    const method = (req.method || 'GET').toUpperCase();
    const query = readQuery(req);
    const action = typeof query.action === 'string' ? query.action.slice(0, 16) : '';
    const id = typeof query.id === 'string' ? query.id : null;

    if (action === 'cron') return await handleCron(req, res);

    const userId = await authenticate(headerGetter(req.headers));
    if (!userId) return sessionError(res);

    if (method === 'GET') return await handleList(req, res, userId, id);
    if (method === 'POST') {
      if (action === 'run') return await handleRun(req, res, userId, id);
      return await handleCreate(req, res, userId);
    }
    if (method === 'PATCH') return await handleUpdate(req, res, userId, id);
    if (method === 'DELETE') return await handleDelete(req, res, userId, id);

    res.setHeader?.('Allow', 'GET, POST, PATCH, DELETE');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  } catch (error) {
    console.error('[api/tasks] unexpected error:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ error: 'خطأ داخلي في خدمة المهام.' });
  }
}
