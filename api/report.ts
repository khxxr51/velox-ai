// /api/report — user reports of offensive AI-generated content (Google Play policy).
//
// POST requires a Supabase-verified Bearer token (same /auth/v1/user check as every other
// handler; no caching). The row is inserted with the TOKEN owner's user_id — a client-supplied
// user_id is rejected outright. Inserts go through PostgREST with the user's own token, so RLS
// (auth.uid() = user_id) is the second line of defence. Reports are write-only for clients;
// moderators review them with service_role in the Supabase dashboard.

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
const RATE_RPC_TIMEOUT_MS = 1_500;
const REPORT_RATE_MAX = 30;
const REPORT_RATE_WINDOW_SECONDS = 60;
const MESSAGE_ID_MAX = 128;
const DETAILS_MAX = 1000;

const ALLOWED_REASONS = new Set([
  'offensive',
  'hateful',
  'sexual',
  'violent',
  'misinformation',
  'spam',
  'privacy',
  'copyright',
  'other',
]);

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
    // unusable URL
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

// Every request re-verifies the token against Supabase /auth/v1/user — a signed-out or
// revoked token is rejected on its very next use.
async function verifyTokenUserId(token: string): Promise<string | null> {
  if (!token || jwtExpired(token) || !ANON_KEY) return null;
  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      method: 'GET',
      headers: { apikey: ANON_KEY, Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TOKEN_VERIFY_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = (await response.json().catch(() => null)) as { id?: unknown } | null;
    return typeof data?.id === 'string' && data.id ? data.id : null;
  } catch {
    return null;
  }
}

// Searches the user's synced chats_data for a message with the given id.
// Returns true when the message is found, false when it is not, and null when the
// lookup itself failed (network error, missing config) so the caller can decide
// whether to proceed or refuse.
async function verifyMessageOwnership(
  accessToken: string,
  userId: string,
  messageId: string,
): Promise<boolean | null> {
  if (!SUPABASE_URL || !ANON_KEY) return null;
  try {
    const response = await fetch(
      `${SUPABASE_URL}/rest/v1/user_chats?user_id=eq.${encodeURIComponent(userId)}&select=chats_data&limit=1`,
      {
        method: 'GET',
        headers: {
          apikey: ANON_KEY,
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(REST_TIMEOUT_MS),
      },
    );
    if (!response.ok) return null;
    const rows = (await response.json().catch(() => null)) as Array<{ chats_data?: unknown }> | null;
    const chatsData = rows?.[0]?.chats_data;
    if (!Array.isArray(chatsData)) return false;
    for (const chat of chatsData) {
      const messages = (chat as { messages?: unknown })?.messages;
      if (!Array.isArray(messages)) continue;
      for (const msg of messages) {
        if ((msg as { id?: unknown })?.id === messageId) return true;
      }
    }
    return false;
  } catch {
    return null;
  }
}

// Same fail-closed global counter as the other handlers: service_role-only RPC, and any
// failure (missing key, transport, non-boolean) answers 'unavailable' → 503, never open.
type RateLimitState = 'allowed' | 'limited' | 'unavailable';

function rateKey(scope: string, subject: string): string {
  const raw = `${scope}:${subject}`;
  if (raw.length <= 120) return raw;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  return `${scope}:sha256_${digest}`;
}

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
        p_key: rateKey('report', userId),
        p_limit: REPORT_RATE_MAX,
        p_window_seconds: REPORT_RATE_WINDOW_SECONDS,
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

// IP-based rate limit: prevents a single client from abusing multiple accounts to bypass
// the per-user limit. In-memory only (serverless instances enforce their own window).
const REPORT_IP_RATE_MAX = 60;
const REPORT_IP_WINDOW_MS = 60_000;
const reportIpHits = new Map<string, number[]>();

function reportIpRateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (reportIpHits.get(ip) || []).filter((stamp) => now - stamp < REPORT_IP_WINDOW_MS);
  if (recent.length >= REPORT_IP_RATE_MAX) {
    reportIpHits.set(ip, recent);
    return true;
  }
  recent.push(now);
  reportIpHits.set(ip, recent);
  if (reportIpHits.size > 5000) {
    for (const [key, stamps] of reportIpHits) {
      if (!stamps.some((stamp) => now - stamp < REPORT_IP_WINDOW_MS)) reportIpHits.delete(key);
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
    return res.status(503).json({ error: 'خدمة البلاغات غير مهيأة على الخادم.' });
  }

  const ip = clientIp(req.headers, req.ip || req.socket?.remoteAddress);
  if (reportIpRateLimited(ip)) {
    return res.status(429).json({ error: 'بلاغات كثيرة جداً الآن. انتظر قليلاً ثم أعد المحاولة.' });
  }

  const token = bearerToken(req.headers);
  const userId = token ? await verifyTokenUserId(token) : null;
  if (!userId || !token) return res.status(401).json({ error: 'انتهت الجلسة. سجّل الدخول من جديد.' });

  const body = parseBody(req.body);
  if ('user_id' in body || 'userId' in body) {
    return res.status(400).json({ error: 'بيانات البلاغ غير صالحة.' });
  }

  const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : '';
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim().slice(0, MESSAGE_ID_MAX) : '';
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  const details = typeof body.details === 'string' ? body.details.trim().slice(0, DETAILS_MAX) : '';
  const contentType = body.contentType === 'image' ? 'image' : 'text';

  if (!messageId || messageId.length > MESSAGE_ID_MAX || !ALLOWED_REASONS.has(reason)) {
    return res.status(400).json({ error: 'بيانات البلاغ غير صالحة.' });
  }

  const ownership = await verifyMessageOwnership(token, userId, messageId);
  if (ownership === false) {
    return res.status(403).json({ error: 'الرسالة غير موجودة في محادثاتك. لا يمكن الإبلاغ عنها.' });
  }

  const rateState = await globalRateLimit(userId);
  if (rateState === 'unavailable') {
    return res.status(503).json({ error: 'خدمة استلام البلاغات غير متاحة الآن. أعد المحاولة بعد لحظات.' });
  }
  if (rateState === 'limited') {
    return res.status(429).json({ error: 'بلاغات كثيرة جداً الآن. انتظر قليلاً ثم أعد المحاولة.' });
  }

  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/ai_content_reports`, {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      },
      body: JSON.stringify({
        user_id: userId,
        message_id: messageId,
        session_id: sessionId || null,
        content_type: contentType,
        reason,
        details: details || null,
      }),
      signal: AbortSignal.timeout(REST_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error('[api/report] insert failed with status', response.status);
      if (response.status === 401 || response.status === 403) {
        return res.status(401).json({ error: 'انتهت الجلسة. سجّل الدخول من جديد.' });
      }
      if (response.status === 409) {
        return res.status(409).json({ error: 'تم الإبلاغ عن هذه الرسالة مسبقاً.' });
      }
      return res.status(502).json({ error: 'تعذّر حفظ البلاغ الآن. أعد المحاولة.' });
    }
    return res.status(201).json({ ok: true });
  } catch (error) {
    console.error('[api/report] unexpected error:', error instanceof Error ? error.message : 'unknown');
    return res.status(502).json({ error: 'تعذّر حفظ البلاغ الآن. أعد المحاولة.' });
  }
}
