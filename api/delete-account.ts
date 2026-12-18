// /api/delete-account — permanent account deletion (Google Play data-deletion policy).
//
// POST body: { password, confirm: "DELETE" } with a Supabase-verified Bearer token.
// The password is re-checked against Supabase before anything is touched, then the
// auth.users row is deleted with the service_role key (server-only). user_chats,
// user_tasks, push_subscriptions and ai_content_reports all reference auth.users
// ON DELETE CASCADE, so every stored row goes with the account. The local vault is
// wiped by the client after a successful response.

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

function applyCorsHeaders(res: VercelResponse) {
  res.setHeader?.('Access-Control-Allow-Origin', '*');
  res.setHeader?.('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader?.('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

const TOKEN_VERIFY_TIMEOUT_MS = 4_000;
const REST_TIMEOUT_MS = 10_000;
const CONFIRM_TEXT = 'DELETE';

function cleanEnvValue(value: string | undefined): string {
  return (value || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
}

function resolveSupabaseUrl(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL);
  if (!raw) return '';
  const bareRef = raw.match(/^[a-z0-9]{20}$/i);
  if (bareRef) return `https://${bareRef[0].toLowerCase()}.supabase.co`;
  try {
    const parsed = new URL(raw);
    if (/^[a-z0-9]{20}\.supabase\.co$/i.test(parsed.hostname)) {
      return `https://${parsed.hostname.toLowerCase()}`;
    }
    const refFromPath = parsed.pathname.match(/\/project\/([a-z0-9]{20})/i);
    if (refFromPath) return `https://${refFromPath[1].toLowerCase()}.supabase.co`;
  } catch {
    // fall through to the known project URL
  }
  return '';
}

function readAnonKey(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY);
  return raw && raw.length >= 20 && !/\s/.test(raw) && !raw.startsWith('استبدل') ? raw : '';
}

function readServiceRoleKey(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
  return raw && raw.length >= 20 && !/\s/.test(raw) ? raw : '';
}

const SUPABASE_URL = resolveSupabaseUrl();
const ANON_KEY = readAnonKey();
const SERVICE_ROLE_KEY = readServiceRoleKey();

const RATE_RPC_TIMEOUT_MS = 1_500;
const DELETE_RATE_MAX = 5;
const DELETE_RATE_WINDOW_SECONDS = 300;
const DELETE_IP_RATE_MAX = 10;
const DELETE_IP_WINDOW_MS = 60_000;

function rateKey(scope: string, subject: string): string {
  const raw = `${scope}:${subject}`;
  if (raw.length <= 120) return raw;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  return `${scope}:sha256_${digest}`;
}

type RateLimitState = 'allowed' | 'limited' | 'unavailable';

async function globalRateLimit(userId: string): Promise<RateLimitState> {
  if (!SERVICE_ROLE_KEY) return 'unavailable';
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/check_rate_limit`, {
      method: 'POST',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        p_key: rateKey('delete', userId),
        p_limit: DELETE_RATE_MAX,
        p_window_seconds: DELETE_RATE_WINDOW_SECONDS,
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

const deleteIpHits = new Map<string, number[]>();

function deleteIpRateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (deleteIpHits.get(ip) || []).filter((stamp) => now - stamp < DELETE_IP_WINDOW_MS);
  if (recent.length >= DELETE_IP_RATE_MAX) {
    deleteIpHits.set(ip, recent);
    return true;
  }
  recent.push(now);
  deleteIpHits.set(ip, recent);
  if (deleteIpHits.size > 5000) {
    for (const [key, stamps] of deleteIpHits) {
      if (!stamps.some((stamp) => now - stamp < DELETE_IP_WINDOW_MS)) deleteIpHits.delete(key);
    }
  }
  return false;
}

function clientIp(headers?: Record<string, unknown>, fallback?: string): string {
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

function jwtExpired(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return true;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now();
  } catch {
    return true;
  }
}

function bearerToken(headers?: Record<string, unknown>): string | null {
  const read = (name: string): string => {
    const value = headers?.[name];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
    return '';
  };
  return read('authorization').match(/^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i)?.[1] ?? null;
}

type UpstreamResult = { ok: boolean; status: number; data: any };

async function callUpstream(url: string, init: RequestInit, timeoutMs: number): Promise<UpstreamResult | null> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text().catch(() => '');
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { ok: response.ok, status: response.status, data };
  } catch {
    return null;
  }
}

async function verifyTokenUser(token: string): Promise<{ id: string; email?: string } | null> {
  if (!token || jwtExpired(token) || !ANON_KEY) return null;
  const result = await callUpstream(
    `${SUPABASE_URL}/auth/v1/user`,
    {
      method: 'GET',
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}`, Accept: 'application/json' },
    },
    TOKEN_VERIFY_TIMEOUT_MS,
  );
  if (!result?.ok || !result.data || typeof result.data.id !== 'string') return null;
  return { id: result.data.id, email: typeof result.data.email === 'string' ? result.data.email : undefined };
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

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res.setHeader?.('Cache-Control', 'no-store');
  applyCorsHeaders(res);
  const method = (req.method || '').toUpperCase();
  if (method === 'OPTIONS') return res.status(204).end?.();
  if (method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  if (!SUPABASE_URL || !ANON_KEY) {
    return res.status(503).json({ error: 'خدمة حذف الحساب غير مهيأة على الخادم.' });
  }

  const ip = clientIp(req.headers, req.ip || req.socket?.remoteAddress);
  if (deleteIpRateLimited(ip)) {
    return res.status(429).json({ error: 'محاولات كثيرة جداً الآن. انتظر قليلاً ثم أعد المحاولة.' });
  }

  const token = bearerToken(req.headers);
  const user = token ? await verifyTokenUser(token) : null;
  if (!user || !token) return res.status(401).json({ error: 'انتهت الجلسة. سجّل الدخول من جديد.' });

  const body = parseBody(req.body);
  const password = typeof body.password === 'string' ? body.password : '';
  const confirm = typeof body.confirm === 'string' ? body.confirm.trim() : '';
  if (confirm !== CONFIRM_TEXT || password.length < 6 || password.length > 200 || hasControlChars(password)) {
    return res.status(400).json({ error: 'تأكيد الحذف أو كلمة المرور غير صالحة.' });
  }
  if (!user.email) return res.status(400).json({ error: 'تعذّر التحقق من بيانات الحساب.' });

  if (!SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'حذف الحساب غير متاح الآن. تواصل مع الدعم لحذف حسابك يدوياً.' });
  }

  const rateState = await globalRateLimit(user.id);
  if (rateState === 'unavailable') {
    return res.status(503).json({ error: 'خدمة حذف الحساب غير متاحة الآن. أعد المحاولة بعد لحظات.' });
  }
  if (rateState === 'limited') {
    return res.status(429).json({ error: 'محاولات حذف كثيرة جداً. انتظر قليلاً ثم أعد المحاولة.' });
  }

  // Re-authenticate with the account password before anything destructive happens.
  const login = await callUpstream(
    `${SUPABASE_URL}/auth/v1/token?grant_type=password`,
    {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${ANON_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: user.email, password }),
    },
    REST_TIMEOUT_MS,
  );
  if (!login) return res.status(502).json({ error: 'تعذّر التحقق من كلمة المرور الآن. أعد المحاولة.' });
  if (!login.ok) return res.status(401).json({ error: 'كلمة المرور غير صحيحة. لم يتم حذف الحساب.' });

  // Delete the auth user with service_role only. ON DELETE CASCADE removes
  // user_chats / user_tasks / push_subscriptions / ai_content_reports rows.
  const deleted = await callUpstream(
    `${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(user.id)}`,
    {
      method: 'DELETE',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        Accept: 'application/json',
      },
    },
    REST_TIMEOUT_MS,
  );
  if (!deleted) return res.status(502).json({ error: 'تعذّر حذف الحساب الآن. أعد المحاولة.' });
  if (!deleted.ok) {
    console.error('[api/delete-account] admin delete failed with status', deleted.status);
    return res.status(502).json({ error: 'تعذّر حذف الحساب الآن. أعد المحاولة أو تواصل مع الدعم.' });
  }

  return res.status(200).json({ ok: true });
}
