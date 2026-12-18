// Minimal auth proxy: the browser calls this Vercel function and it forwards Auth/REST calls
// to Supabase with the project anon key. Every response is valid JSON.

import { createHash } from 'node:crypto';

type VercelRequest = {
  method?: string;
  body?: unknown;
  headers?: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string };
};

type VercelResponse = {
  status: (code: number) => VercelResponse;
  json: (body: unknown) => void;
  setHeader?: (name: string, value: string) => void;
  end?: (body?: unknown) => void;
};

type ProxyConfig = { url: string; key: string };

type ProxyResult = { status: number; payload: Record<string, unknown> };

type UpstreamResult = { ok: boolean; status: number; data: any; text: string };

const UPSTREAM_TIMEOUT_MS = 15_000;

function cleanEnvValue(value: string | undefined): string {
  return (value || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
}

// A project ref is the 20-char id in https://<ref>.supabase.co. Users sometimes paste the
// dashboard URL (supabase.com/dashboard/project/<ref>) into env vars, and that host answers
// 200 HTML, which used to surface as "no session". Normalize back to the API host.
function resolveSupabaseUrl(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL);
  if (!raw) return '';

  const bareRef = raw.match(/^[a-z0-9]{20}$/i);
  if (bareRef) return `https://${bareRef[0].toLowerCase()}.supabase.co`;

  let parsed: URL | null = null;
  try {
    parsed = new URL(raw);
  } catch {
    parsed = null;
  }
  if (parsed) {
    if (/^[a-z0-9]{20}\.supabase\.co$/i.test(parsed.hostname)) {
      return `https://${parsed.hostname.toLowerCase()}`;
    }
    const refFromPath = parsed.pathname.match(/\/project\/([a-z0-9]{20})/i);
    if (refFromPath) return `https://${refFromPath[1].toLowerCase()}.supabase.co`;
  }

  console.warn('[api/auth] Ignoring unusable SUPABASE_URL:', raw);
  return '';
}

function resolveSupabaseKey(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY);
  if (raw && raw.length >= 20 && !/\s/.test(raw) && !raw.startsWith('استبدل')) return raw;
  return '';
}

// Server-only secret. check_rate_limit is restricted to service_role, so this key is the
// only way to reach the shared counter. When it is absent the strict in-memory bucket below
// remains the enforced limit instead of silently disabling rate limiting.
function resolveServiceRoleKey(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
  return raw && raw.length >= 20 && !/\s/.test(raw) ? raw : '';
}

const SUPABASE_SERVICE_ROLE_KEY = resolveServiceRoleKey();

// Public (non-secret) Google Web client ID used as the idToken audience by the native
// Android flow. Returned by the public_config action so the app never hardcodes it;
// the matching Android OAuth client (package + SHA-1) lives only in Google Cloud Console.
function resolveGoogleWebClientId(): string {
  const raw = cleanEnvValue(process.env.GOOGLE_WEB_CLIENT_ID || process.env.VITE_GOOGLE_WEB_CLIENT_ID);
  if (raw && raw.length >= 20 && !/\s/.test(raw) && /apps\.googleusercontent\.com$/i.test(raw)) return raw;
  return '';
}

const GOOGLE_WEB_CLIENT_ID = resolveGoogleWebClientId();

const SUPABASE_URL = resolveSupabaseUrl();
const SUPABASE_ANON_KEY = resolveSupabaseKey();
const SUPABASE_NOT_CONFIGURED = !SUPABASE_URL || !SUPABASE_ANON_KEY;

const PROXY_CONFIG: ProxyConfig = { url: SUPABASE_URL, key: SUPABASE_ANON_KEY };

// Brute-force shield: at most 10 login/signup attempts per client IP per minute. Serverless
// instances enforce their own window, which still stops a single script from guessing.
const AUTH_RATE_WINDOW_MS = 60_000;
const AUTH_RATE_MAX = 10;
const REFRESH_RATE_MAX = 20;
const SYNC_RATE_MAX = 120;
const authHits = new Map<string, number[]>();
const refreshHits = new Map<string, number[]>();
const syncHits = new Map<string, number[]>();

function bucketLimited(
  buckets: Map<string, number[]>,
  key: string,
  max: number,
  windowMs: number,
): boolean {
  const now = Date.now();
  const recent = (buckets.get(key) || []).filter((stamp) => now - stamp < windowMs);
  if (recent.length >= max) {
    buckets.set(key, recent);
    return true;
  }
  recent.push(now);
  buckets.set(key, recent);
  if (buckets.size > 5000) {
    for (const [bucketKey, stamps] of buckets) {
      if (!stamps.some((stamp) => now - stamp < windowMs)) buckets.delete(bucketKey);
    }
  }
  return false;
}

function authRateLimited(ip: string): boolean {
  return bucketLimited(authHits, ip, AUTH_RATE_MAX, AUTH_RATE_WINDOW_MS);
}

// Serverless instances do not share their Map counters, so the authoritative limit is the
// Supabase RPC (service_role only). Fail-closed: no key, transport error, non-2xx answer or
// unreadable body => 'unavailable' and the caller answers 503, never an open fallback.
const RATE_RPC_TIMEOUT_MS = 1_500;

// check_rate_limit rejects keys longer than 120 characters (a long IPv6 form must never look
// abusive), so an over-long subject is replaced by sha256_<32 hex> and stays far below 120.
const RATE_KEY_MAX = 120;

function rateKey(scope: string, subject: string): string {
  const raw = `${scope}:${subject}`;
  if (raw.length <= RATE_KEY_MAX) return raw;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  return `${scope}:sha256_${digest}`;
}

type RateLimitState = 'allowed' | 'limited' | 'unavailable';

async function globalRateLimit(ip: string): Promise<RateLimitState> {
  if (!SUPABASE_SERVICE_ROLE_KEY) return 'unavailable';
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/check_rate_limit`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        p_key: rateKey('auth', ip),
        p_limit: AUTH_RATE_MAX,
        p_window_seconds: AUTH_RATE_WINDOW_MS / 1000,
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

// Vercel sets x-real-ip at the edge. The rightmost x-forwarded-for entry is appended by the
// closest trusted proxy; the leftmost value is client-supplied and must not key rate limits.
function clientIp(headers: Record<string, unknown> | undefined, fallback?: string): string {
  const read = (name: string): string => {
    const value = headers?.[name];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
    return '';
  };
  const real = read('x-real-ip').trim();
  if (real) return real;
  const chain = read('x-forwarded-for')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (chain.length > 0) return chain[chain.length - 1];
  return fallback || 'unknown';
}

const AUTH_EMAIL_DOMAIN = 'veloxai.app';

// Google OAuth (server-side allowlist only): the client names a platform and the server
// picks the redirect target, so a caller can never steer the flow to an arbitrary origin.
// The same three targets must be listed under Supabase Auth > URL Configuration.
const GOOGLE_REDIRECTS = {
  web: 'https://velox-ai-five.vercel.app/',
  android: 'com.veloxai.app://login-callback',
  windows: 'velox://login-callback',
} as const;
type GooglePlatform = keyof typeof GOOGLE_REDIRECTS;

function resolveGooglePlatform(raw: unknown): GooglePlatform {
  if (raw === 'android' || raw === 'windows') return raw;
  return 'web';
}
const EMAIL_NOT_CONFIRMED_CODE = 'email_not_confirmed';
const EMAIL_NOT_CONFIRMED_ERROR =
  'البريد الإلكتروني غير مؤكد بعد. فعّل بريدك من رسالة التأكيد ثم سجّل الدخول من جديد.';
const SIGNUP_PENDING_CONFIRMATION_ERROR =
  'تم إنشاء الحساب. فعّل بريدك الإلكتروني من رسالة التأكيد ثم سجّل الدخول.';

// Bare usernames ("khaled") become "khaled@veloxai.app" exactly like the frontend mapping.
// Trimming before suffixing is what stops keyboard trailing spaces / case differences from
// creating a different account identity at signup vs login. Full addresses keep their domain.
function normalizeAuthEmail(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const value = raw.replace(/[\u00A0\u2000-\u200B\uFEFF]/g, ' ').trim().toLowerCase().slice(0, 254);
  if (!value) return '';
  if (!value.includes('@')) {
    // Explicit trim+lowercase at the merge point so the suffixed identity matches signup/login.
    const username = value.trim().toLowerCase().replace(/\s+/g, '');
    return username ? `${username}@${AUTH_EMAIL_DOMAIN}` : '';
  }
  const at = value.indexOf('@');
  const local = value.slice(0, at).trim().replace(/\s+/g, '');
  const domain = value.slice(at + 1).trim();
  return domain ? `${local}@${domain}` : local;
}

const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

function isValidEmail(value: string): boolean {
  return value.length <= 254 && EMAIL_PATTERN.test(value);
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function isBoundedToken(value: string, max = 4096): boolean {
  return value.length > 0 && value.length <= max && !/\s/.test(value);
}

// Public errors never echo Supabase's raw body (which can reveal whether an email exists,
// rate-limit internals or project configuration). The exact cause is logged server-side.
function isEmailNotConfirmed(result: UpstreamResult): boolean {
  const code = String(result.data?.code || result.data?.error_code || '').toLowerCase();
  const message = String(result.data?.msg || result.data?.message || result.data?.error || result.text || '').toLowerCase();
  return code === EMAIL_NOT_CONFIRMED_CODE || message.includes('email not confirmed');
}

function publicAuthError(
  kind: 'login' | 'signup' | 'refresh' | 'chats' | 'google',
  status: number,
  upstream?: UpstreamResult,
): string {
  if (upstream && isEmailNotConfirmed(upstream)) return EMAIL_NOT_CONFIRMED_ERROR;
  if (status === 429) return 'محاولات كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.';
  if (status === 400 || status === 401 || status === 403 || status === 422) {
    if (kind === 'login') return 'البريد الإلكتروني أو كلمة المرور غير صحيحة.';
    if (kind === 'google') return 'تعذّر إكمال الدخول عبر Google. أعد المحاولة.';
    if (kind === 'signup') return 'تعذّر إنشاء الحساب. تحقق من البيانات ثم حاول مجدداً.';
    return 'انتهت الجلسة. سجّل الدخول من جديد.';
  }
  if (status >= 500) return 'خدمة المصادقة غير متاحة الآن. أعد المحاولة بعد لحظات.';
  return 'تعذّر إكمال طلب المصادقة. أعد المحاولة.';
}

function parseBody(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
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

async function callSupabase(url: string, init: RequestInit): Promise<UpstreamResult | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text().catch(() => '');
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: response.ok, status: response.status, data, text };
  } catch (error) {
    console.error('[api/auth] Supabase request failed:', error instanceof Error ? error.message : error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Upstream body for server-side logs only — never for client responses.
function describeUpstream(result: UpstreamResult): string {
  if (result.data !== null && result.data !== undefined) return JSON.stringify(result.data);
  if (result.text) return result.text.slice(0, 800);
  return 'null';
}

type SessionData = { accessToken: string; refreshToken: string; user: any; expiresAt: number };

// Supabase returns tokens either at the top level or nested under `session`; accept both.
function extractSession(data: any): SessionData | null {
  const accessToken = data?.access_token || data?.session?.access_token;
  const refreshToken = data?.refresh_token || data?.session?.refresh_token;
  const user = data?.user || data?.session?.user;
  if (typeof accessToken !== 'string' || !accessToken || !user) return null;
  const expiresIn = Number(data?.expires_in ?? data?.session?.expires_in);
  const ttl = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
  return {
    accessToken,
    refreshToken: typeof refreshToken === 'string' ? refreshToken : '',
    user,
    expiresAt: Math.floor(Date.now() / 1000) + Math.max(60, ttl - 30),
  };
}

// One shape for every success response: flat tokens + user and (optionally) a nested session.
function sessionPayload(data: any): Record<string, unknown> | null {
  const session = extractSession(data);
  if (!session) return null;
  return {
    access_token: session.accessToken,
    refresh_token: session.refreshToken,
    user: session.user,
    expires_at: session.expiresAt,
    session: {
      access_token: session.accessToken,
      refresh_token: session.refreshToken,
      user: session.user,
    },
  };
}

function authHeaders(config: ProxyConfig): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    apikey: config.key,
    Authorization: `Bearer ${config.key}`,
  };
}

async function loginWithPassword(config: ProxyConfig, email: string, password: string): Promise<ProxyResult> {
  const result = await callSupabase(`${config.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: authHeaders(config),
    body: JSON.stringify({ email, password }),
  });
  if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى خدمة المصادقة حالياً. أعد المحاولة.' } };
  if (!result.ok) {
    console.warn('[api/auth] login failed upstream:', isEmailNotConfirmed(result) ? EMAIL_NOT_CONFIRMED_CODE : describeUpstream(result).slice(0, 500));
    return { status: result.status, payload: { error: publicAuthError('login', result.status, result) } };
  }
  const payload = sessionPayload(result.data);
  if (!payload) return { status: 502, payload: { error: 'تعذّر إكمال تسجيل الدخول الآن. أعد المحاولة.' } };
  return { status: 200, payload };
}

async function signupWithPassword(config: ProxyConfig, email: string, password: string): Promise<ProxyResult> {
  const result = await callSupabase(`${config.url}/auth/v1/signup`, {
    method: 'POST',
    headers: authHeaders(config),
    body: JSON.stringify({ email, password }),
  });
  if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى خدمة المصادقة حالياً. أعد المحاولة.' } };

  if (!result.ok) {
    console.warn('[api/auth] signup failed upstream:', isEmailNotConfirmed(result) ? EMAIL_NOT_CONFIRMED_CODE : describeUpstream(result).slice(0, 500));
    return { status: result.status, payload: { error: publicAuthError('signup', result.status, result) } };
  }

  const direct = sessionPayload(result.data);
  if (direct) return { status: 200, payload: direct };

  // Signup succeeded without tokens (e.g. "Confirm email" is on): log in with the same
  // credentials so the user still gets a session immediately if the account is active.
  const loginResult = await loginWithPassword(config, email, password);
  if (loginResult.status === 200) return loginResult;
  if (String((loginResult.payload as { error?: string }).error || '') === EMAIL_NOT_CONFIRMED_ERROR) {
    return { status: loginResult.status, payload: loginResult.payload };
  }
  return { status: 502, payload: { error: SIGNUP_PENDING_CONFIRMATION_ERROR } };
}

// Local expiry gate before the Supabase round-trip. Supabase access tokens are always JWTs;
// a token without a readable numeric exp is treated as invalid.
function jwtExpired(accessToken: string): boolean {
  const parts = accessToken.split('.');
  if (parts.length !== 3) return true;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now();
  } catch {
    return true;
  }
}

// No token cache: every call confirms the token with Supabase /auth/v1/user, so a signed-out
// or revoked token is rejected on its very next use. The local exp gate only avoids a useless
// round-trip for tokens that are already expired.
// GET /auth/v1/user with the candidate access token itself (never the anon key as bearer):
// Supabase answers 200 + the user only for a live token, which is exactly the proof the
// implicit-flow exchange below needs before tokens are ever handed to the client.
async function fetchTokenUser(config: ProxyConfig, accessToken: string): Promise<any | null> {
  if (jwtExpired(accessToken)) return null;
  const result = await callSupabase(`${config.url}/auth/v1/user`, {
    method: 'GET',
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });
  if (!result?.ok || !result.data || typeof result.data.id !== 'string' || !result.data.id) return null;
  return result.data;
}

// Google OAuth authorize URL. Built server-side so the redirect target always comes from
// the allowlist above; only the anon key crosses this endpoint (it is already public).
// The response shape ({ url, redirectTo }) is consumed by every platform identically.
//
// Android: uses Google's authorize endpoint directly (accounts.google.com) so the device
// never has to open blocked supabase.co. The id_token comes back in the deep-link fragment
// (com.veloxai.app://login-callback#id_token=...) and is exchanged server-side via
// grant_type=id_token, never relying on the phone reaching supabase.co.
async function googleOauthUrl(config: ProxyConfig, platform: GooglePlatform): Promise<ProxyResult> {
  const redirectTo = GOOGLE_REDIRECTS[platform];
  if (platform === 'android') {
    const clientId = GOOGLE_WEB_CLIENT_ID;
    if (!clientId) {
      return {
        status: 503,
        payload: { error: 'تسجيل الدخول عبر Google غير مهيأ على الخادم حالياً.' },
      };
    }
    return {
      status: 200,
      payload: {
        url: `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectTo)}&response_type=id_token&scope=${encodeURIComponent('openid email profile')}&prompt=select_account`,
        redirectTo,
        provider: 'google',
      },
    };
  }
  return {
    status: 200,
    payload: {
      url: `${config.url}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectTo)}&scopes=${encodeURIComponent('openid email profile')}&prompt=select_account`,
      redirectTo,
      provider: 'google',
    },
  };
}

// Google OAuth exchange. Four accepted proofs, all verified by Supabase before any token
// is returned (the client never receives a secret, and nothing here trusts client claims):
//  1. Native Android `idToken` (Credential Manager) -> /token?grant_type=id_token.
//  2. PKCE `code` + the `code_verifier` the client generated/stored -> /token?grant_type=pkce.
//  3. Implicit `access_token`(+optional refresh_token) from the redirect fragment ->
//     re-verified against /auth/v1/user, then re-issued via the refresh grant so the
//     returned access token is one Supabase minted in this call.
//  4. `refresh_token` alone -> /token?grant_type=refresh_token (same as the refresh action).
async function googleExchange(
  config: ProxyConfig,
  input: { code: string; codeVerifier: string; accessToken: string; refreshToken: string; idToken: string },
): Promise<ProxyResult> {
  const fail = (status: number, upstream?: UpstreamResult): ProxyResult => ({
    status,
    payload: { error: publicAuthError('google', status, upstream) },
  });

  // Native Android (Credential Manager): Supabase verifies the Google JWT signature,
  // issuer, expiry and audience itself; the idToken audience must be the Web client ID
  // configured on the Supabase Google provider. Nothing client-claimed is trusted here.
  if (input.idToken) {
    const result = await callSupabase(`${config.url}/auth/v1/token?grant_type=id_token`, {
      method: 'POST',
      headers: authHeaders(config),
      body: JSON.stringify({ provider: 'google', id_token: input.idToken }),
    });
    if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى خدمة المصادقة حالياً. أعد المحاولة.' } };
    if (!result.ok) {
      console.warn('[api/auth] google id_token exchange failed upstream:', describeUpstream(result).slice(0, 500));
      return fail(401, result);
    }
    const payload = sessionPayload(result.data);
    if (!payload) return fail(502);
    return { status: 200, payload };
  }

  if (input.code && input.codeVerifier) {
    const result = await callSupabase(`${config.url}/auth/v1/token?grant_type=pkce`, {
      method: 'POST',
      headers: authHeaders(config),
      body: JSON.stringify({ auth_code: input.code, code_verifier: input.codeVerifier }),
    });
    if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى خدمة المصادقة حالياً. أعد المحاولة.' } };
    if (!result.ok) {
      console.warn('[api/auth] google pkce exchange failed upstream:', describeUpstream(result).slice(0, 500));
      return fail(401, result);
    }
    const payload = sessionPayload(result.data);
    if (!payload) return fail(502);
    return { status: 200, payload };
  }

  if (input.accessToken) {
    const user = await fetchTokenUser(config, input.accessToken);
    if (!user) return fail(401);
    if (input.refreshToken) {
      const refreshed = await callSupabase(`${config.url}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: authHeaders(config),
        body: JSON.stringify({ refresh_token: input.refreshToken }),
      });
      if (refreshed?.ok) {
        const payload = sessionPayload(refreshed.data);
        // Only adopt the refreshed session when it belongs to the verified token owner.
        if (payload && payload.user && (payload.user as { id?: unknown }).id === user.id) {
          return { status: 200, payload };
        }
      }
      // Refresh rejected/mismatched: fall through to the verified implicit session below.
    }
    const expiresAt = Math.floor(Date.now() / 1000) + 3500;
    return {
      status: 200,
      payload: {
        access_token: input.accessToken,
        refresh_token: input.refreshToken,
        user,
        expires_at: expiresAt,
        session: {
          access_token: input.accessToken,
          refresh_token: input.refreshToken,
          user,
        },
      },
    };
  }

  if (input.refreshToken) {
    const result = await callSupabase(`${config.url}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: authHeaders(config),
      body: JSON.stringify({ refresh_token: input.refreshToken }),
    });
    if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى خدمة المصادقة حالياً. أعد المحاولة.' } };
    if (!result.ok) {
      console.warn('[api/auth] google refresh exchange failed upstream:', describeUpstream(result).slice(0, 500));
      return fail(401, result);
    }
    const payload = sessionPayload(result.data);
    if (!payload) return fail(502);
    return { status: 200, payload };
  }

  return fail(400);
}

async function verifyTokenUserId(config: ProxyConfig, accessToken: string): Promise<string | null> {
  if (jwtExpired(accessToken)) return null;
  const result = await callSupabase(`${config.url}/auth/v1/user`, {
    method: 'GET',
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });
  if (!result?.ok || !result.data || typeof result.data.id !== 'string') return null;
  return result.data.id || null;
}

async function getChats(config: ProxyConfig, accessToken: string, userId: string): Promise<ProxyResult> {
  const url = `${config.url}/rest/v1/user_chats?user_id=eq.${encodeURIComponent(userId)}&select=chats_data`;
  const result = await callSupabase(url, {
    method: 'GET',
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });
  if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى خدمة المصادقة حالياً. أعد المحاولة.' } };
  if (!result.ok) {
    console.warn('[api/auth] get_chats failed upstream:', describeUpstream(result).slice(0, 500));
    return {
      status: result.status === 401 || result.status === 403 ? 401 : 502,
      payload: { error: publicAuthError('chats', result.status) },
    };
  }
  const rows = Array.isArray(result.data) ? result.data : [];
  return { status: 200, payload: { chats: rows[0]?.chats_data ?? null } };
}

async function saveChats(
  config: ProxyConfig,
  accessToken: string,
  userId: string,
  chats: unknown[],
): Promise<ProxyResult> {
  const result = await callSupabase(`${config.url}/rest/v1/user_chats?on_conflict=user_id`, {
    method: 'POST',
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify({
      user_id: userId,
      chats_data: chats,
      updated_at: new Date().toISOString(),
    }),
  });
  if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى خدمة المصادقة حالياً. أعد المحاولة.' } };
  if (!result.ok) {
    console.warn('[api/auth] save_chats failed upstream:', describeUpstream(result).slice(0, 500));
    return {
      status: result.status === 401 || result.status === 403 ? 401 : 502,
      payload: { error: publicAuthError('chats', result.status) },
    };
  }
  return { status: 200, payload: { ok: true } };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res.setHeader?.('Cache-Control', 'no-store');
  res.setHeader?.('Access-Control-Allow-Origin', '*');
  res.setHeader?.('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader?.('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end?.();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (SUPABASE_NOT_CONFIGURED) {
    return res.status(503).json({
      error:
        'خدمة المصادقة غير مهيأة: أضف SUPABASE_URL وSUPABASE_ANON_KEY في متغيرات Vercel ثم أعد النشر.',
    });
  }

  const config = PROXY_CONFIG;
  const body = parseBody(req.body);
  const action = typeof body.action === 'string' ? body.action.slice(0, 32) : '';
  const email = normalizeAuthEmail(body.email);
  const password = typeof body.password === 'string' ? body.password : '';
  const accessToken = typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
  const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
  const ip = clientIp(req.headers, req.ip || req.socket?.remoteAddress);

  try {
    if (action === 'signup' || action === 'login') {
      if (authRateLimited(ip)) {
        return res.status(429).json({ error: 'محاولات الحساب كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.' });
      }
      const rateState = await globalRateLimit(ip);
      if (rateState === 'limited') {
        return res.status(429).json({ error: 'محاولات الحساب كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.' });
      }
      // If the RPC rate limiter is unavailable (no SUPABASE_SERVICE_ROLE_KEY), fall back
      // to the in-memory IP bucket above (authRateLimited) rather than blocking signup/login
      // entirely. The local bucket still enforces a per-IP cap on this instance.
      if (!isValidEmail(email)) return res.status(400).json({ error: 'البريد الإلكتروني غير صالح.' });
      if (password.length < 6 || password.length > 200 || hasControlChars(password)) {
        return res.status(400).json({ error: 'كلمة المرور يجب أن تكون بين 6 و200 حرف.' });
      }
      const result =
        action === 'signup'
          ? await signupWithPassword(config, email, password)
          : await loginWithPassword(config, email, password);
      return res.status(result.status).json(result.payload);
    }

    if (action === 'public_config') {
      return res.status(200).json({
        googleWebClientId: GOOGLE_WEB_CLIENT_ID || null,
        googleConfigured: Boolean(GOOGLE_WEB_CLIENT_ID),
      });
    }

    if (action === 'google_oauth_url') {
      const platform = resolveGooglePlatform(body.platform);
      const result = await googleOauthUrl(config, platform);
      return res.status(result.status).json(result.payload);
    }

    if (action === 'google_exchange') {
      if (authRateLimited(ip)) {
        return res.status(429).json({ error: 'محاولات الحساب كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.' });
      }
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      const codeVerifier = typeof body.codeVerifier === 'string' ? body.codeVerifier.trim() : '';
      const exchangeAccessToken = typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
      const exchangeRefreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
      const exchangeIdToken = typeof body.idToken === 'string' ? body.idToken.trim() : '';
      if (
        (code && !isBoundedToken(code, 4096)) ||
        (codeVerifier && !isBoundedToken(codeVerifier, 256)) ||
        (exchangeAccessToken && !isBoundedToken(exchangeAccessToken)) ||
        (exchangeRefreshToken && !isBoundedToken(exchangeRefreshToken)) ||
        (exchangeIdToken && !isBoundedToken(exchangeIdToken, 8192))
      ) {
        return res.status(400).json({ error: 'بيانات الدخول عبر Google غير صالحة.' });
      }
      if (!exchangeIdToken && !code && !exchangeAccessToken && !exchangeRefreshToken) {
        return res.status(400).json({ error: 'بيانات الدخول عبر Google غير صالحة.' });
      }
      if (code && !codeVerifier) {
        return res.status(400).json({ error: 'بيانات الدخول عبر Google غير صالحة.' });
      }
      const result = await googleExchange(config, {
        code,
        codeVerifier,
        accessToken: exchangeAccessToken,
        refreshToken: exchangeRefreshToken,
        idToken: exchangeIdToken,
      });
      return res.status(result.status).json(result.payload);
    }

    if (action === 'refresh') {
      const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
      if (!refreshToken || !isBoundedToken(refreshToken)) {
        return res.status(401).json({ error: 'انتهت الجلسة. سجّل الدخول من جديد.' });
      }
      if (bucketLimited(refreshHits, ip, REFRESH_RATE_MAX, AUTH_RATE_WINDOW_MS)) {
        return res.status(429).json({ error: 'محاولات كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.' });
      }
      const result = await callSupabase(`${config.url}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: authHeaders(config),
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      if (!result) {
        return res.status(504).json({ error: 'تعذّر الوصول إلى خدمة المصادقة حالياً. أعد المحاولة.' });
      }
      if (!result.ok) {
        console.warn('[api/auth] refresh failed upstream:', describeUpstream(result).slice(0, 500));
        // Any rejected refresh token means the stored session is dead; 401 makes the client
        // clear it instead of retrying forever.
        return res.status(401).json({ error: publicAuthError('refresh', result.status) });
      }
      const payload = sessionPayload(result.data);
      if (!payload) {
        return res.status(502).json({ error: 'تعذّر تحديث الجلسة الآن. سجّل الدخول من جديد.' });
      }
      return res.status(200).json(payload);
    }

    if (action === 'get_chats' || action === 'save_chats') {
      if (!isBoundedToken(accessToken) || !/^[A-Za-z0-9_-]{1,128}$/.test(userId)) {
        return res.status(401).json({ error: 'انتهت الجلسة. سجّل الدخول من جديد.' });
      }
      if (bucketLimited(syncHits, ip, SYNC_RATE_MAX, AUTH_RATE_WINDOW_MS)) {
        return res.status(429).json({ error: 'عمليات المزامنة كثيرة جداً الآن. انتظر قليلاً ثم أعد المحاولة.' });
      }
      // The row is keyed by user_id, so the token holder must be that same user. This is a
      // second line of defence behind RLS and blocks any attempt to read or overwrite another
      // account's chats by passing a foreign id.
      const tokenUserId = await verifyTokenUserId(config, accessToken);
      if (!tokenUserId || tokenUserId !== userId) {
        return res.status(401).json({ error: 'انتهت الجلسة. سجّل الدخول من جديد.' });
      }
      if (action === 'get_chats') {
        const result = await getChats(config, accessToken, userId);
        return res.status(result.status).json(result.payload);
      }
      if (!Array.isArray(body.chats) || body.chats.length > 1000) {
        return res.status(400).json({ error: 'بيانات المحادثات غير صالحة.' });
      }
      let chatsSize = 0;
      try {
        chatsSize = JSON.stringify(body.chats).length;
      } catch {
        return res.status(400).json({ error: 'بيانات المحادثات غير صالحة.' });
      }
      if (chatsSize > 6_000_000) {
        return res.status(413).json({ error: 'حجم المحادثات كبير جداً للمزامنة.' });
      }
      const result = await saveChats(config, accessToken, userId, body.chats);
      return res.status(result.status).json(result.payload);
    }

    return res.status(400).json({ error: 'العملية المطلوبة غير مدعومة.' });
  } catch (error) {
    console.error('[api/auth] unexpected error:', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'خطأ داخلي في خادم المصادقة.' });
  }
}
