// Shared helpers for account-management API endpoints (profile, recovery, deletion).
// Extracted from the patterns in api/auth.ts and api/delete-account.ts so the six new
// endpoints stay consistent without duplicating ~200 lines each.

import { createHash, randomBytes } from 'node:crypto';

export type VercelRequest = {
  method?: string;
  body?: unknown;
  headers?: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string };
};

export type VercelResponse = {
  status: (code: number) => VercelResponse;
  json: (body: unknown) => void;
  setHeader?: (name: string, value: string) => void;
};

export type UpstreamResult = { ok: boolean; status: number; data: any; text: string };

const UPSTREAM_TIMEOUT_MS = 15_000;
const TOKEN_VERIFY_TIMEOUT_MS = 4_000;
const RATE_RPC_TIMEOUT_MS = 1_500;
const RATE_KEY_MAX = 120;

const EMAIL_PATTERN = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

// ─── Environment ────────────────────────────────────────────────────────────

export function cleanEnvValue(value: string | undefined): string {
  return (value || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
}

export function resolveSupabaseUrl(): string {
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
    // fall through
  }
  return '';
}

export function readAnonKey(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY);
  return raw && raw.length >= 20 && !/\s/.test(raw) && !raw.startsWith('استبدل') ? raw : '';
}

export function readServiceRoleKey(): string {
  const raw = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
  return raw && raw.length >= 20 && !/\s/.test(raw) ? raw : '';
}

// ─── Validation ─────────────────────────────────────────────────────────────

export function isValidEmail(value: string): boolean {
  return value.length >= 5 && value.length <= 254 && EMAIL_PATTERN.test(value);
}

export function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

export function isValidUsername(value: string): boolean {
  return value.length >= 1 && value.length <= 64 && /^[a-zA-Z0-9_.-]+$/.test(value);
}

// ─── Token / Auth ───────────────────────────────────────────────────────────

export function jwtExpired(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3) return true;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now();
  } catch {
    return true;
  }
}

export function bearerToken(headers?: Record<string, unknown>): string | null {
  const read = (name: string): string => {
    const value = headers?.[name];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
    return '';
  };
  return read('authorization').match(/^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i)?.[1] ?? null;
}

export function clientIp(headers?: Record<string, unknown>, fallback?: string): string {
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

export function parseBody(raw: unknown): Record<string, unknown> {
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

export function normalizeAuthEmail(username: string): string {
  const clean = username.trim().toLowerCase();
  return clean.includes('@') ? clean : `${clean}@veloxai.app`;
}

// ─── Crypto ─────────────────────────────────────────────────────────────────

export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function rateKey(scope: string, subject: string): string {
  const raw = `${scope}:${subject}`;
  if (raw.length <= RATE_KEY_MAX) return raw;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32);
  return `${scope}:sha256_${digest}`;
}

// ─── Supabase HTTP ──────────────────────────────────────────────────────────

export async function callSupabase(url: string, init: RequestInit, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<UpstreamResult | null> {
  try {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text().catch(() => '');
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { ok: response.ok, status: response.status, data, text };
  } catch {
    return null;
  }
}

export async function verifyTokenUser(
  supabaseUrl: string,
  anonKey: string,
  token: string,
): Promise<{ id: string; email?: string } | null> {
  if (!token || jwtExpired(token) || !anonKey) return null;
  const result = await callSupabase(
    `${supabaseUrl}/auth/v1/user`,
    {
      method: 'GET',
      headers: { apikey: anonKey, Authorization: `Bearer ${token}`, Accept: 'application/json' },
    },
    TOKEN_VERIFY_TIMEOUT_MS,
  );
  if (!result?.ok || !result.data || typeof result.data.id !== 'string') return null;
  return { id: result.data.id, email: typeof result.data.email === 'string' ? result.data.email : undefined };
}

// ─── Rate Limiting ──────────────────────────────────────────────────────────

export type RateLimitState = 'allowed' | 'limited' | 'unavailable';

export async function globalRateLimit(
  supabaseUrl: string,
  serviceRoleKey: string,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitState> {
  if (!serviceRoleKey) return 'unavailable';
  try {
    const response = await fetch(`${supabaseUrl}/rest/v1/rpc/check_account_rate_limit`, {
      method: 'POST',
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_key: rateKey(key, ''), p_limit: limit, p_window_seconds: windowSeconds }),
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

export type IpBucket = Map<string, number[]>;

export function ipBucketLimited(
  buckets: IpBucket,
  ip: string,
  max: number,
  windowMs: number,
): boolean {
  const now = Date.now();
  const recent = (buckets.get(ip) || []).filter((stamp) => now - stamp < windowMs);
  if (recent.length >= max) {
    buckets.set(ip, recent);
    return true;
  }
  recent.push(now);
  buckets.set(ip, recent);
  if (buckets.size > 5000) {
    for (const [bucketKey, stamps] of buckets) {
      if (!stamps.some((stamp) => now - stamp < windowMs)) buckets.delete(bucketKey);
    }
  }
  return false;
}

// ─── Response helpers ───────────────────────────────────────────────────────

export function setCommonHeaders(res: VercelResponse) {
  res.setHeader?.('Content-Type', 'application/json; charset=utf-8');
  res.setHeader?.('Cache-Control', 'no-store');
}

export function supabaseAdminHeaders(serviceRoleKey: string): Record<string, string> {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

export function supabaseRestHeaders(serviceRoleKey: string): Record<string, string> {
  return {
    apikey: serviceRoleKey,
    Authorization: `Bearer ${serviceRoleKey}`,
    'Content-Type': 'application/json',
    Prefer: 'return=minimal',
  };
}

// ─── Constants ──────────────────────────────────────────────────────────────

export const TOKEN_EXPIRY_SECONDS = 3600;
export const UNIFORM_RESPONSE = 'إذا كان الحساب موجوداً فستصلك رسالة بريد إلكتروني بالتعليمات.';
export const UNIFORM_DELETION_RESPONSE = 'إذا كان الحساب موجوداً فستصلك رسالة بريد إلكتروني بالتعليمات.';
