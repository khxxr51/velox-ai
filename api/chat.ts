import { lookup } from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import type { GoogleGenAI } from '@google/genai';
import { getAvailableKeys, getNextKey, markKeyCooldown } from './_lib/keyPool.js';

// No relative imports on purpose: Vercel runs this file as native ESM (package.json type=module),
// and extensionless helper imports crash the function at load (FUNCTION_INVOCATION_FAILED).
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

function splitKeys(raw: string): string[] {
  return raw
    .split(/[,\n\r]+/)
    .map((k) => k.trim().replace(/^["'`]+|["'`]+$/g, '').trim())
    .filter(Boolean);
}

function readGeminiKey(): string {
  const raw = readEnv('GEMINI_API_KEY', 'GEMINI_API_KEYS');
  const keys = splitKeys(raw);
  return keys.length > 0 ? keys[Math.floor(Math.random() * keys.length)] : '';
}

// 解析逗号/换行分隔的多密钥环境变量，返回去空后的密钥列表。
function readKeys(envName: string): string[] {
  const raw = readEnv(envName, envName + 'S');
  return splitKeys(raw);
}

// 所有可用的提供商密钥列表（逗号/换行皆支持）。空列表表示未配置该提供商。
const GEMINI_KEYS = readKeys('GEMINI_API_KEY');
const MISTRAL_KEYS = readKeys('MISTRAL_API_KEY');
const GROQ_KEYS = readKeys('GROQ_API_KEY');
const CEREBRAS_KEYS = readKeys('CEREBRAS_API_KEY');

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

// Local expiry gate: a JWT whose exp has passed is rejected before any Supabase call.
// Tokens without a numeric exp are treated as invalid.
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

// The only accepted credential is a Supabase access token whose owner is confirmed by
// /auth/v1/user. Static headers (X-Velox-Client / X-Velox-Secret) are never trusted: they
// are public strings, so checking them was equivalent to no authentication at all.
// There is deliberately no token cache: every request re-verifies the token with Supabase, so
// signing out or revoking a token rejects the very next request instead of up to 15s later.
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

// Returns the verified user id or null. Callers answer 401 immediately when it is null.
async function authenticate(get: HeaderGetter): Promise<string | null> {
  const token = bearerToken(get);
  if (!token) return null;
  return verifyAccessToken(token);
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

// Authoritative shared rate limit (fail-closed): 25 messages per minute per user,
// enforced via the check_rate_limit RPC so every serverless instance shares one counter.
const CHAT_RATE_MAX = 25;
const CHAT_RATE_WINDOW_MS = 60_000;

// Per-user in-memory sliding-window counter (25/minute). Runs after the shared RPC
// gate so parallel bursts already allowed by RPC are not double-counted, while a
// rapid sequential run is capped at 25 per window.
type ChatBucket = { count: number; windowStart: number };
const chatBuckets = new Map<string, ChatBucket>();

function chatRateCheck(userId: string): boolean {
  const now = Date.now();
  const bucket = chatBuckets.get(userId);
  if (!bucket || now - bucket.windowStart >= CHAT_RATE_WINDOW_MS) {
    chatBuckets.set(userId, { count: 1, windowStart: now });
    return true;
  }
  if (bucket.count >= CHAT_RATE_MAX) return false;
  bucket.count++;
  return true;
}

// Server-only incident reporter. Never blocks the user: fire-and-forget with a
// short timeout, and a failure to report must never turn into a chat error.
// Best-effort: uses the service role directly against the incident table so
// reporting stays independent of the owner-only guardian endpoint's auth.
async function reportGuardianIncident(
  scope: string,
  message: string,
  extra?: { path?: string; stack?: string },
): Promise<void> {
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
        diagnosis: 'recorded from /api/chat',
        action: 'log',
        path: extra?.path ?? null,
        stack: extra?.stack ?? null,
        resolved: false,
      }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return;
  } catch {
    // Reporting must never break the request path.
  }
}

// Per-user daily image quota enforced atomically in Supabase via the
// consume_daily_image_quota RPC (service_role). Text messages are unlimited and
// never counted. Falls back to a per-process in-memory counter only when the DB
// is temporarily unreachable, so a serverless cold start or transient outage
// never blocks image sending; the in-memory counter is never the authoritative
// source because serverless instances do not share it.
const DAILY_IMAGE_LIMIT = 10;
type DailyQuota = { date: string; images: number };
const dailyQuotaBuckets = new Map<string, DailyQuota>();

function todayKey(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
}

function dailyQuotaImages(userId: string): number | null {
  const entry = dailyQuotaBuckets.get(userId);
  if (!entry || entry.date !== todayKey()) return null;
  return entry.images;
}

function dailyQuotaImagesRemaining(userId: string): number | null {
  const entry = dailyQuotaBuckets.get(userId);
  if (!entry || entry.date !== todayKey()) return null;
  return Math.max(0, DAILY_IMAGE_LIMIT - entry.images);
}

function dailyQuotaConsumeImage(userId: string): void {
  const now = todayKey();
  const entry = dailyQuotaBuckets.get(userId);
  if (!entry || entry.date !== now) {
    dailyQuotaBuckets.set(userId, { date: now, images: 1 });
    return;
  }
  entry.images += 1;
  dailyQuotaBuckets.set(userId, entry);
}

// Atomic daily image quota via Supabase (service_role). Consumes one image and
// returns the remaining count after consumption, or a negative number when the
// limit is reached. Returns null when the DB is unreachable so the caller can
// fall back to the in-memory counter for this request only.
async function consumeDailyImageQuotaDb(userId: string, limit: number): Promise<number | null> {
  const serviceKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  if (!serviceKey) return null;
  try {
    const response = await fetch(`${supabaseApiUrl()}/rest/v1/rpc/consume_daily_image_quota`, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_user_id: userId, p_limit: limit }),
      signal: AbortSignal.timeout(RATE_RPC_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const remaining = await response.json().catch(() => null);
    if (typeof remaining !== 'number') return null;
    return remaining;
  } catch {
    return null;
  }
}

// consumeDailyImageQuota tries the shared DB counter first; on any DB failure it
// degrades to the per-process in-memory counter so the request still completes.
async function consumeDailyImageQuota(userId: string, limit: number): Promise<number | null> {
  const dbRemaining = await consumeDailyImageQuotaDb(userId, limit);
  if (dbRemaining !== null) return dbRemaining;
  // Fallback: authoritative only while the DB is down.
  const remaining = dailyQuotaImagesRemaining(userId);
  if (remaining === null || remaining <= 0) return 0;
  dailyQuotaConsumeImage(userId);
  return remaining - 1;
}

// Serverless instances do not share their Map counters, so the authoritative limit is the
// Lazy SDK load: a packaging/bundling problem must never crash the whole route — it becomes a
// JSON error carrying the real reason instead.
type GenAIClass = typeof import('@google/genai').GoogleGenAI;
let genaiClassPromise: Promise<GenAIClass> | null = null;

function loadGenAIClass(): Promise<GenAIClass> {
  if (!genaiClassPromise) {
    genaiClassPromise = import('@google/genai')
      .then((mod) => mod.GoogleGenAI)
      .catch((error) => {
        genaiClassPromise = null;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`تعذّر تحميل مزوّد Gemini: ${reason}`);
      });
  }
  return genaiClassPromise;
}

// gemini-2.5-flash is retired for new users (HTTP 404 "no longer available") and must never
// be called again; gemini-3.5-flash-lite is the sole live text model.
const MODELS = ['gemini-3.5-flash-lite'];
const ENHANCE_MODELS = ['gemini-3.5-flash-lite'];
const ATTEMPT_TIMEOUT_MS = 18_000;
const RETRY_DELAY_MS = 1000;
const TOTAL_BUDGET_MS = 45_000;
const FREE_SEARCH_TIMEOUT_MS = 3000;
const FREE_WEATHER_TIMEOUT_MS = 3000;
const FREE_WEATHER_BUDGET_MS = 6500;
const GOOGLE_SEARCH_TIMEOUT_MS = 8000;
// Last-chance answer from Gemini's own knowledge when live search came back empty; kept short so
// the user always gets a real answer without waiting on more search attempts.
const GENERAL_ANSWER_BUDGET_MS = 20_000;
const MAX_FREE_RESULTS = 5;
const ARTICLE_TIMEOUT_MS = 4000;
const ARTICLE_MAX_CHARS = 6000;
const ARTICLE_MAX_BYTES = 800_000;

type GenerateParams = Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>;

class ModelTimeoutError extends Error {
  constructor(model: string, ms: number) {
    super(`timeout after ${ms}ms on ${model}`);
    this.name = 'ModelTimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, model: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ModelTimeoutError(model, ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function errorCode(error: unknown): number | null {
  const err = error as { status?: unknown; code?: unknown; error?: { code?: unknown } } | null;
  const value = err?.status ?? err?.code ?? err?.error?.code;
  const code = typeof value === 'string' ? Number(value) : value;
  return typeof code === 'number' && Number.isFinite(code) ? code : null;
}

function shouldTryFallback(error: unknown): boolean {
  if (error instanceof ModelTimeoutError) return true;
  const code = errorCode(error);
  if (code !== null) return code === 404 || code === 408 || code === 429 || code >= 500;
  const raw = error instanceof Error ? error.message : String(error);
  return /NOT_FOUND|UNAVAILABLE|OVERLOADED|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INTERNAL|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|network|timeout/i.test(
    raw,
  );
}

function describeError(error: unknown): string {
  if (error instanceof ModelTimeoutError) return 'timeout';
  const code = errorCode(error);
  if (code !== null) return String(code);
  const raw = error instanceof Error ? error.message : String(error);
  return raw.slice(0, 120);
}

type GeminiResult = {
  text?: string;
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    groundingMetadata?: unknown;
  }>;
};

function extractText(result: unknown): string {
  // Gemini with googleSearch puts its answer in parts[1] or parts[2] and leaves parts[0].text
  // empty, so reading parts[0] alone returns ''. Join every text part of the first candidate.
  const candidate = (result as GeminiResult | null)?.candidates?.[0];
  const joined = (candidate?.content?.parts || [])
    .map((part) => (typeof part?.text === 'string' ? part.text : ''))
    .join('')
    .trim();
  if (joined) return joined;
  const fallback = (result as GeminiResult | null)?.text;
  return typeof fallback === 'string' ? fallback.trim() : '';
}

function stripTools(params: GenerateParams): GenerateParams {
  if (!params.config?.tools) return params;
  const { tools: _tools, ...config } = params.config;
  return { ...params, config };
}

async function generateStable(
  apiKeys: string[],
  params: GenerateParams,
  attemptTimeoutMs = ATTEMPT_TIMEOUT_MS,
  budgetMs = TOTAL_BUDGET_MS,
  models: string[] = MODELS,
) {
  const deadline = Date.now() + budgetMs;
  let lastError: unknown = null;
  // Smart Failover: 遍历所有可用密钥，每个密钥尝试全部模型；429/临时错误立即
  // 切换下一密钥，永不在返回任何错误前耗尽列表。
  for (let apiKeyIndex = 0; apiKeyIndex < apiKeys.length; apiKeyIndex++) {
    const apiKey = apiKeys[apiKeyIndex];
    if (!apiKey) continue;
    let GenAI: GenAIClass;
    try {
      GenAI = await loadGenAIClass();
    } catch (error) {
      lastError = error;
      continue;
    }
    const ai = new GenAI({ apiKey });
    let useTools = Boolean(params.config?.tools);
    for (let pass = 0; pass < 2; pass++) {
      for (const model of models) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        try {
          const result = await withTimeout(
            ai.models.generateContent({ ...(useTools ? params : stripTools(params)), model }),
            Math.min(attemptTimeoutMs, remaining),
            model,
          );
          return extractText(result);
        } catch (error) {
          lastError = error;
          if (shouldTryFallback(error)) markKeyCooldown('gemini', apiKeyIndex);
          if (useTools) {
            // Google Search grounding depends on the tiny free googleSearch quota and fails with
            // 429/400/503 even when the request itself is valid. It is attempted on the first model
            // only; on any failure the same call is retried instantly without tools.
            useTools = false;
            console.warn(`[api/chat] ${model} search grounding failed (${describeError(lastError)}), retrying without tools`);
            try {
              return extractText(await withTimeout(
                ai.models.generateContent({ ...stripTools(params), model }),
                Math.min(attemptTimeoutMs, Math.max(1000, deadline - Date.now())),
                model,
              ));
            } catch (retryError) {
              lastError = retryError;
            }
          }
          if (!shouldTryFallback(lastError)) break; // 非暂时性错误（如 401）：不再试该密钥，切换下一密钥
          console.warn(`[api/chat] ${model} failed (${describeError(lastError)}), trying next fallback model`);
        }
      }
      if (pass === 0 && shouldTryFallback(lastError) && deadline - Date.now() > RETRY_DELAY_MS) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        continue;
      }
      break; // 切换下一密钥
    }
  }
  throw lastError ?? new Error('没有可用的 Gemini 密钥');
}

// OpenAI 兼容的超快文本提供商（GROQ / CEREBRAS），用作 Gemini 满额后的极速备选。
type ChatMessagePart = { role: string; content: string };

function toOpenAIMessages(params: GenerateParams): ChatMessagePart[] {
  const contents = params.contents;
  const texts: string[] = [];
  if (typeof contents === 'string') texts.push(contents);
  else if (Array.isArray(contents)) {
    for (const c of contents) {
      if (typeof c === 'string') texts.push(c);
      else if (c && typeof c === 'object' && 'text' in c && typeof (c as { text?: unknown }).text === 'string') texts.push((c as { text: string }).text);
    }
  }
  const messages: ChatMessagePart[] = [];
  if (params.config?.systemInstruction) {
    const si = params.config.systemInstruction;
    const siText = typeof si === 'string' ? si : typeof si === 'object' && si !== null && 'text' in si ? String((si as { text?: unknown }).text) : '';
    if (siText) messages.push({ role: 'system', content: siText });
  }
  texts.forEach((t) => messages.push({ role: 'user', content: t }));
  return messages;
}

async function fetchOpenAICompatible(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: ChatMessagePart[],
  timeoutMs: number,
): Promise<string> {
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, messages, temperature: 0.7, stream: false }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    const err = new Error(`HTTP ${response.status}: ${body.slice(0, 200)}`);
    (err as { status?: number }).status = response.status;
    throw err;
  }
  const json = await response.json() as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  return json.choices?.[0]?.message?.content ?? '';
}

async function generateGroq(apiKeys: string[], params: GenerateParams, timeoutMs = ATTEMPT_TIMEOUT_MS): Promise<string> {
  const messages = toOpenAIMessages(params);
  let lastError: unknown = null;
  for (const apiKey of apiKeys) {
    if (!apiKey) continue;
    try {
      return await fetchOpenAICompatible('https://api.groq.com/openai/v1', apiKey, 'llama-3.1-8b-instant', messages, timeoutMs);
    } catch (error) {
      lastError = error;
      if (shouldTryFallback(error)) {
        const index = apiKeys.indexOf(apiKey);
        if (index >= 0) markKeyCooldown('groq', index);
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error('لا توجد مفاتيح GROQ متاحة');
}

async function generateMistral(apiKeys: string[], params: GenerateParams, timeoutMs = ATTEMPT_TIMEOUT_MS): Promise<string> {
  const messages = toOpenAIMessages(params);
  let lastError: unknown = null;
  const models = ['mistral-small-latest', 'open-mistral-nemo'];
  for (const apiKey of apiKeys) {
    if (!apiKey) continue;
    for (const model of models) {
      try {
        return await fetchOpenAICompatible('https://api.mistral.ai/v1', apiKey, model, messages, timeoutMs);
      } catch (error) {
        lastError = error;
        if (!shouldTryFallback(error)) throw error;
        const index = apiKeys.indexOf(apiKey);
        if (index >= 0) markKeyCooldown('mistral', index);
      }
    }
  }
  throw lastError ?? new Error('لا توجد مفاتيح MISTRAL متاحة');
}

async function generateCerebras(apiKeys: string[], params: GenerateParams, timeoutMs = ATTEMPT_TIMEOUT_MS): Promise<string> {
  const messages = toOpenAIMessages(params);
  let lastError: unknown = null;
  for (const apiKey of apiKeys) {
    if (!apiKey) continue;
    try {
      return await fetchOpenAICompatible('https://api.cerebras.ai/v1', apiKey, 'llama-3.1-8b', messages, timeoutMs);
    } catch (error) {
      lastError = error;
      if (shouldTryFallback(error)) {
        const index = apiKeys.indexOf(apiKey);
        if (index >= 0) markKeyCooldown('cerebras', index);
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new Error('لا توجد مفاتيح CEREBRAS متاحة');
}

// 按优先级尝试提供商：Gemini（所有密钥轮转）→ GROQ（所有密钥）→ CEREBRAS（所有密钥）。
// 只要任一提供商成功，立即返回文本；所有提供商耗尽后才抛出最后错误。
async function generateWithProviders(
  geminiKeys: string[],
  mistralKeys: string[],
  groqKeys: string[],
  cerebrasKeys: string[],
  params: GenerateParams,
): Promise<string> {
  let lastError: unknown = null;
  if (geminiKeys.length) {
    try {
      const available = getAvailableKeys('gemini', geminiKeys);
      return await generateStable(available.length ? available : geminiKeys, params);
    } catch (error) {
      lastError = error;
      console.warn(`[api/chat] Gemini all keys failed (${describeError(error)}), failing over to MISTRAL/GROQ/CEREBRAS`);
    }
  }
  if (mistralKeys.length) {
    try {
      const available = getAvailableKeys('mistral', mistralKeys);
      return await generateMistral(available.length ? available : mistralKeys, params);
    } catch (error) {
      lastError = error;
      console.warn(`[api/chat] MISTRAL all keys failed (${describeError(error)}), failing over to GROQ/CEREBRAS`);
    }
  }
  if (groqKeys.length) {
    try {
      const available = getAvailableKeys('groq', groqKeys);
      return await generateGroq(available.length ? available : groqKeys, params);
    } catch (error) {
      lastError = error;
      console.warn(`[api/chat] GROQ all keys failed (${describeError(error)}), failing over to CEREBRAS`);
    }
  }
  if (cerebrasKeys.length) {
    try {
      const available = getAvailableKeys('cerebras', cerebrasKeys);
      return await generateCerebras(available.length ? available : cerebrasKeys, params);
    } catch (error) {
      lastError = error;
    }
  }
  // All providers exhausted: record the incident for the guardian panel. Failures are
  // reported asynchronously so the user's error response is never delayed.
  void reportGuardianIncident('chat', `all AI providers unavailable: ${describeError(lastError)}`);
  throw lastError ?? new Error('جميع موفري الذكاء الاصطناعي غير متاحين');
}

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_MESSAGES = 12;

// Dedup in-flight/repeated requests so a double-tap or retry loop never burns quota twice.
// Keyed by user + full payload fingerprint (last message text + messages + attachment, no
// 200-char truncation). Entries expire after DEDUPE_TTL_MS so a crashed request cannot block
// retries forever. A request that fails releases its key immediately, so a retry right after
// a failure is never blocked — only truly concurrent duplicates are rejected.
const DEDUPE_TTL_MS = 10_000;
const dedupeHits = new Map<string, number>();

function dedupeKey(userId: string, body: unknown): string {
  const pick = (b: any) => ({
    text: typeof b?.text === 'string' ? b.text : undefined,
    messages: Array.isArray(b?.messages) ? b.messages : undefined,
    attachment: b?.attachment ? { mimeType: b.attachment.mimeType, name: b.attachment.name, data: b.attachment.data } : undefined,
    webSearch: b?.webSearch,
    mode: b?.mode,
  });
  return createHash('sha256').update(`${userId}|${JSON.stringify(pick(body))}`).digest('hex');
}

// Returns true if an identical request is already in flight (block this duplicate). Marks the
// key as in-flight so the next identical request within the TTL is rejected.
function dedupeCheck(userId: string, body: unknown): boolean {
  const b = body as any;
  const hasText = typeof b?.text === 'string' && b.text.trim().length > 0;
  const hasMessages = Array.isArray(b?.messages) && b.messages.length > 0;
  if (!hasText && !hasMessages) return false; // empty/control bodies are never deduped
  const key = dedupeKey(userId, body);
  const now = Date.now();
  const last = dedupeHits.get(key);
  if (last !== undefined && now - last < DEDUPE_TTL_MS) return true;
  dedupeHits.set(key, now);
  if (dedupeHits.size > 2000) {
    for (const [k, stamp] of dedupeHits) if (now - stamp >= DEDUPE_TTL_MS) dedupeHits.delete(k);
  }
  return false;
}

// Releases an in-flight dedupe key so an immediate retry after a failure is allowed.
function dedupeRelease(userId: string, body: unknown): void {
  const b = body as any;
  const hasText = typeof b?.text === 'string' && b.text.trim().length > 0;
  const hasMessages = Array.isArray(b?.messages) && b.messages.length > 0;
  if (!hasText && !hasMessages) return;
  dedupeHits.delete(dedupeKey(userId, body));
}
// Large enough for the client's 25,000-char document extraction plus the user question.
const MAX_MESSAGE_CHARS = 40000;
const MAX_ATTACHMENT_CHARS = 21 * 1024 * 1024;
const MAX_TEXT_INPUT_CHARS = 8000;
const MAX_CUSTOM_INSTRUCTIONS_CHARS = 8000;
const MAX_PERSONA_CHARS = 4000;
const MAX_TONE_CHARS = 200;

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatAttachment {
  mimeType: string;
  data: string;
  name?: string;
}

type HandlerRequest = {
  method?: string;
  body?: { mode?: unknown; text?: unknown; messages?: unknown; attachment?: unknown; webSearch?: unknown; settings?: { tone?: unknown; customInstructions?: unknown; persona?: unknown } } | string;
  headers?: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string };
};

type HandlerResponse = {
  status: (code: number) => HandlerResponse;
  json: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => unknown;
};

function cleanText(value: string): string {
  return value
    .replace(/\u0000/g, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .trim();
}

function normalizeMessages(raw: unknown): ChatMessage[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) return null;
  const messages: ChatMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const { role, content } = item as { role?: unknown; content?: unknown };
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') return null;
    const text = cleanText(content);
    if (!text || text.length > MAX_MESSAGE_CHARS) return null;
    messages.push({ role, content: text });
  }
  return messages;
}

// The declared MIME type is client-supplied, so the base64 payload is also checked against
// its real file signature before anything is forwarded to the model.
type AttachmentKind = 'jpeg' | 'png' | 'gif' | 'webp' | 'heic' | 'pdf';

function asciiAt(bytes: Uint8Array, start: number, length: number): string {
  let out = '';
  for (let index = start; index < start + length && index < bytes.length; index++) {
    out += String.fromCharCode(bytes[index]);
  }
  return out;
}

function sniffAttachment(bytes: Uint8Array): AttachmentKind | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes.length >= 4 && asciiAt(bytes, 0, 3) === 'GIF') return 'gif';
  if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WEBP') return 'webp';
  if (bytes.length >= 12 && asciiAt(bytes, 4, 4) === 'ftyp') {
    const brand = asciiAt(bytes, 8, 4).toLowerCase();
    if (brand.startsWith('hei') || brand === 'mif1' || brand === 'msf1' || brand === 'hevc') return 'heic';
  }
  if (asciiAt(bytes, 0, 5) === '%PDF-') return 'pdf';
  return null;
}

function mimeMatchesKind(mimeType: string, kind: AttachmentKind): boolean {
  const mime = mimeType.toLowerCase();
  if (kind === 'pdf') return mime === 'application/pdf';
  if (kind === 'jpeg') return mime === 'image/jpeg' || mime === 'image/jpg';
  if (kind === 'heic') return mime === 'image/heic' || mime === 'image/heif';
  return mime === `image/${kind}`;
}

// Decoding only the first base64 block is enough for every signature above and keeps a
// 21 MB attachment from being decoded twice just for validation.
function binaryPrefix(data: string): Uint8Array {
  try {
    return new Uint8Array(Buffer.from(data.slice(0, 24), 'base64'));
  } catch {
    return new Uint8Array(0);
  }
}

function normalizeAttachment(raw: unknown): ChatAttachment | null | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') return null;
  const { mimeType, data } = raw as { mimeType?: unknown; data?: unknown; name?: unknown };
  if (typeof mimeType !== 'string' || typeof data !== 'string') return null;
  if (!/^(image\/(png|jpe?g|gif|webp|heic|heif)|application\/pdf)$/i.test(mimeType)) return null;
  if (!/^[a-zA-Z0-9+/=]+$/.test(data) || data.length > MAX_ATTACHMENT_CHARS) return null;
  const kind = sniffAttachment(binaryPrefix(data));
  if (!kind || !mimeMatchesKind(mimeType, kind)) return null;
  const name = typeof (raw as { name?: unknown }).name === 'string' ? cleanText(String((raw as { name?: unknown }).name)).slice(0, 120) : undefined;
  return { mimeType, data, name };
}

// Upstream reasons (model names, quota internals, provider configuration) are logged
// server-side only; the client receives a stable, friendly Arabic message.
function mapError(error: unknown): { status: number; message: string } {
  const raw = error instanceof Error ? error.message : String(error);
  const code = errorCode(error);
  console.error('[api/chat] upstream error:', raw.slice(0, 400));
  if (code === 401 || code === 403 || /API_KEY_INVALID|PERMISSION_DENIED|\b(401|403)\b/.test(raw)) {
    return { status: 403, message: 'تعذّر التحقق من مفتاح الخادم. راجع إعدادات المفتاح.' };
  }
  if (code === 429 || /RESOURCE_EXHAUSTED|\b429\b/.test(raw)) {
    return { status: 429, message: 'تعذّر إكمال الطلب الآن. أعد المحاولة بعد لحظات.' };
  }
  if (code === 404 || /NOT_FOUND|\b404\b/.test(raw)) {
    return { status: 502, message: 'النموذج المطلوب غير متاح حالياً. أعد المحاولة بعد لحظات.' };
  }
  if ((code !== null && code >= 500) || /UNAVAILABLE|OVERLOADED|INTERNAL|\b50[0-9]\b/.test(raw)) {
    return { status: 502, message: 'تعذّر الاتصال بخدمة الذكاء الاصطناعي الآن. أعد المحاولة بعد لحظات.' };
  }
  return { status: 500, message: 'فشل الاتصال بخادم الذكاء الاصطناعي. أعد المحاولة بعد لحظات.' };
}

const WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

function currentDateLine(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
  const time = `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}`;
  return `${WEEKDAYS[now.getUTCDay()]} ${date}، الساعة ${time} UTC`;
}

interface WebSource {
  title: string;
  uri: string;
}

type GroundingResponse = {
  candidates?: Array<{
    groundingMetadata?: {
      groundingChunks?: Array<{ web?: { title?: string; domain?: string; uri?: string } }>;
    };
  }>;
};

function extractSources(result: GroundingResponse): WebSource[] {
  const chunks = result.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  const sources: WebSource[] = [];
  for (const chunk of chunks) {
    const uri = chunk.web?.uri?.trim();
    if (!uri || !/^https?:\/\//i.test(uri) || /\s/.test(uri) || seen.has(uri)) continue;
    seen.add(uri);
    const title = (chunk.web?.title || chunk.web?.domain || 'مصدر')
      .replace(/[[\]\r\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    sources.push({ title: title || 'مصدر', uri });
    if (sources.length >= 6) break;
  }
  return sources;
}

function appendSources(text: string, sources: WebSource[]): string {
  const unique = dedupeSources(sources).slice(0, 6);
  if (unique.length === 0) return text;
  const list = unique.map((source) => `- [${source.title}](${source.uri})`).join('\n');
  return `${text.trimEnd()}\n\n---\n**🔎 المصادر:**\n\n${list}`;
}

function dedupeSources(sources: WebSource[]): WebSource[] {
  const seen = new Set<string>();
  const unique: WebSource[] = [];
  for (const source of sources) {
    if (seen.has(source.uri)) continue;
    seen.add(source.uri);
    unique.push(source);
  }
  return unique;
}

interface FreeResult {
  title: string;
  snippet: string;
  url?: string;
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

async function fetchText(url: string, timeoutMs: number, extraHeaders: Record<string, string> = {}): Promise<string | null> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ar,en;q=0.8',
        ...extraHeaders,
      },
    });
    if (!response.ok) return null;
    return await response.text();
  } catch {
    return null;
  }
}

async function fetchJson<T>(url: string, timeoutMs: number): Promise<T | null> {
  const raw = await fetchText(url, timeoutMs, { Accept: 'application/json' });
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function decodeEntities(input: string): string {
  return input
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;|&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)));
}

function stripHtml(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'“”«»]+/i;

function extractFirstUrl(text: string): string | null {
  const match = text.match(URL_IN_TEXT);
  if (!match) return null;
  const trimmed = match[0].replace(/[.,!?;:،؛؟)\]}]+$/g, '');
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

// Only canonical dotted-decimal IPv4 is accepted. Aliases such as 2130706433, 0177.0.0.1 or
// 0x7f.0.0.1 resolve to the same loopback address, so anything non-canonical is treated as
// private instead of being normalised.
function canonicalIpv4(host: string): string | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^(0|[1-9]\d{0,2})$/.test(part) ? Number(part) : NaN));
  if (octets.some((octet) => !Number.isInteger(octet) || octet > 255)) return null;
  return octets.join('.');
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

// IPv6 literals are allowed only inside global unicast 2000::/3; loopback, IPv4-mapped
// (::ffff:…), unique-local, link-local, multicast and NAT64 ranges are all refused.
function isPrivateIpv6(host: string): boolean {
  const value = host.toLowerCase();
  if (value === '::' || value === '::1') return true;
  if (value.startsWith('::ffff:')) return true;
  if (/^f[cd]/.test(value)) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (/^ff/.test(value)) return true;
  if (value.startsWith('64:ff9b:')) return true;
  return !/^[23]/.test(value);
}

function isPrivateAddress(address: string): boolean {
  const value = address.trim().replace(/^\[|\]$/g, '');
  if (value.includes(':')) return isPrivateIpv6(value);
  const canonical = canonicalIpv4(value);
  if (!canonical) return true;
  return isPrivateIpv4(canonical);
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (host.includes(':')) return isPrivateIpv6(host);
  if (/^[\d.]+$/.test(host)) return isPrivateIpv4(canonicalIpv4(host) ?? '');
  return false;
}

// The hostname string alone is not enough: a public name can resolve to a private address
// (DNS rebinding) and unresolvable names are refused outright.
async function resolvesToPrivateAddress(hostname: string): Promise<boolean> {
  if (hostname.includes(':') || /^[\d.]+$/.test(hostname)) return isPrivateHost(hostname);
  try {
    const records = await lookup(hostname, { all: true, verbatim: true });
    if (!records.length) return true;
    return records.some((record) => isPrivateAddress(record.address));
  } catch {
    return true;
  }
}

function isAllowedArticleUrl(candidate: URL): boolean {
  if (candidate.protocol !== 'http:' && candidate.protocol !== 'https:') return false;
  if (candidate.username || candidate.password) return false;
  if (candidate.port && candidate.port !== '80' && candidate.port !== '443') return false;
  return !isPrivateHost(candidate.hostname);
}

interface ArticleContent {
  url: string;
  title: string;
  text: string;
}

const ARTICLE_MAX_REDIRECTS = 3;

// Reads a response body as a byte-limited stream. Rejects the promise and destroys the
// source stream the moment the accumulated bytes exceed maxBytes, so a multi-megabyte
// response is never fully buffered in memory.
function readStreamLimited(
  stream: import('node:http').IncomingMessage,
  maxBytes: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    stream.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy();
        reject(new Error('STREAM_LIMIT'));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

async function fetchArticle(url: string): Promise<ArticleContent | null> {
  // Fetches the page the user pasted, strips scripts/styles/tags and keeps the first 6000
  // readable characters so Gemini can summarize or answer questions about it.
  //
  // Redirects are followed manually so every hop is re-validated (a public URL can redirect
  // into localhost or a metadata service). The connection is pinned to the IP that was just
  // validated through dns.lookup: the lookup callback forces the socket to connect to that
  // exact address, so a second DNS resolution cannot rebind to a private IP between the
  // check and the TCP handshake. The body is read as a byte-limited stream — a 50 MB
  // response is never fully buffered in memory.
  let overallTimer: ReturnType<typeof setTimeout> | undefined;
  let aborted = false;
  let req: import('node:http').ClientRequest | undefined;
  try {
    const deadline = Date.now() + ARTICLE_TIMEOUT_MS;
    overallTimer = setTimeout(() => {
      aborted = true;
      req?.destroy(new Error('OVERALL_TIMEOUT'));
    }, ARTICLE_TIMEOUT_MS);
    let current = new URL(url);
    let raw = '';

    for (let hop = 0; hop <= ARTICLE_MAX_REDIRECTS; hop++) {
      if (!isAllowedArticleUrl(current)) return null;

      const dnsRemaining = deadline - Date.now();
      if (dnsRemaining < 300 || aborted) return null;
      let dnsTimer: ReturnType<typeof setTimeout> | undefined;
      let records: Awaited<ReturnType<typeof lookup>>;
      try {
        records = await Promise.race([
          lookup(current.hostname, { all: true, verbatim: true }),
          new Promise<never>((_, reject) => {
            dnsTimer = setTimeout(() => reject(new Error('DNS_TIMEOUT')), dnsRemaining);
          }),
        ]);
      } finally {
        clearTimeout(dnsTimer);
      }
      if (aborted) return null;
      if (!records.length) return null;
      for (const record of records) {
        if (isPrivateAddress(record.address)) return null;
      }
      const pinnedAddress = records[0].address;

      const remaining = deadline - Date.now();
      if (remaining < 300 || aborted) return null;

      const isHttps = current.protocol === 'https:';
      const host = current.hostname.replace(/^\[|\]$/g, '');
      const isIpLiteral = host.includes(':') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
      const family = pinnedAddress.includes(':') ? 6 : 4;

      const requestOptions = {
        protocol: current.protocol,
        hostname: host,
        port: current.port || undefined,
        path: `${current.pathname}${current.search}`,
        method: 'GET',
        agent: false,
        servername: isIpLiteral ? undefined : host,
        headers: {
          'Host': current.host,
          'User-Agent': BROWSER_UA,
          'Accept': 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ar,en;q=0.8',
        },
        lookup: (_hostname: string, _options: unknown, callback: (err: unknown, address: string, family: number) => void) => {
          callback(null, pinnedAddress, family);
        },
      };

      raw = await new Promise<string>((resolve, reject) => {
        const makeRequest = isHttps ? httpsRequest : httpRequest;
        req = makeRequest(requestOptions, (response) => {
          const statusCode = response.statusCode || 0;

          if (statusCode >= 300 && statusCode < 400) {
            response.resume();
            const location = response.headers.location;
            if (!location) { reject(new Error('NO_LOCATION')); return; }
            let redirectUrl: URL;
            try { redirectUrl = new URL(location, current); }
            catch { reject(new Error('BAD_REDIRECT')); return; }
            if (!isAllowedArticleUrl(redirectUrl)) { reject(new Error('BLOCKED_REDIRECT')); return; }
            current = redirectUrl;
            resolve('');
            return;
          }

          if (statusCode < 200 || statusCode >= 300) {
            response.resume();
            reject(new Error('HTTP_ERROR'));
            return;
          }

          const contentType = (response.headers['content-type'] || '').toLowerCase();
          if (contentType && !/text\/|application\/(xhtml\+xml|xml|json)/.test(contentType)) {
            response.destroy();
            reject(new Error('BAD_CONTENT_TYPE'));
            return;
          }

          const contentLength = Number(response.headers['content-length']);
          if (Number.isFinite(contentLength) && contentLength > ARTICLE_MAX_BYTES) {
            response.destroy();
            reject(new Error('TOO_LARGE'));
            return;
          }

          readStreamLimited(response, ARTICLE_MAX_BYTES).then(resolve, reject);
        });

        req.on('error', reject);
        req.setTimeout(Math.max(1, remaining), () => { req.destroy(new Error('TIMEOUT')); });
        req.end();
      });

      if (raw === '') continue;
      break;
    }

    if (!raw) return null;

    const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? stripHtml(titleMatch[1]).slice(0, 140) : '';
    const cleaned = decodeEntities(
      raw
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<\s*(script|style|noscript|iframe|svg|canvas|template)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, ' ')
        .replace(/<(?:br|\/p|\/div|\/h[1-6]|\/li|\/tr)[^>]*>/gi, '\n')
        .replace(/<[^>]*>/g, ' '),
    )
      .replace(/[ \t\f\v]+/g, ' ')
      .replace(/\n\s*\n+/g, '\n')
      .trim();
    if (cleaned.length < 80) return null;
    return {
      url: current.toString(),
      title: title || current.hostname,
      text: cleaned.slice(0, ARTICLE_MAX_CHARS),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(overallTimer);
    req?.destroy();
  }
}

function collectAnchors(html: string, className: string): Array<{ href: string; text: string }> {
  const anchors: Array<{ href: string; text: string }> = [];
  const tagRe = /<a\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(html))) {
    const tag = match[0];
    if (!tag.includes(className)) continue;
    const close = html.indexOf('</a>', tagRe.lastIndex);
    if (close === -1) continue;
    const text = stripHtml(html.slice(tagRe.lastIndex, close));
    if (!text) continue;
    const href = tag.match(/href="([^"]*)"/i)?.[1] ?? '';
    anchors.push({ href, text });
  }
  return anchors;
}

function resolveDuckUrl(href: string): string | null {
  const absolute = href.startsWith('//') ? `https:${href}` : href;
  const encoded = absolute.match(/[?&]uddg=([^&]+)/);
  if (encoded) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      return null;
    }
  }
  return /^https?:\/\//i.test(absolute) ? absolute : null;
}

async function searchDuckDuckGo(query: string): Promise<FreeResult[]> {
  const html = await fetchText(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    FREE_SEARCH_TIMEOUT_MS,
  );
  if (!html) return [];
  const titles = collectAnchors(html, 'result__a');
  const snippets = collectAnchors(html, 'result__snippet');
  const results: FreeResult[] = [];
  for (let index = 0; index < titles.length && results.length < MAX_FREE_RESULTS; index++) {
    const title = titles[index].text.slice(0, 160);
    if (!title) continue;
    results.push({
      title,
      snippet: (snippets[index]?.text ?? '').slice(0, 400),
      url: resolveDuckUrl(titles[index].href) ?? undefined,
    });
  }
  return results;
}

async function searchDuckDuckGoInstant(query: string): Promise<FreeResult[]> {
  const raw = await fetchText(
    `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
    FREE_SEARCH_TIMEOUT_MS,
  );
  if (!raw) return [];
  try {
    const json = JSON.parse(raw) as {
      AbstractText?: string;
      AbstractURL?: string;
      RelatedTopics?: Array<{ Text?: string; FirstURL?: string; Topics?: Array<{ Text?: string; FirstURL?: string }> }>;
    };
    const results: FreeResult[] = [];
    if (json.AbstractText) {
      results.push({ title: 'DuckDuckGo', snippet: json.AbstractText.slice(0, 400), url: json.AbstractURL || undefined });
    }
    for (const topic of json.RelatedTopics ?? []) {
      if (results.length >= MAX_FREE_RESULTS) break;
      const text = topic.Text ?? topic.Topics?.[0]?.Text;
      const url = topic.FirstURL ?? topic.Topics?.[0]?.FirstURL;
      if (text) results.push({ title: text.slice(0, 120), snippet: text.slice(0, 400), url });
    }
    return results;
  } catch {
    return [];
  }
}

async function fetchWikiSummary(lang: string, title: string): Promise<string | null> {
  const json = await fetchJson<{ query?: { pages?: Record<string, { extract?: string }> } }>(
    `https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&exchars=600&redirects=1&format=json&utf8=1&titles=${encodeURIComponent(title)}`,
    FREE_SEARCH_TIMEOUT_MS,
  );
  for (const page of Object.values(json?.query?.pages ?? {})) {
    const extract = page.extract?.replace(/\s+/g, ' ').trim();
    if (extract) return extract.slice(0, 600);
  }
  return null;
}

async function searchWikipedia(query: string, forcedLang?: 'ar' | 'en', limit = MAX_FREE_RESULTS): Promise<FreeResult[]> {
  const lang = forcedLang ?? (/[\u0600-\u06FF]/.test(query) ? 'ar' : 'en');
  const raw = await fetchText(
    `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&utf8=1&srlimit=${limit}`,
    FREE_SEARCH_TIMEOUT_MS,
  );
  if (!raw) return [];
  try {
    const json = JSON.parse(raw) as { query?: { search?: Array<{ title?: string; snippet?: string }> } };
    const hits = (json.query?.search ?? []).filter((item) => item.title).slice(0, limit);
    // The list=search snippet is only a keyword fragment; fetch the official intro extract (the
    // article lead) for the top hits so Gemini receives documented facts. All calls share the
    // same 3s budget, and snippets fall back to the search fragment when an extract is missing.
    const summaries = await Promise.all(hits.slice(0, Math.min(limit, 3)).map((item) => fetchWikiSummary(lang, item.title ?? '')));
    return hits.map((item, index) => ({
      title: (item.title ?? '').slice(0, 120),
      snippet: (summaries[index] ?? stripHtml(item.snippet ?? '')).slice(0, 600),
      url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(item.title ?? '')}`,
    }));
  } catch {
    return [];
  }
}

function mergeResults(primary: FreeResult[], secondary: FreeResult[]): FreeResult[] {
  const seen = new Set<string>();
  const merged: FreeResult[] = [];
  for (const result of [...primary, ...secondary]) {
    const key = result.url ?? result.title;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(result);
    if (merged.length >= MAX_FREE_RESULTS) break;
  }
  return merged;
}

async function fetchFreeSearch(query: string): Promise<FreeResult[]> {
  // Run the free engines in parallel for speed. Wikipedia leads with its documented summary in
  // both ar.wikipedia.org and en.wikipedia.org; DuckDuckGo fills the remaining slots and also
  // covers questions Wikipedia has no article for (common when DuckDuckGo is rate-limited on
  // datacenter IPs, hence every engine is always consulted).
  try {
    const primaryLang = /[\u0600-\u06FF]/.test(query) ? 'ar' : 'en';
    const secondaryLang = primaryLang === 'ar' ? 'en' : 'ar';
    const [duck, instant, wiki, wikiAlt] = await Promise.all([
      searchDuckDuckGo(query),
      searchDuckDuckGoInstant(query),
      searchWikipedia(query, primaryLang),
      searchWikipedia(query, secondaryLang),
    ]);
    return mergeResults(
      [...wiki.slice(0, 2), ...duck, ...instant, ...wiki.slice(2), ...wikiAlt.slice(0, 2)],
      [],
    );
  } catch {
    return [];
  }
}

async function fetchDeepWiki(query: string): Promise<FreeResult[]> {
  // Guaranteed-fallback source: deep snippets (srlimit=3) from both Arabic and English Wikipedia
  // with a 3s budget per call. Used when Gemini search grounding fails so the answer can still be
  // built from real, documented facts.
  const [ar, en] = await Promise.all([
    searchWikipedia(query, 'ar', 3),
    searchWikipedia(query, 'en', 3),
  ]);
  return mergeResults(ar, en);
}

// Possessive suffixes are accepted ("طقسها", "جوهم", "طقسك") because they are the typical form
// of pronoun follow-ups like "بحثلي عن طقسها" that still need live weather.
const WEATHER_INTENT =
  /(?:^|[^\p{L}])(?:الطقس|طقس|الأجواء|أجواء|الجو|جو|الحرارة|حرارة|درجات?\s+الحرارة|الرطوبة|رطوبة|الأمطار|أمطار|امطار|مطر|ثلوج|ثلج|رياح|عاصفة|weather|forecast|temperature|humidity|rain|snow|wind|storm)(?:هما|هم|كما|كم|نا|ها|ه|ك|ي)?(?![\p{L}])/iu;
// Everything that typically surrounds the city in weather requests ("ابحثلي عن حالة الطقس في
// الرياض اليوم") must be stripped so Open-Meteo geocoding receives only the place name.
const WEATHER_STOPWORDS = new Set([
  'ابحثلي', 'بحثلي', 'ابحث', 'ابحثى', 'بحث', 'اعطني', 'أعطني', 'عطني', 'اخبرني', 'أخبرني',
  'قل', 'لي', 'عن', 'في', 'على', 'إلى', 'الى', 'من', 'مع', 'حول', 'مدينة', 'مدينه',
  'حالة', 'حاله', 'الوقت', 'افضل', 'أفضل', 'متوقع', 'متوقعة',
  'حار', 'بارد', 'دافئ', 'ممطر', 'مشمس', 'غائم', 'رطب', 'جاف',
  'اليوم', 'الان', 'الآن', 'غدا', 'غداً', 'بكرة', 'حاليا', 'حالياً', 'هذا', 'هذه', 'هناك',
  'هنا', 'الاسبوع', 'الأسبوع', 'الليلة', 'صباحا', 'صباحاً', 'مساء', 'مساءً',
  'هل', 'ما', 'ماذا', 'كيف', 'كم', 'هي', 'هو',
  'please', 'now', 'today', 'tomorrow', 'tonight', 'this', 'week', 'currently',
  'what', 'whats', "what's", 'is', 'the', 'in', 'at', 'for', 'me', 'tell', 'how',
  'weather', 'forecast', 'temperature', 'humidity', 'rain', 'snow', 'wind', 'storm', 'city',
]);

function cleanCity(raw: string): string | null {
  const words = raw
    .replace(/[؟?.,!،:;"'“”‘’()[\]{}]/g, ' ')
    .split(/\s+/)
    .filter((word) => word && !WEATHER_STOPWORDS.has(word.toLowerCase()) && !WEATHER_INTENT.test(word));
  if (words.length === 0 || words.length > 3) return null;
  return words.join(' ').trim() || null;
}

function extractWeatherLocation(text: string): string | null {
  const patterns = [
    /(?:في|بمدينة|لمدينة|عن)\s+([\p{L}\-'’]{2,}(?:\s+[\p{L}\-'’]{2,}){0,2})/u,
    /(?:weather|forecast|temperature|rain|snow|wind|storm)\s+(?:in|at|for)?\s*([A-Za-z\-'’]{2,}(?:\s+[A-Za-z\-'’]{2,}){0,2})/i,
    /(?:طقس|جو|حالة|أجواء|اجواء)\s+([\p{L}\-'’]{2,}(?:\s+[\p{L}\-'’]{2,}){0,2})/u,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const city = cleanCity(match[1]);
    if (city) return city;
  }
  // Last resort for city-first phrasing ("الرياض الطقس"): only inside an explicit weather message,
  // so ordinary chat messages in the history are never mistaken for place names.
  return WEATHER_INTENT.test(text) ? cleanCity(text) : null;
}

function detectWeatherQuestion(text: string): string | null | undefined {
  if (!WEATHER_INTENT.test(text)) return undefined;
  return extractWeatherLocation(text);
}

function extractCityFromHistory(history: ChatMessage[]): string | null {
  // Walk newest → oldest so the nearest mention wins: a pronoun like "طقسها" refers back to the
  // most recent place the conversation named.
  for (let index = history.length - 1; index >= 0; index--) {
    const city = extractWeatherLocation(history[index].content);
    if (city) return city;
  }
  return null;
}

async function extractCityWithModel(question: string, history: ChatMessage[]): Promise<string | null> {
  const lines = history.map((m) => `${m.role === 'user' ? 'المستخدم' : 'المساعد'}: ${m.content}`);
  lines.push(`المستخدم: ${question}`);
  const context = lines.join('\n').slice(-3000);
  try {
    // One cheap call with a hard timeout. It only runs for pronoun follow-ups where the local
    // pattern scan found no city, and it must never delay or fail the whole request.
    const result = await generateStable(effectiveGemini, {
      contents: `استخرج المدينة التي يقصدها المستخدم في آخر رسالة من سياق المحادثة الآتي:\n${context}\n\nاكتب اسم المدينة بالإنجليزية فقط بحروف لاتينية، أو NONE إذا لم تُذكر أي مدينة.`,
      config: {
        systemInstruction:
          'You extract the single city implied by the conversation. Reply with ONLY the English city name in Latin letters, or NONE. Never add explanations, quotes or extra words.',
      },
    }, 3000, 6000);
    const raw = result.replace(/```[a-z]*|```/gi, ' ').trim();
    const first = raw.split('\n')[0].replace(/^["'“”]+|["'“”]+$/g, '').trim();
    if (!first || /^none$/i.test(first) || first.length < 2) return null;
    return first.slice(0, 80);
  } catch {
    return null;
  }
}

const WEATHER_CODES: Record<number, string> = {
  0: 'صحو',
  1: 'صحو غالباً',
  2: 'غيوم متفرقة',
  3: 'غائم',
  45: 'ضباب',
  48: 'ضباب متجمد',
  51: 'رذاذ خفيف',
  53: 'رذاذ',
  55: 'رذاذ كثيف',
  56: 'رذاذ متجمد خفيف',
  57: 'رذاذ متجمد',
  61: 'أمطار خفيفة',
  63: 'أمطار',
  65: 'أمطار غزيرة',
  66: 'أمطار متجمدة خفيفة',
  67: 'أمطار متجمدة',
  71: 'ثلوج خفيفة',
  73: 'ثلوج',
  75: 'ثلوج كثيفة',
  77: 'حبيبات ثلجية',
  80: 'زخات مطر خفيفة',
  81: 'زخات مطر',
  82: 'زخات مطر غزيرة',
  85: 'زخات ثلج خفيفة',
  86: 'زخات ثلج',
  95: 'عاصفة رعدية',
  96: 'عاصفة رعدية مع برد',
  99: 'عاصفة رعدية شديدة مع برد',
};

interface GeocodeResponse {
  results?: Array<{ latitude?: number; longitude?: number; name?: string; country?: string }>;
}

interface ForecastResponse {
  current?: {
    temperature_2m?: number;
    apparent_temperature?: number;
    relative_humidity_2m?: number;
    precipitation?: number;
    weather_code?: number;
    wind_speed_10m?: number;
  };
}

// Arabic users type the alef without a hamza ("امستردام", "اسطنبول") while Open-Meteo geocoding
// indexes the hamzated form ("أمستردام", "إسطنبول"). Each first-letter form is tried so a city is
// never lost to the أ/إ/ا difference.
const ALEF_FORMS: Record<string, string[]> = {
  ا: ['ا', 'أ', 'إ'],
  أ: ['أ', 'ا', 'إ'],
  إ: ['إ', 'ا', 'أ'],
  آ: ['آ', 'أ', 'ا'],
};

function citySpellings(city: string): string[] {
  const name = city.trim();
  if (!name) return [];
  const forms = ALEF_FORMS[name[0]] ?? [name[0]];
  return Array.from(new Set(forms.map((form) => `${form}${name.slice(1)}`)));
}

async function geocodeCity(name: string): Promise<{ latitude: number; longitude: number; name?: string } | null> {
  const geo = await fetchJson<GeocodeResponse>(
    `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1&language=ar&format=json`,
    FREE_WEATHER_TIMEOUT_MS,
  );
  const place = geo?.results?.[0];
  return typeof place?.latitude === 'number' && typeof place.longitude === 'number'
    ? { latitude: place.latitude, longitude: place.longitude, name: place.name }
    : null;
}

async function resolveWeather(city: string): Promise<string | null> {
  try {
    const spellings = citySpellings(city);
    if (spellings.length === 0) return null;
    // Original spelling first (fast path); only if it misses, retry the hamza variants in parallel.
    let place = await geocodeCity(spellings[0]);
    if (!place && spellings.length > 1) {
      const matches = await Promise.all(spellings.slice(1).map((spelling) => geocodeCity(spelling)));
      place = matches.find((match) => match !== null) ?? null;
    }
    if (!place) return null;
    const forecast = await fetchJson<ForecastResponse>(
      `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m&timezone=auto`,
      FREE_WEATHER_TIMEOUT_MS,
    );
    const current = forecast?.current;
    if (!current || typeof current.temperature_2m !== 'number') return null;
    const label = WEATHER_CODES[current.weather_code ?? -1] ?? 'حالة جوية غير معروفة';
    const parts = [`${label}، الحرارة ${Math.round(current.temperature_2m)}°م`];
    if (typeof current.apparent_temperature === 'number') parts.push(`المحسوسة ${Math.round(current.apparent_temperature)}°م`);
    if (typeof current.relative_humidity_2m === 'number') parts.push(`الرطوبة ${Math.round(current.relative_humidity_2m)}%`);
    if (typeof current.wind_speed_10m === 'number') parts.push(`الرياح ${Math.round(current.wind_speed_10m)} كم/س`);
    if (typeof current.precipitation === 'number' && current.precipitation > 0) parts.push(`هطول ${current.precipitation} مم`);
    return `${place.name || city}: ${parts.join('، ')}`.slice(0, 200);
  } catch {
    return null;
  }
}

async function fetchWeather(city: string | null): Promise<string | null> {
  if (!city) return null;
  // Hard budget for the whole lookup so a slow geocoding or forecast call can never delay
  // the Gemini reply; on timeout the live weather is simply omitted.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), FREE_WEATHER_BUDGET_MS);
  });
  try {
    return await Promise.race([resolveWeather(city), deadline]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Single-Pass Structured Multi-Agent Pipeline (agent team) ----------
//
// One Gemini call produces all four agent sections tagged with markdown headings.
// The model is instructed to emit exactly these headings in order, so the client
// can render them as four fold/unfold cards. No 4x quota consumption: a single
// generation call serves all four agents.

const AGENT_STAGES: Array<{ key: AgentTeamStageKey; titleAr: string; titleEn: string; role: string }> = [
  { key: 'researcher', titleAr: 'الباحث', titleEn: 'Researcher', role: 'اجمع الحقائق والمصادر الموثوقة حول طلب المستخدم، وحدّد الفجوات والمعلومات الناقصة، ورجّح الاتجاهات المحتملة.' },
  { key: 'architect', titleAr: 'المهندس المعماري', titleEn: 'Architect', role: 'صمّم الحل التقني بناءً على مخرجات الباحث: البنية، المكونات، واجهات العمل، والتقنيات المقترحة، مع تبرير كل قرار.' },
  { key: 'executor', titleAr: 'المنفذ', titleEn: 'Executor', role: 'حوّل التصميم إلى خطوات تنفيذية ملموسة: أكواد جاهزة للنشر، أوامر، إعدادات، ومسار عمل خطوة بخطوة يمكن تنفيذه مباشرة.' },
  { key: 'reviewer', titleAr: 'المدقق', titleEn: 'Reviewer', role: 'راجع مخرجات المنفذ والمهندس، وحدّد الثغرات والأخطاء المحتملة، واقترح التحسينات واعتمد الحل أو اطلب تعديله قبل النشر.' },
];

type AgentTeamStageKey = 'researcher' | 'architect' | 'executor' | 'reviewer';

function agentTeamSystemInstruction(baseInstruction: string, question: string, liveContext: string): string {
  const stages = AGENT_STAGES.map((s, i) => `## ${i + 1}- ${s.titleAr} (${s.titleEn})
دورك: ${s.role}`).join('\n\n');

  return `
${baseInstruction}

أنت الآن تعمل كفريق من أربعة وكلاء ذكيين متخصصين، ويجب أن تنتج مخرجات كل وكيل في تمريرة واحدة (single-pass) دون استدعاء النموذج أربع مرات.

سؤال المستخدم:
${question}

${liveContext ? liveContext : ''}

مخرجات 팀 العمل المطلوبة (أكتبها بالترتيب بالضبط، وكل قسم يبدأ بعنوانه الخاص):

${stages}

قواعد إلزامية:
1. لا تتجاوز أي قسم، ولا تدمج قسمين في قسم واحد.
2. ابدأ كل قسم بعنوانه بالشكل الموضح أعلاه (## الاسم (الإنجليزية)).
3. اجب دائماً باللغة العربية، مع الحفاظ على المصطلحات التقنية باللغة الإنجليزية بين قوسين عند الحاجة.
4. لا تضف مقدمة عامة قبل القسم الأول ولا خاتمة بعد القسم الرابع.
5. أجب فقط بمحتوى الأقسام الأربعة المُعلَّمة أعلاه، ولا تضيف أي نصوص توضيحية خارجها.
6. إذا لم تتوفر معلومات كافية لقسم ما، أكتب "غير متوفر" داخل ذلك القسم مع توضيح موجز للسبب.
`;
}

function parseAgentSections(text: string): AgentTeamSection[] {
  const sections: AgentTeamSection[] = [];
  const stageByTitle: Record<string, AgentTeamStageKey> = {
    الباحث: 'researcher',
    'المهندس المعماري': 'architect',
    المنفذ: 'executor',
    المدقق: 'reviewer',
  };

  // Split on headings of the form "## N- TitleAr (TitleEn)" — tolerate whitespace variants.
  const parts = text.split(/##\s*\d+\s*-\s*([^\n(]+)\s*\(([^)]+)\)/);
  // parts[0] is preamble (ignore), then alternating [titleAr, body, titleAr, body, ...]
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const rawTitle = parts[i].trim();
    const body = (parts[i + 1] || '').trim();
    const key = stageByTitle[rawTitle];
    if (key && body.length > 0) {
      sections.push({ stage: key, title: rawTitle, content: body });
    }
  }

  // Fallback: if the tagged split failed, try simpler heading detection per known stage title.
  if (sections.length === 0) {
    const lines = text.split('\n');
    let current: AgentTeamSection | null = null;
    for (const line of lines) {
      const match = /^##\s*\d+\s*-\s*([^\n(]+)\s*\(([^)]+)\)/.exec(line);
      if (match) {
        if (current) sections.push(current);
        const key = stageByTitle[match[1].trim()];
        if (key) current = { stage: key, title: match[1].trim(), content: '' };
        else current = null;
      } else if (current) {
        current.content += (current.content ? '\n' : '') + line;
      }
    }
    if (current) sections.push(current);
  }

  return sections;
}

interface AgentTeamSection {
  stage: AgentTeamStageKey;
  title: string;
  content: string;
}

interface TutorFlashcard { q: string; a: string; }
interface TutorQuizQuestion { q: string; options: string[]; answerIndex: number; }

function tutorSystemInstruction(source: string, liveContext: string): string {
  return `
أنت مدرس ذكي تفاعلي. مهمتك شرح مفهوم أو موضوع للمتعلم بطريقة مبسطة وواضحة، ثم إعداده لاختبار تفاعلي قصير.

الموضوع:
${source}

${liveContext ? liveContext : ''}

أجب دائماً باللغة العربية، مع الحفاظ على المصطلحات التقنية باللغة الإنجليزية بين قوسين عند الحاجة.
إنتاج مخرجاتك بالترتيب الدقيق التالي، وكل قسم يبدأ بعنوانه الخاص:

## الشرح (Explanation)
شرح الموضوع بلغة مبسطة تتناسب مع متعلم مبتدئ، مع أمثلة عملية وتوضيح للأفكار الرئيسية. اجعل الشرح موجزاً ومفيداً.

## بطاقات المراجعة (Flashcards)
أنجز بالضبط 5 بطاقات مراجعة، كل بطاقة على سطر واحد بالصيغة:
س: السؤال
ج: الإجابة

## الاختبار السريع (Quiz)
أنجز بالضبط 4 أسئلة اختيار من متعدد، كل سؤال بالصيغة:
س: سؤال السؤال
أ) الخيار الأول
ب) الخيار الثاني
ج) الخيار الثالث
د) الخيار الرابع
الإجابة: الحرف الصحيح (أ/ب/ج/د)

قواعد إلزامية:
1. لا تتجاوز أي قسم ولا تدمج قسمين في قسم واحد.
2. ابدأ كل قسم بعنوانه بالشكل الموضح أعلاه.
3. لا تضف مقدمة قبل القسم الأول ولا خاتمة بعد القسم الأخير.
4. الإجابة على الاختبار يجب أن تكون حرفاً واحداً فقط (أ/ب/ج/د).
5. إذا لم تتوفر معلومات كافية، أكتب "غير متوفر" داخل القسم المتعلق مع توضيح موجز.
`;
}

function parseTutorFlashcards(text: string): TutorFlashcard[] {
  const cards: TutorFlashcard[] = [];
  const flashcardSection = text.split(/##\s*بطاقات المراجعة\s*\(Flashcards\)/i)?.[1];
  if (!flashcardSection) return cards;
  const quizSplit = flashcardSection.split(/##\s*الاختبار السريع\s*\(Quiz\)/i);
  const flashcardBlock = quizSplit[0];
  let pendingQuestion: string | null = null;
  for (const line of flashcardBlock.split('\n')) {
    const trimmed = line.trim();
    const qMatch = trimmed.match(/^س[:：]\s*(.+)$/);
    const aMatch = trimmed.match(/^ج[:：]\s*(.+)$/);
    if (qMatch) {
      pendingQuestion = qMatch[1].trim();
    } else if (aMatch && pendingQuestion) {
      cards.push({ q: pendingQuestion, a: aMatch[1].trim() });
      pendingQuestion = null;
    }
  }
  return cards.slice(0, 5);
}

function parseTutorQuiz(text: string): TutorQuizQuestion[] {
  const questions: TutorQuizQuestion[] = [];
  const quizSection = text.split(/##\s*الاختبار السريع\s*\(Quiz\)/i)?.[1];
  if (!quizSection) return questions;
  const block = quizSection.trim();
  const answerMap: Record<string, number> = { أ: 0, ب: 1, ج: 2, د: 3 };
  let current: { q: string; options: string[] } | null = null;
  let pendingAnswer: string | null = null;
  for (const line of block.split('\n')) {
    const trimmed = line.trim();
    const qMatch = trimmed.match(/^س[:：]\s*(.+)$/i);
    const optMatch = trimmed.match(/^[أبجد]\)\s*(.+)$/);
    const ansMatch = trimmed.match(/^الإجابة[:：]\s*([أبجد])$/i);
    if (qMatch) {
      if (current && pendingAnswer !== null) {
        questions.push({ q: current.q, options: current.options, answerIndex: answerMap[pendingAnswer] ?? 0 });
      }
      current = { q: qMatch[1].trim(), options: [] };
      pendingAnswer = null;
    } else if (optMatch && current) {
      current.options.push(optMatch[1].trim());
    } else if (ansMatch && current) {
      pendingAnswer = ansMatch[1].toString();
    }
  }
  if (current && pendingAnswer !== null) {
    questions.push({ q: current.q, options: current.options, answerIndex: answerMap[pendingAnswer] ?? 0 });
  }
  return questions.slice(0, 4);
}

function buildLiveContext(
  results: FreeResult[],
  weather: string | null,
  article?: ArticleContent | null,
): { text: string; sources: WebSource[] } {
  const blocks: string[] = [];
  const sources: WebSource[] = [];
  if (weather) blocks.push(`- الطقس الآن (Open-Meteo): ${weather}`);
  if (article) {
    blocks.push(
      `محتوى الصفحة التي أرسل المستخدم رابطها — ${article.url}\nالعنوان: ${article.title}\nنص الصفحة المستخرج (أول ${article.text.length} حرف):\n${article.text}\n[نهاية محتوى الرابط]`,
    );
    sources.push({ title: article.title, uri: article.url });
  }
  if (results.length) {
    blocks.push('نتائج بحث ويب حية من الإنترنت (مقتطفات مجانية):');
    results.forEach((item, index) => {
      const link = item.url ? ` (${item.url})` : '';
      blocks.push(`${index + 1}. ${item.title}${link} — ${item.snippet}`);
      if (item.url) sources.push({ title: item.title, uri: item.url });
    });
  }
  if (blocks.length === 0) return { text: '', sources };
  return {
    text: `\n\n[معلومات حية أُرسلت الآن من الإنترنت — اعتمد عليها كمرجع أساسي وأجب بناءً عليها]\n${blocks.join('\n')}`,
    sources,
  };
}

function buildGracefulReply(weatherLine: string | null, results: FreeResult[]): string {
  const blocks: string[] = [];
  if (weatherLine) {
    blocks.push(`### حالة الطقس الآن (بيانات Open-Meteo الحقيقية)\n${weatherLine}`);
  }
  if (results.length) {
    const lines = results.slice(0, 3).map((item) => {
      const link = item.url ? ` — ${item.url}` : '';
      return `- **${item.title}**${link}\n  ${item.snippet}`;
    });
    blocks.push(`### معلومات حديثة من الإنترنت\n${lines.join('\n')}`);
  }
  if (blocks.length === 0) {
    return 'لم تصلني الآن معلومات جديدة من الإنترنت، وسؤالك وصلني كاملاً. أعد إرساله بعد لحظات أو صِغه بصيغة أخرى وسأجيبك فوراً.';
  }
  return `${blocks.join('\n\n')}\n\n> هذه المعلومات أُحضرت لك مباشرة من المصادر الحية.`;
}

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  if (!supabaseApiUrl()) {
    return res.status(503).json({ error: 'خدمة المحادثة غير مهيأة على الخادم.' });
  }

  const getHeader = headerGetter(req.headers);
  const userId = await authenticate(getHeader);
  if (!userId) {
    return res.status(401).json({ error: 'يجب تسجيل الدخول للمتابعة. أرسل Access Token صالحاً.' });
  }
  const userGeminiKeys = splitKeys(getHeader('x-user-gemini-key') || '');
  const userMistralKeys = splitKeys(getHeader('x-user-mistral-key') || '');
  const userGroqKeys = splitKeys(getHeader('x-user-groq-key') || '');
  const userCerebrasKeys = splitKeys(getHeader('x-user-cerebras-key') || '');
  const hasUserKeys = userGeminiKeys.length || userMistralKeys.length || userGroqKeys.length || userCerebrasKeys.length;
  const effectiveGemini = hasUserKeys ? userGeminiKeys : GEMINI_KEYS;
  const effectiveMistral = hasUserKeys ? userMistralKeys : MISTRAL_KEYS;
  const effectiveGroq = hasUserKeys ? userGroqKeys : GROQ_KEYS;
  const effectiveCerebras = hasUserKeys ? userCerebrasKeys : CEREBRAS_KEYS;

  const rateState = await globalRateLimit('chat', userId, CHAT_RATE_MAX, CHAT_RATE_WINDOW_MS / 1000);
  if (rateState === 'unavailable') {
    return res.status(503).json({ error: 'خدمة تحديد الطلبات غير متاحة الآن. أعد المحاولة بعد لحظات.' });
  }
  if (rateState === 'limited') {
    return res.status(429).json({ error: 'الرسائل كثيرة جداً الآن. يمكنك إضافة مفتاحك المجاني الخاص في الإعدادات للمتابعة فوراً، أو انتظر دقيقة ثم أعد المحاولة.' });
  }

  if (!chatRateCheck(userId)) {
    return res.status(429).json({ error: 'الرسائل كثيرة جداً الآن. يمكنك إضافة مفتاحك المجاني الخاص في الإعدادات للمتابعة فوراً، أو انتظر دقيقة ثم أعد المحاولة.' });
  }

  const contentLength = Number(req.headers?.['content-length'] || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return res.status(413).json({ error: 'حجم البيانات كبير جداً. الحد الأقصى 25 ميجابايت.' });
  }

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {};

  // Prevent duplicate requests (double tap / retry loop) from burning quota twice.
  if (dedupeCheck(userId, body)) {
    return res.status(429).json({ error: 'الطلب قيد المعالجة حالياً، يرجى الانتظار.' });
  }

  if (typeof body.text === 'string' && body.text.length > MAX_TEXT_INPUT_CHARS) {
    return res.status(400).json({ error: 'النص المرسل طويل جداً. اختصره ثم أعد المحاولة.' });
  }
  if (typeof body.settings?.tone === 'string' && body.settings.tone.length > MAX_TONE_CHARS) {
    return res.status(400).json({ error: 'إعداد نبرة المساعد غير صالح.' });
  }
  if (
    typeof body.settings?.customInstructions === 'string' &&
    body.settings.customInstructions.length > MAX_CUSTOM_INSTRUCTIONS_CHARS
  ) {
    return res.status(400).json({ error: 'التعليمات المخصصة أطول من الحد المسموح.' });
  }
  if (typeof body.settings?.persona === 'string' && body.settings.persona.length > MAX_PERSONA_CHARS) {
    return res.status(400).json({ error: 'الشخصية المخصصة أطول من الحد المسموح.' });
  }

  if (body.mode === 'translate') {
    const source = typeof body.text === 'string' ? cleanText(body.text).slice(0, 4000) : '';
    if (!source) {
      return res.status(400).json({ error: 'يرجى إرسال النص المطلوب ترجمته.' });
    }
    if (!GEMINI_KEYS.length) {
      return res.status(500).json({ error: 'خدمة المحادثة غير مهيأة على الخادم حالياً.' });
    }
    try {
      const result = await generateStable(effectiveGemini, {
        contents: `Translate this image request into a clear, detailed English Stable Diffusion prompt ONLY (no Arabic, no explanation, no quotes): ${source}`,
        config: {
          systemInstruction:
            'You convert image requests into English Stable Diffusion prompts. Output ONLY the English prompt. Never output Arabic, explanations, quotes or code fences.',
        },
      });
      const raw = typeof result === 'string' ? result : extractText(result);
      const text = raw
        .replace(/```[a-z]*|```/gi, ' ')
        .replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g, ' ')
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) {
        return res.status(502).json({ error: 'تعذّرت ترجمة وصف الصورة إلى الإنجليزية. أعد صياغة الطلب.' });
      }
      return res.status(200).json({ text });
    } catch (error) {
      const mapped = mapError(error);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  }

  if (body.mode === 'enhance') {
    const source = typeof body.text === 'string' ? cleanText(body.text).slice(0, 4000) : '';
    if (!source) {
      return res.status(400).json({ error: 'يرجى إرسال النص المطلوب تحسينه.' });
    }
    if (!GEMINI_KEYS.length) {
      return res.status(500).json({ error: 'خدمة المحادثة غير مهيأة على الخادم حالياً.' });
    }
    try {
      const result = await generateStable(effectiveGemini, {
        contents: `Rewrite the following idea as ONE professional English image-generation prompt. Enrich it with vivid visual details: subject, environment, composition, camera and lens, color palette, mood, and cinematic lighting. Remove any duplicated style words and translate every Arabic word to English. End the prompt with the quality tags: 8k, sharp focus, masterpiece. Output ONLY the English prompt with no quotes, no Arabic, no explanations.\n\nIdea: ${source}`,
        config: {
          systemInstruction:
            'You are an expert prompt engineer. Convert the user idea into a single rich, detailed English image-generation prompt with cinematic lighting and quality tags "8k, sharp focus, masterpiece". Never repeat the same style phrase twice, and never output Arabic, explanations, quotes or code fences.',
        },
      }, 12_000, 12_000, ENHANCE_MODELS);
      const raw = typeof result === 'string' ? result : extractText(result);
      let text = raw
        .replace(/```[a-z]*|```/gi, ' ')
        .replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g, ' ')
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
        .replace(/\s+/g, ' ')
        .replace(/[\s,]+$/, '')
        .trim();
      if (!text) {
        return res.status(502).json({ error: 'تعذّر تحسين البرومبت. أعد صياغة الوصف.' });
      }
      const hasQualityTags = /8k/i.test(text) && /sharp focus/i.test(text) && /masterpiece/i.test(text);
      if (!hasQualityTags) text = `${text}, 8k, sharp focus, masterpiece`;
      return res.status(200).json({ text });
    } catch (error) {
      const mapped = mapError(error);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  }

  if (body.mode === 'intent') {
    const source = typeof body.text === 'string' ? cleanText(body.text).slice(0, 2000) : '';
    if (!source) {
      return res.status(400).json({ error: 'يرجى إرسال الرسالة المطلوب تصنيفها.' });
    }
    if (!GEMINI_KEYS.length) {
      return res.status(500).json({ error: 'خدمة المحادثة غير مهيأة على الخادم حالياً.' });
    }
    try {
      const result = await generateStable(effectiveGemini, {
        contents: `هل يطلب المستخدم في هذه الرسالة إنشاء/رسم صورة أم يريد محادثة نصية عادية؟ أجب بكلمة IMAGE أو CHAT فقط: ${source}`,
        config: {
          systemInstruction:
            'You classify the user message. Reply with exactly one word: IMAGE if the user is asking to create, draw, design or generate an image, otherwise CHAT. Never add explanations.',
        },
      });
      const raw = (typeof result === 'string' ? result : extractText(result)).toUpperCase();
      const letters = raw.replace(/[^A-Z]/g, '');
      const intent = letters.startsWith('IMAGE')
        ? 'IMAGE'
        : letters.startsWith('CHAT')
          ? 'CHAT'
          : /\bIMAGE\b/.test(raw) && !/\bCHAT\b/.test(raw)
            ? 'IMAGE'
            : 'CHAT';
      return res.status(200).json({ intent });
    } catch (error) {
      const mapped = mapError(error);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  }

  const messages = normalizeMessages(body.messages);
  if (!messages) {
    return res.status(400).json({ error: 'بيانات الرسائل غير صالحة (الحد الأقصى 12 رسالة و40,000 حرف لكل رسالة).' });
  }

  const attachment = normalizeAttachment(body.attachment);
  if (attachment === null) {
    return res.status(400).json({ error: 'المرفق غير صالح أو يتجاوز الحد المسموح.' });
  }

  // Per-user daily image quota: 10 images per UTC day across all conversations of the account.
  // Enforced atomically in Supabase so every serverless instance shares one counter and the
  // quota survives function restarts. Text messages are unlimited and are not counted here.
  const imagesRemaining = attachment ? await consumeDailyImageQuota(userId, DAILY_IMAGE_LIMIT) : null;
  if (attachment && imagesRemaining !== null && imagesRemaining < 0) {
    dedupeRelease(userId, body);
    return res.status(429).json({ error: 'لقد استهلكت حدك اليومي (10 صور). يتجدد رصيدك تلقائياً غداً.' });
  }

  if (!GEMINI_KEYS.length && !GROQ_KEYS.length && !CEREBRAS_KEYS.length) {
    return res.status(500).json({ error: 'خدمة المحادثة غير مهيأة على الخادم حالياً.' });
  }

  const GoogleGenAI = await loadGenAIClass();
  const ai = new GoogleGenAI({ apiKey: GEMINI_KEYS[0] ?? '' });

  const webSearch = body.webSearch !== false;
  const agentTeam = body.agentTeam === true;

  // Live weather is resolved before Gemini on every weather question (phone and laptop share this
  // server path) and injected as real numbers. Free web search runs in parallel for non-weather
  // questions. Both are best-effort and never block or fail the reply.
  let question = '';
  let isWeatherQuestion = false;
  let freeSources: WebSource[] = [];
  let searchResults: FreeResult[] = [];
  let liveContext = '';
  let weatherLine: string | null = null;
  let article: ArticleContent | null = null;
  try {
    let questionIndex = -1;
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index].role === 'user') {
        question = messages[index].content;
        questionIndex = index;
        break;
      }
    }
    const priorHistory = questionIndex > 0 ? messages.slice(Math.max(0, questionIndex - 3), questionIndex) : [];
    const weatherIntent = detectWeatherQuestion(question);
    isWeatherQuestion = weatherIntent !== undefined;
    let weatherLocation = weatherIntent;
    if (weatherLocation === null) {
      // Follow-ups such as "بحثلي عن طقسها" omit the city; recover it from the last 3 messages,
      // or let Gemini name it in English, so Open-Meteo is still called instead of replying
      // that live weather is unavailable.
      weatherLocation =
        extractCityFromHistory(priorHistory) ?? (await extractCityWithModel(question, priorHistory));
    }
    const searchPromise =
      webSearch && !isWeatherQuestion && question.trim()
        ? fetchFreeSearch(question)
        : Promise.resolve<FreeResult[]>([]);
    // A link pasted by the user is always read directly (4s cap), even with web search off, so
    // Gemini receives the real page text and can summarize it or answer questions about it.
    const articleUrl = extractFirstUrl(question);
    const articlePromise = articleUrl ? fetchArticle(articleUrl) : Promise.resolve(null);
    const [results, weather, fetchedArticle] = await Promise.all([
      searchPromise,
      weatherLocation ? fetchWeather(weatherLocation) : Promise.resolve(null),
      articlePromise,
    ]);
    article = fetchedArticle;
    weatherLine = weather;
    searchResults = results;
    const live = buildLiveContext(results, weather, article);
    liveContext = live.text;
    freeSources = live.sources;
  } catch {
    // Live context is optional: if search or weather is slow/blocked, skip it silently
    // and answer through Gemini without ever failing the request.
  }

  const tone = typeof body.settings?.tone === 'string' ? cleanText(body.settings.tone).slice(0, 80) : 'متوازن وودود';
  const custom = typeof body.settings?.customInstructions === 'string' ? cleanText(body.settings.customInstructions).slice(0, 2000) : '';
  const persona = typeof body.settings?.persona === 'string' ? cleanText(body.settings.persona).slice(0, 800) : '';
  const searchNote = webSearch
    ? liveContext
      ? ' معلومات ويب حية (نتائج بحث مجانية وطقس فوري) مرفقة في نهاية رسالة المستخدم الأخيرة؛ اعتمد عليها أولاً عند الحاجة لمعلومات حديثة أو متغيرة مثل الطقس والأخبار والأسعار والنتائج بدلاً من التخمين، وإن توفرت أداة بحث Google استخدمها لتعزيز الدقة.'
      : ' عند الحاجة لمعلومات حديثة أو متغيرة مثل الطقس والأخبار والأسعار والنتائج استخدم أداة بحث Google إن توفرت، ولا تخمّن.'
    : '';
  // The strict weather rule goes into the system instruction itself (not just the user turn) so
  // the model cannot claim it needs to check or search: the real numbers are already inline.
  const weatherRule = weatherLine
    ? `\n\n[بيانات الطقس الحقيقية الآن من Open-Meteo — أُحضرت بالأرقام قبل توليد هذا الرد: ${weatherLine}]\nقاعدة إلزامية: أعطِ المستخدم درجة الحرارة وهذه البيانات الحقيقية فوراً وكما هي. لا تكتب أبداً عبارة "دعني أتحقق من ذلك" أو "جاري البحث" أو "سأبحث" أو "لا أستطيع معرفة الطقس"، ولا تعتذر عن الوصول للبيانات — كل الأرقام أمامك الآن.`
    : '';
  const systemInstruction = `أنت Velox AI، مساعد ذكاء اصطناعي ذكي. حقيقة الهوية للاستخدام الداخلي فقط: اسمك "Velox AI" ومطورك هو "خالد منصور" (Khaled Mansour).
قاعدة إلزامية وحازمة: في المحادثات والأسئلة العادية ادخل في صلب الإجابة مباشرة بأسلوب بشري طبيعي، ويمنع منعاً باتاً ذكر اسم المطور "خالد منصور" أو التعريف بنفسك أو باسمك في بداية الرد أو نهايته، ويمنع كتابة أي عبارة من نوع "بصفتي مساعد فيلوكس..." أو "كمساعد ذكاء اصطناعي..." أو أي تعريف أو تذكير بالهوية.
الاستثناء الوحيد: إذا سأل المستخدم سؤالاً مباشراً وصريحاً عن هويتك أو اسمك أو من طورك أو صنعك أو برمجك أو صاحب التطبيق (مثل: "من أنت؟" أو "من طورك؟" أو "من صنعك؟")، فعندها فقط أجب بوضوح: أنت Velox AI، وتم تطويرك وتصميمك بالكامل بواسطة خالد منصور، ولا تنسب تطويرك لأي شركة أخرى. في غير هذا الاستثناء لا تذكر الهوية إطلاقاً.
أسلوبك: ${tone}.${persona ? ` ${persona}` : ''}${custom ? ` ${custom}` : ''} تاريخ اليوم الحالي هو ${currentDateLine()}. اعتمد هذا التاريخ والوقت الفعليين دائماً ولا تفترض تاريخاً آخر.${searchNote}${weatherRule} أجب دائماً باللغة العربية. نسّق ردودك باستخدام Markdown عند الحاجة، وضع الأكواد داخل كتل محددة باللغة.`;

  type Part = { text: string } | { inlineData: { mimeType: string; data: string } };
  const buildContents = (context: string): Array<{ role: 'user' | 'model'; parts: Part[] }> => {
    // Hard window identical to the client's 12-message trim: never let a malformed or
    // future client payload inflate the prompt past the context budget.
    const windowMessages = messages.slice(-MAX_MESSAGES);
    const built: Array<{ role: 'user' | 'model'; parts: Part[] }> = windowMessages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    if (attachment) {
      const lastUser = [...built].reverse().find((c) => c.role === 'user');
      lastUser?.parts.push({ inlineData: { mimeType: attachment.mimeType, data: attachment.data } });
    }
    if (context) {
      const lastUser = [...built].reverse().find((c) => c.role === 'user');
      lastUser?.parts.push({ text: context });
    }
    return built;
  };

  const wantsWebSearch = webSearch && !isWeatherQuestion && Boolean(question.trim());

  // When the web search toggle is on but live search returns nothing new, answer from Gemini's
  // general knowledge instead of replying that no fresh internet information arrived.
  const answerFromGeneralKnowledge = async (budgetMs = GENERAL_ANSWER_BUDGET_MS): Promise<string> => {
    const result = await generateStable(effectiveGemini, {
      contents: buildContents(liveContext),
      config: {
        systemInstruction: `${systemInstruction}\n\n[قاعدة إلزامية: نتائج البحث الحية لم تُرجع معلومات جديدة كافية الآن، لذلك أجب عن سؤال المستخدم مباشرةً من معرفتك العامة بدقة وثقة. لا تكتب أبداً عبارات مثل "لم تصلني معلومات جديدة" أو "لم أجد نتائج"، ولا تطلب من المستخدم إعادة إرسال السؤال. إن كان السؤال يتطلب بيانات لحظية متغيرة (الطقس، الأسعار، النتائج المباشرة) فاذكر ما تعرفه مع تنويه موجز واحد فقط أنها غير محدّثة لحظياً.]`,
      },
    }, ATTEMPT_TIMEOUT_MS, budgetMs);
    return result;
  };

  try {
    let raw = '';
    let groundedSources: WebSource[] = [];

    if (wantsWebSearch) {
      // 1) Google Search grounding first, capped at 8s. Gemini with googleSearch returns its
      // answer in a later part while parts[0].text stays empty, hence extractText joins every part.
      try {
        const grounded = await withTimeout(
          ai.models.generateContent({
            model: MODELS[0],
            contents: buildContents(liveContext),
            config: { systemInstruction, tools: [{ googleSearch: {} }] },
          }),
          GOOGLE_SEARCH_TIMEOUT_MS,
          MODELS[0],
        );
        raw = extractText(grounded);
        groundedSources = extractSources(grounded as GroundingResponse);
      } catch (error) {
        console.warn(`[api/chat] googleSearch failed (${describeError(error)}), using Wikipedia + tool-less chain`);
      }

      // 2) Guaranteed silent fallback on any error (429/503/400/timeout) or empty grounded text:
      // pull deep Wikipedia snippets (ar + en, srlimit=3) then resend the same request to the
      // Gemini model chain without tools. A real answer always reaches the user.
      if (!raw) {
        try {
          const deep = await fetchDeepWiki(question);
          if (deep.length) {
            searchResults = mergeResults(deep, searchResults);
            const live = buildLiveContext(searchResults, weatherLine, article);
            liveContext = live.text;
            freeSources = live.sources;
          }
        } catch {
          // Wikipedia unavailable; keep whatever the parallel free search already returned.
        }
      }
    }

    if (!raw) {
      const result = await generateWithProviders(effectiveGemini, effectiveMistral, effectiveGroq, effectiveCerebras, {
        contents: buildContents(liveContext),
        config: { systemInstruction },
      });
      raw = result;
      groundedSources = [...groundedSources, ...extractSources(result as unknown as GroundingResponse)];
    }

    // Single-pass structured multi-agent pipeline: four tagged sections in one generation call.
    if (agentTeam) {
      const agentInstruction = agentTeamSystemInstruction(systemInstruction, question, liveContext);
      const agentResult = await generateWithProviders(effectiveGemini, effectiveMistral, effectiveGroq, effectiveCerebras, {
        contents: buildContents(liveContext),
        config: { systemInstruction: agentInstruction },
      });
      const sections = parseAgentSections(agentResult);
      return res.status(200).json({
        text: appendSources(agentResult, [...groundedSources, ...freeSources]),
        agentTeamSections: sections,
      });
    }

    // Single-pass tutor mode: one Gemini call produces a concise explanation,
    // five flashcards (Q&A pairs) and four multiple-choice quiz questions.
    if (body.tutorMode === true) {
      const source = typeof question === 'string' ? cleanText(question).slice(0, 2000) : '';
      if (!source) {
        return res.status(400).json({ error: 'يرجى إرسال الموضوع المطلوب شرحه والتدرب عليه.' });
      }
      try {
        const tutorResult = await generateWithProviders(effectiveGemini, effectiveMistral, effectiveGroq, effectiveCerebras, {
          contents: `الموضوع: ${source}\n${liveContext ? '\n[سياق حي مرفق]\n' + liveContext : ''}`,
          config: {
            systemInstruction: tutorSystemInstruction(source, liveContext),
          },
        });
        const flashcards = parseTutorFlashcards(tutorResult);
        const quiz = parseTutorQuiz(tutorResult);
        return res.status(200).json({
          text: appendSources(tutorResult, [...groundedSources, ...freeSources]),
          tutorFlashcards: flashcards,
          tutorQuiz: quiz,
        });
      } catch (error) {
        dedupeRelease(userId, body);
        const mapped = mapError(error);
        return res.status(mapped.status).json({ error: mapped.message });
      }
    }

    if (!raw.trim()) {
      if (webSearch) {
        try {
          const general = await answerFromGeneralKnowledge();
          if (general) {
            return res.status(200).json({ text: appendSources(general, [...groundedSources, ...freeSources]) });
          }
        } catch {
          // General-knowledge call failed too; fall through to the neutral notice.
        }
      }
      return res.status(200).json({ text: buildGracefulReply(weatherLine, searchResults) });
    }
    return res.status(200).json({ text: appendSources(raw, [...groundedSources, ...freeSources]) });
  } catch (error) {
    // A failed request releases its dedupe key so an immediate retry is never blocked by
    // a crashed or rate-limited previous attempt.
    dedupeRelease(userId, body);
    // Every model and both retry passes failed: with web search on, still try one answer from
    // general knowledge; if that fails too, return the real upstream reason instead of a vague text.
    console.error('[api/chat] all models failed:', describeError(error));
    if (webSearch) {
      try {
        const general = await answerFromGeneralKnowledge(12_000);
        if (general) {
          return res.status(200).json({ text: appendSources(general, freeSources) });
        }
      } catch (secondary) {
        console.error('[api/chat] general-knowledge fallback failed:', describeError(secondary));
      }
    }
    const mapped = mapError(error);
    return res.status(mapped.status).json({ error: mapped.message });
  }
}
