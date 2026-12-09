// Minimal auth proxy: the browser calls this Vercel function and it forwards Auth/REST calls
// to Supabase with the project anon key. Every response is valid JSON.

type VercelRequest = {
  method?: string;
  body?: unknown;
};

type VercelResponse = {
  status: (code: number) => VercelResponse;
  json: (body: unknown) => void;
  setHeader?: (name: string, value: string) => void;
};

type ProxyConfig = { url: string; key: string };

type ProxyResult = { status: number; payload: Record<string, unknown> };

type UpstreamResult = { ok: boolean; status: number; data: any; text: string };

const FALLBACK_SUPABASE_URL = 'https://bzuffzoguoknpkfygbuf.supabase.co';
const FALLBACK_SUPABASE_ANON_KEY =
  'استبدل_هذا_بمفتاح_anon_الطويل_من_ملف_env_أو_src/lib/supabase.ts';
const UPSTREAM_TIMEOUT_MS = 15_000;

function cleanEnvValue(value: string | undefined): string {
  return (value || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
}

// A project ref is the 20-char id in https://<ref>.supabase.co. Users sometimes paste the
// dashboard URL (supabase.com/dashboard/project/<ref>) into env vars, and that host answers
// 200 HTML, which used to surface as "no session". Normalize back to the API host.
function resolveSupabaseUrl(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL);
  if (!raw) return FALLBACK_SUPABASE_URL;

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
  return FALLBACK_SUPABASE_URL;
}

function resolveSupabaseKey(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY);
  if (raw && raw.length >= 20 && !/\s/.test(raw) && !raw.startsWith('استبدل')) return raw;
  return FALLBACK_SUPABASE_ANON_KEY;
}

const SUPABASE_URL = resolveSupabaseUrl();
const SUPABASE_ANON_KEY = resolveSupabaseKey();
const SUPABASE_KEY_IS_PLACEHOLDER = SUPABASE_ANON_KEY.startsWith('استبدل');

const PROXY_CONFIG: ProxyConfig = { url: SUPABASE_URL, key: SUPABASE_ANON_KEY };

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

// Raw Supabase body, so the UI shows the exact cause instead of a vague message.
function describeUpstream(result: UpstreamResult): string {
  if (result.data !== null && result.data !== undefined) return JSON.stringify(result.data);
  if (result.text) return result.text.slice(0, 800);
  return 'null';
}

function upstreamError(result: UpstreamResult, fallback: string): string {
  if (result.data && typeof result.data === 'object') {
    const message = result.data.msg || result.data.error_description || result.data.message || result.data.error;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return `${fallback} — Supabase response: ${describeUpstream(result)}`;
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

function noSessionResult(status: number, result: UpstreamResult): ProxyResult {
  return { status, payload: { error: `Supabase response: ${describeUpstream(result)}` } };
}

async function loginWithPassword(config: ProxyConfig, email: string, password: string): Promise<ProxyResult> {
  const result = await callSupabase(`${config.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: authHeaders(config),
    body: JSON.stringify({ email, password }),
  });
  if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى Supabase من الخادم.' } };
  if (!result.ok) {
    return { status: result.status, payload: { error: upstreamError(result, 'فشل تسجيل الدخول') } };
  }
  const payload = sessionPayload(result.data);
  if (!payload) return noSessionResult(502, result);
  return { status: 200, payload };
}

async function signupWithPassword(config: ProxyConfig, email: string, password: string): Promise<ProxyResult> {
  const result = await callSupabase(`${config.url}/auth/v1/signup`, {
    method: 'POST',
    headers: authHeaders(config),
    body: JSON.stringify({ email, password }),
  });
  if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى Supabase من الخادم.' } };

  if (!result.ok) {
    return { status: result.status, payload: { error: upstreamError(result, 'فشل إنشاء الحساب') } };
  }

  const direct = sessionPayload(result.data);
  if (direct) return { status: 200, payload: direct };

  // Signup succeeded without tokens (e.g. "Confirm email" is on): log in with the same
  // credentials so the user still gets a session immediately if the account is active.
  const loginResult = await loginWithPassword(config, email, password);
  if (loginResult.status === 200) return loginResult;
  if (loginResult.payload.error && !String(loginResult.payload.error).startsWith('Supabase response:')) {
    return loginResult;
  }
  return noSessionResult(502, result);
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
  if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى Supabase من الخادم.' } };
  if (!result.ok) {
    return { status: result.status, payload: { error: upstreamError(result, 'فشل جلب المحادثات') } };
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
  if (!result) return { status: 504, payload: { error: 'تعذّر الوصول إلى Supabase من الخادم.' } };
  if (!result.ok) {
    return { status: result.status, payload: { error: upstreamError(result, 'فشل حفظ المحادثات') } };
  }
  return { status: 200, payload: { ok: true } };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res.setHeader?.('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  if (SUPABASE_KEY_IS_PLACEHOLDER) {
    return res.status(500).json({
      error:
        'مفتاح Supabase غير مضبوط: أضف SUPABASE_ANON_KEY أو VITE_SUPABASE_ANON_KEY في متغيرات Vercel ثم أعد النشر.',
    });
  }

  const config = PROXY_CONFIG;
  const body = parseBody(req.body);
  const action = typeof body.action === 'string' ? body.action : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const accessToken = typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
  const userId = typeof body.userId === 'string' ? body.userId.trim() : '';

  try {
    if (action === 'signup' || action === 'login') {
      if (!email.includes('@')) return res.status(400).json({ error: 'البريد الإلكتروني غير صالح.' });
      if (password.length < 6) return res.status(400).json({ error: 'كلمة المرور يجب أن تكون 6 أحرف على الأقل' });
      const result =
        action === 'signup'
          ? await signupWithPassword(config, email, password)
          : await loginWithPassword(config, email, password);
      return res.status(result.status).json(result.payload);
    }

    if (action === 'refresh') {
      const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
      if (!refreshToken) return res.status(401).json({ error: 'انتهت الجلسة. سجّل الدخول من جديد.' });
      const result = await callSupabase(`${config.url}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: authHeaders(config),
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      if (!result) return res.status(504).json({ error: 'تعذّر الوصول إلى Supabase من الخادم.' });
      if (!result.ok) {
        return res
          .status(result.status)
          .json({ error: upstreamError(result, 'انتهت الجلسة. سجّل الدخول من جديد.') });
      }
      const payload = sessionPayload(result.data);
      if (!payload) return res.status(502).json(noSessionResult(502, result).payload);
      return res.status(200).json(payload);
    }

    if (action === 'get_chats' || action === 'save_chats') {
      if (!accessToken || !userId) return res.status(401).json({ error: 'انتهت الجلسة. سجّل الدخول من جديد.' });
      if (action === 'get_chats') {
        const result = await getChats(config, accessToken, userId);
        return res.status(result.status).json(result.payload);
      }
      if (!Array.isArray(body.chats)) return res.status(400).json({ error: 'بيانات المحادثات غير صالحة.' });
      const result = await saveChats(config, accessToken, userId, body.chats);
      return res.status(result.status).json(result.payload);
    }

    return res.status(400).json({ error: 'العملية المطلوبة غير مدعومة.' });
  } catch (error) {
    console.error('[api/auth] unexpected error:', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'خطأ داخلي في خادم المصادقة.' });
  }
}
