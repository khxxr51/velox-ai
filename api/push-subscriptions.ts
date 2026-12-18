// /api/push-subscriptions — Web Push subscription management.
//
// Endpoints (all require a Supabase-verified Bearer token):
//   GET    /api/push-subscriptions         return VAPID_PUBLIC_KEY + caller's subscriptions
//   POST   /api/push-subscriptions         save a new subscription (upsert by endpoint)
//   DELETE /api/push-subscriptions?endpoint=<url>   remove a subscription
//
// VAPID keys come from environment variables VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT.
// The public key is returned to the client so it can call pushManager.subscribe().

import type { PushSubscription } from 'web-push';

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
  end?: (body?: unknown) => void;
};

function applyCorsHeaders(res: VercelResponse) {
  res.setHeader?.('Access-Control-Allow-Origin', '*');
  res.setHeader?.('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader?.('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

const TOKEN_VERIFY_TIMEOUT_MS = 4_000;
const REST_TIMEOUT_MS = 10_000;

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
      // ignore unparsable url
    }
  }
  return out;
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

async function readJson(response: Response): Promise<any> {
  const text = await response.text().catch(() => '');
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function restRequest(opts: {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  token: string;
  apikey: string;
  body?: unknown;
  prefer?: string;
  serviceRole?: boolean;
  timeoutMs?: number;
}): Promise<{ ok: boolean; status: number; data: any }> {
  try {
    const authHeader = opts.serviceRole
      ? `Bearer ${opts.token}`
      : `Bearer ${opts.token}`;
    const apiKeyHeader = opts.serviceRole ? opts.token : opts.apikey;
    const response = await fetch(`${supabaseApiUrl()}${opts.path}`, {
      method: opts.method,
      headers: {
        apikey: apiKeyHeader,
        Authorization: authHeader,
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

function sessionError(res: VercelResponse) {
  return res.status(401).json({ error: 'يجب تسجيل الدخول للمتابعة.' });
}

function upstreamError(res: VercelResponse) {
  return res.status(503).json({ error: 'خدمة الإشعارات غير متاحة حالياً. أعد المحاولة بعد لحظات.' });
}

// Allowlist of push providers the browsers in use actually route through. Each pattern is
// anchored at both ends so a look-alike domain (fcm.googleapis.com.attacker.example) is
// refused, and subdomains are not implicitly trusted.
const ALLOWED_PUSH_PROVIDERS = [
  { host: 'fcm.googleapis.com', exact: true },
  { host: 'updates.push.services.mozilla.com', exact: true },
  { host: 'web.push.apple.com', exact: true },
];

function isValidPushEndpoint(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return false;
  if (/^[\d.]+$/.test(host) || host.includes(':')) return false;
  return ALLOWED_PUSH_PROVIDERS.some((p) => (p.exact ? host === p.host : host.endsWith(`.${p.host}`)));
}

// ---------- handlers ----------

async function handleGet(req: VercelRequest, res: VercelResponse, userId: string) {
  const vapidPublicKey = readEnv('VAPID_PUBLIC_KEY');
  if (!vapidPublicKey) {
    return res.status(503).json({ error: 'خدمة الإشعارات غير مهيأة على الخادم.' });
  }

  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return upstreamError(res);
  const token = bearerToken(headerGetter(req.headers)) as string;

  const result = await restRequest({
    method: 'GET',
    path: `/rest/v1/push_subscriptions?user_id=eq.${encodeURIComponent(userId)}&select=id,endpoint,user_agent,created_at&order=created_at.desc`,
    token,
    apikey: anonKey,
  });

  if (!result.ok) {
    if (result.status === 401 || result.status === 403) return sessionError(res);
    return res.status(result.status || 502).json({ error: 'تعذّر تحميل الاشتراكات.' });
  }

  return res.status(200).json({
    publicKey: vapidPublicKey,
    subscriptions: Array.isArray(result.data) ? result.data : [],
  });
}

async function handlePost(req: VercelRequest, res: VercelResponse, userId: string) {
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return upstreamError(res);
  const token = bearerToken(headerGetter(req.headers)) as string;

  const body = parseBody(req.body);
  const subscription = body.subscription as PushSubscription | undefined;

  if (!subscription || typeof subscription !== 'object') {
    return res.status(400).json({ error: 'بيانات الاشتراك غير صالحة.' });
  }

  const endpoint = typeof subscription.endpoint === 'string' ? subscription.endpoint : '';
  const keys = subscription.keys as Record<string, unknown> | undefined;
  const p256dh = typeof keys?.p256dh === 'string' ? keys.p256dh : '';
  const auth = typeof keys?.auth === 'string' ? keys.auth : '';

  if (!endpoint || !p256dh || !auth) {
    return res.status(400).json({ error: 'بيانات الاشتراك ناقصة (endpoint أو keys).' });
  }
  if (endpoint.length > 2048 || p256dh.length > 512 || auth.length > 512) {
    return res.status(400).json({ error: 'بيانات الاشتراك أطول من الحد المسموح.' });
  }
  if (!isValidPushEndpoint(endpoint)) {
    return res.status(400).json({ error: 'عنوان Push غير مدعوم.' });
  }

  const userAgent = typeof body.userAgent === 'string' ? body.userAgent.slice(0, 1024) : null;

  const result = await restRequest({
    method: 'POST',
    path: '/rest/v1/push_subscriptions?on_conflict=user_id,endpoint',
    token,
    apikey: anonKey,
    prefer: 'resolution=merge-duplicates',
    body: {
      user_id: userId,
      endpoint,
      p256dh,
      auth,
      user_agent: userAgent,
    },
  });

  if (!result.ok) {
    if (result.status === 401 || result.status === 403) return sessionError(res);
    return res.status(result.status || 502).json({ error: 'تعذّر حفظ الاشتراك.' });
  }

  return res.status(201).json({ ok: true });
}

async function handleDelete(req: VercelRequest, res: VercelResponse, userId: string) {
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!anonKey) return upstreamError(res);
  const token = bearerToken(headerGetter(req.headers)) as string;

  const query = readQuery(req);
  const endpoint = typeof query.endpoint === 'string' ? query.endpoint : '';
  if (!endpoint) {
    return res.status(400).json({ error: 'endpoint مطلوب لحذف الاشتراك.' });
  }

  const result = await restRequest({
    method: 'DELETE',
    path: `/rest/v1/push_subscriptions?user_id=eq.${encodeURIComponent(userId)}&endpoint=eq.${encodeURIComponent(endpoint)}`,
    token,
    apikey: anonKey,
    prefer: 'return=representation',
  });

  if (!result.ok) {
    if (result.status === 401 || result.status === 403) return sessionError(res);
    return res.status(result.status || 502).json({ error: 'تعذّر حذف الاشتراك.' });
  }

  return res.status(200).json({ ok: true });
}

// ---------- entry point ----------

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res.setHeader?.('Cache-Control', 'no-store');
  applyCorsHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end?.();

  try {
    if (!supabaseApiUrl()) {
      return res.status(503).json({ error: 'خدمة الإشعارات غير مهيأة على الخادم.' });
    }

    const method = (req.method || 'GET').toUpperCase();
    const userId = await authenticate(headerGetter(req.headers));
    if (!userId) return sessionError(res);

    if (method === 'GET') return await handleGet(req, res, userId);
    if (method === 'POST') return await handlePost(req, res, userId);
    if (method === 'DELETE') return await handleDelete(req, res, userId);

    res.setHeader?.('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  } catch (error) {
    console.error('[api/push-subscriptions] unexpected error:', error instanceof Error ? error.message : 'unknown');
    return res.status(500).json({ error: 'خطأ داخلي في خدمة الإشعارات.' });
  }
}
