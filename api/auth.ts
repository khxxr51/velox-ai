// Auth proxy for regions that cannot reach supabase.co directly. The browser only talks to
// this Vercel function; it forwards Auth/REST calls with the project anon key. Credentials
// are never logged and upstream error bodies never reach the client.

import { OFFICIAL_CLIENT, clientIp, guardRateLimit, nodeHeaderGetter, type HeaderGetter } from './_security';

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

type SupabaseConfig = { url: string; anonKey: string };

type ProxyUser = {
  id: string;
  email: string | null;
  user_metadata: Record<string, unknown>;
};

type ProxySession = { access_token: string; refresh_token: string; expires_at: number };

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CHATS_CHARS = 2_800_000;
const MAX_TOKEN_CHARS = 8192;
const UPSTREAM_TIMEOUT_MS = 15_000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GENERIC_ERROR = 'تعذّر إكمال العملية الآن. أعد المحاولة بعد لحظات.';
const SESSION_EXPIRED = 'انتهت الجلسة. سجّل الدخول من جديد.';

function supabaseConfig(): SupabaseConfig | null {
  const rawUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
  const anonKey = (process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();
  if (!rawUrl || !anonKey) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return { url: parsed.origin, anonKey };
  } catch {
    return null;
  }
}

function parseBody(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
}

function cleanEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase();
  return value.length <= 254 && EMAIL_RE.test(value) ? value : null;
}

function cleanPassword(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (raw.length < 6 || raw.length > 200) return null;
  return raw;
}

function cleanAccessToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > MAX_TOKEN_CHARS) return null;
  return value.split('.').length === 3 ? value : null;
}

// Reads the JWT payload only to confirm which account the token belongs to; Supabase still
// verifies the signature (and RLS matches auth.uid()) on every forwarded request.
function tokenSubject(token: string): string | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    let payload = part.replace(/-/g, '+').replace(/_/g, '/');
    payload += '='.repeat((4 - (payload.length % 4)) % 4);
    const parsed = JSON.parse(atob(payload)) as { sub?: unknown };
    return typeof parsed.sub === 'string' ? parsed.sub : null;
  } catch {
    return null;
  }
}

function sanitizeUser(raw: unknown): ProxyUser | null {
  if (!raw || typeof raw !== 'object') return null;
  const user = raw as { id?: unknown; email?: unknown; user_metadata?: unknown };
  if (typeof user.id !== 'string' || !user.id) return null;
  const metadata =
    user.user_metadata && typeof user.user_metadata === 'object'
      ? (user.user_metadata as Record<string, unknown>)
      : {};
  const username = typeof metadata.username === 'string' ? metadata.username.slice(0, 64) : '';
  return {
    id: user.id,
    email: typeof user.email === 'string' ? user.email : null,
    user_metadata: username ? { username } : {},
  };
}

function sessionFromPayload(raw: unknown): ProxySession | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
  if (typeof value.access_token !== 'string' || typeof value.refresh_token !== 'string') return null;
  const expiresIn = Number(value.expires_in);
  const ttl = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600;
  return {
    access_token: value.access_token,
    refresh_token: value.refresh_token,
    // Epoch seconds with a 30s safety margin so the client refreshes before expiry.
    expires_at: Math.floor(Date.now() / 1000) + Math.max(60, ttl - 30),
  };
}

function errorInfo(payload: unknown): { code: string; message: string } {
  if (!payload || typeof payload !== 'object') return { code: '', message: '' };
  const data = payload as { error_code?: unknown; code?: unknown; msg?: unknown; message?: unknown; error_description?: unknown; error?: unknown };
  const code =
    typeof data.error_code === 'string' ? data.error_code : typeof data.code === 'string' ? data.code : '';
  const parts = [data.msg, data.message, data.error_description, typeof data.error === 'string' ? data.error : '']
    .filter((part): part is string => typeof part === 'string');
  return { code, message: parts.join(' ').slice(0, 500) };
}

async function fetchUpstream(url: string, init: RequestInit): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    console.error('[api/auth] upstream unreachable:', error instanceof Error ? error.message : error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function requireIdentity(
  body: Record<string, unknown>,
  getHeader: HeaderGetter,
  res: HandlerResponse,
): { token: string; userId: string } | null {
  const headerToken = (getHeader('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const token = cleanAccessToken(body.accessToken) || cleanAccessToken(headerToken);
  if (!token) {
    res.status(401).json({ error: SESSION_EXPIRED });
    return null;
  }
  const subject = tokenSubject(token);
  if (!subject || !UUID_RE.test(subject)) {
    res.status(401).json({ error: SESSION_EXPIRED });
    return null;
  }
  const claimedId = typeof body.userId === 'string' ? body.userId.trim() : '';
  if (claimedId && claimedId !== subject) {
    res.status(403).json({ error: 'تعذّر التحقق من ملكية الحساب.' });
    return null;
  }
  return { token, userId: subject };
}

async function handleSignup(body: Record<string, unknown>, config: SupabaseConfig, res: HandlerResponse) {
  const email = cleanEmail(body.email);
  const password = cleanPassword(body.password);
  if (!email) return res.status(400).json({ error: 'البريد الإلكتروني غير صالح.' });
  if (!password) return res.status(400).json({ error: 'كلمة المرور يجب أن تكون بين 6 و200 حرف.' });

  const username =
    typeof body.username === 'string'
      ? body.username.replace(/[<>\u0000-\u001f\u007f]/g, '').trim().slice(0, 64)
      : '';

  const response = await fetchUpstream(`${config.url}/auth/v1/signup`, {
    method: 'POST',
    headers: { apikey: config.anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, ...(username ? { data: { username } } : {}) }),
  });
  if (!response) return res.status(504).json({ error: 'تعذّر الوصول إلى خادم الحسابات. أعد المحاولة بعد لحظات.' });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const info = errorInfo(payload);
    console.warn('[api/auth] signup rejected:', response.status, info.code);
    if (response.status === 429) {
      return res.status(429).json({ error: 'محاولات إنشاء حسابات كثيرة جداً. انتظر دقيقة ثم أعد المحاولة.' });
    }
    if (info.code.includes('user_already_exists') || /already registered|already exists/i.test(info.message)) {
      return res.status(409).json({ error: 'هذا البريد مسجل مسبقاً. سجّل الدخول بدلاً من إنشاء حساب جديد.' });
    }
    if (info.code.includes('weak_password')) {
      return res.status(400).json({ error: 'كلمة المرور ضعيفة. استخدم 6 أحرف على الأقل مع حروف وأرقام.' });
    }
    if (info.code.includes('email_address_invalid') || info.code.includes('validation_failed')) {
      return res.status(400).json({ error: 'البريد الإلكتروني غير صالح.' });
    }
    if (info.code.includes('signup_disabled')) {
      return res.status(403).json({ error: 'إنشاء الحسابات معطّل حالياً على الخادم.' });
    }
    return res.status(502).json({ error: 'تعذّر إنشاء الحساب الآن. أعد المحاولة بعد لحظات.' });
  }

  const user = sanitizeUser((payload as { user?: unknown } | null)?.user);
  if (!user) return res.status(502).json({ error: GENERIC_ERROR });
  // Without "Confirm email" disabled, Supabase returns the user but no session.
  return res.status(200).json({ session: sessionFromPayload(payload), user });
}

async function handleLogin(body: Record<string, unknown>, config: SupabaseConfig, res: HandlerResponse) {
  const email = cleanEmail(body.email);
  const password = cleanPassword(body.password);
  if (!email || !password) return res.status(400).json({ error: 'البريد الإلكتروني أو كلمة المرور غير صالحة.' });

  const response = await fetchUpstream(`${config.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: config.anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!response) return res.status(504).json({ error: 'تعذّر الوصول إلى خادم الحسابات. أعد المحاولة بعد لحظات.' });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    console.warn('[api/auth] login rejected with status', response.status);
    if (response.status === 429) {
      return res.status(429).json({ error: 'محاولات دخول كثيرة جداً. انتظر دقيقة ثم أعد المحاولة.' });
    }
    return res.status(401).json({ error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.' });
  }

  const session = sessionFromPayload(payload);
  const user = sanitizeUser((payload as { user?: unknown } | null)?.user);
  if (!session || !user) return res.status(502).json({ error: GENERIC_ERROR });
  return res.status(200).json({ session, user });
}

async function handleRefresh(body: Record<string, unknown>, config: SupabaseConfig, res: HandlerResponse) {
  const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
  if (!refreshToken || refreshToken.length > MAX_TOKEN_CHARS) {
    return res.status(401).json({ error: SESSION_EXPIRED });
  }

  const response = await fetchUpstream(`${config.url}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: config.anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  if (!response) return res.status(504).json({ error: 'تعذّر الوصول إلى خادم الحسابات. أعد المحاولة بعد لحظات.' });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    console.warn('[api/auth] refresh rejected with status', response.status);
    return res.status(401).json({ error: SESSION_EXPIRED });
  }

  const session = sessionFromPayload(payload);
  const user = sanitizeUser((payload as { user?: unknown } | null)?.user);
  if (!session) return res.status(401).json({ error: SESSION_EXPIRED });
  return res.status(200).json({ session, user });
}

async function handleGetChats(
  body: Record<string, unknown>,
  config: SupabaseConfig,
  getHeader: HeaderGetter,
  res: HandlerResponse,
) {
  const identity = requireIdentity(body, getHeader, res);
  if (!identity) return;

  const url = `${config.url}/rest/v1/user_chats?user_id=eq.${encodeURIComponent(identity.userId)}&select=chats_data`;
  const response = await fetchUpstream(url, {
    method: 'GET',
    headers: {
      apikey: config.anonKey,
      Authorization: `Bearer ${identity.token}`,
      Accept: 'application/json',
    },
  });
  if (!response) return res.status(504).json({ error: 'تعذّر جلب المحادثات الآن. أعد المحاولة.' });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) return res.status(401).json({ error: SESSION_EXPIRED });
    console.error('[api/auth] get_chats failed with status', response.status);
    return res.status(502).json({ error: 'تعذّر جلب المحادثات الآن. أعد المحاولة.' });
  }

  const rows = (await response.json().catch(() => null)) as Array<{ chats_data?: unknown }> | null;
  const chats = Array.isArray(rows) && rows.length > 0 ? rows[0]?.chats_data ?? null : null;
  return res.status(200).json({ chats });
}

async function handleSaveChats(
  body: Record<string, unknown>,
  config: SupabaseConfig,
  getHeader: HeaderGetter,
  res: HandlerResponse,
) {
  const identity = requireIdentity(body, getHeader, res);
  if (!identity) return;
  if (!Array.isArray(body.chats)) return res.status(400).json({ error: 'بيانات المحادثات غير صالحة.' });

  let serialized: string;
  try {
    serialized = JSON.stringify(body.chats);
  } catch {
    return res.status(400).json({ error: 'بيانات المحادثات غير صالحة.' });
  }
  if (serialized.length > MAX_CHATS_CHARS) {
    return res.status(413).json({ error: 'حجم المحادثات أكبر من الحد المسموح للمزامنة.' });
  }

  const response = await fetchUpstream(`${config.url}/rest/v1/user_chats?on_conflict=user_id`, {
    method: 'POST',
    headers: {
      apikey: config.anonKey,
      Authorization: `Bearer ${identity.token}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify({
      user_id: identity.userId,
      chats_data: body.chats,
      updated_at: new Date().toISOString(),
    }),
  });
  if (!response) return res.status(504).json({ error: 'تعذّر حفظ المحادثات سحابياً الآن.' });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) return res.status(401).json({ error: SESSION_EXPIRED });
    console.error('[api/auth] save_chats failed with status', response.status);
    return res.status(502).json({ error: 'تعذّر حفظ المحادثات سحابياً الآن.' });
  }

  return res.status(200).json({ ok: true });
}

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  const getHeader = nodeHeaderGetter(req.headers);
  if (getHeader('x-velox-client') !== OFFICIAL_CLIENT) {
    return res.status(403).json({ error: 'هذا المسار مخصص لتطبيق Velox الرسمي فقط.' });
  }
  const sharedSecret = (process.env.VELOX_APP_SECRET || '').trim();
  if (sharedSecret && (getHeader('x-velox-secret') || '').trim() !== sharedSecret) {
    return res.status(403).json({ error: 'تعذّر التحقق من هوية التطبيق.' });
  }

  const ip = req.ip || req.socket?.remoteAddress || clientIp(getHeader);
  const limited = guardRateLimit('auth', ip);
  if (limited) return res.status(limited.status).json({ error: limited.error });

  const contentLength = Number(req.headers?.['content-length'] || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return res.status(413).json({ error: 'حجم البيانات كبير جداً.' });
  }

  const body = parseBody(req.body);
  if (!body) return res.status(400).json({ error: 'بيانات الطلب غير صالحة.' });

  const config = supabaseConfig();
  if (!config) {
    console.error('[api/auth] Supabase environment variables are missing');
    return res.status(503).json({ error: 'الخدمة السحابية غير مهيأة على الخادم حالياً.' });
  }

  const action = typeof body.action === 'string' ? body.action : '';
  try {
    if (action === 'signup') return await handleSignup(body, config, res);
    if (action === 'login') return await handleLogin(body, config, res);
    if (action === 'refresh') return await handleRefresh(body, config, res);
    if (action === 'get_chats') return await handleGetChats(body, config, getHeader, res);
    if (action === 'save_chats') return await handleSaveChats(body, config, getHeader, res);
    return res.status(400).json({ error: 'العملية المطلوبة غير مدعومة.' });
  } catch (error) {
    console.error('[api/auth] unexpected error:', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: GENERIC_ERROR });
  }
}