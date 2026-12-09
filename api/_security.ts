// Shared anti-abuse shield for the AI endpoints. It sticks to Web APIs only (URL, Map,
// headers, fetch) so the same logic can run in the Node and Edge runtimes.

export const OFFICIAL_CLIENT = 'velox-official-app-2026';

const FALLBACK_SUPABASE_URL = 'https://bzuffzoguoknpkfygbuf.supabase.co';
const TOKEN_VERIFY_TIMEOUT_MS = 4_000;

export type GuardFailure = { status: number; error: string };

export type HeaderGetter = (name: string) => string | null;

// Strict hard limits per client IP in a one-minute sliding window.
const RATE_LIMITS = {
  chat: { max: 25, windowMs: 60_000 },
  image: { max: 6, windowMs: 60_000 },
  auth: { max: 10, windowMs: 60_000 },
} as const;

type LimitKind = keyof typeof RATE_LIMITS;

// Per-instance sliding windows keyed by client IP. Serverless instances each enforce their
// own budget, which is enough to stop a single script from draining provider credits.
const buckets: Record<LimitKind, Map<string, number[]>> = {
  chat: new Map(),
  image: new Map(),
  auth: new Map(),
};

function readEnv(...names: string[]): string {
  for (const name of names) {
    const value = (process.env[name] || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
    if (value) return value;
  }
  return '';
}

function supabaseUrl(): string {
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
    // fall through
  }
  return FALLBACK_SUPABASE_URL;
}

const SUPABASE_URL = supabaseUrl();

export function nodeHeaderGetter(headers: Record<string, unknown> | undefined): HeaderGetter {
  return (name) => {
    const value = headers?.[name.toLowerCase()];
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
    return null;
  };
}

export function webHeaderGetter(headers: Headers): HeaderGetter {
  return (name) => headers.get(name);
}

// A bearer token is only accepted after Supabase itself confirms it belongs to a live user.
export async function hasValidSessionToken(getHeader: HeaderGetter): Promise<boolean> {
  const token = (getHeader('authorization') || '').match(/^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i)?.[1];
  const anonKey = readEnv('SUPABASE_ANON_KEY', 'VITE_SUPABASE_ANON_KEY');
  if (!token || !anonKey) return false;
  try {
    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      method: 'GET',
      headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TOKEN_VERIFY_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// The official app shell always sends X-Velox-Client exactly. Anything else must present a
// Supabase session token that we verify server-side; origin/referer headers are spoofable
// and therefore never authorise a request on their own.
export async function guardClient(getHeader: HeaderGetter): Promise<GuardFailure | null> {
  if ((getHeader('x-velox-client') || '').trim() === OFFICIAL_CLIENT) return null;
  if (await hasValidSessionToken(getHeader)) return null;
  return { status: 401, error: 'هذا المسار مخصص لتطبيق Velox الرسمي فقط.' };
}

export function clientIp(getHeader: HeaderGetter, fallback?: string): string {
  const forwarded = (getHeader('x-forwarded-for') || '').split(',')[0].trim();
  return forwarded || (getHeader('x-real-ip') || '').trim() || fallback || 'unknown';
}

export function guardRateLimit(kind: LimitKind, ip: string): GuardFailure | null {
  const { max, windowMs } = RATE_LIMITS[kind];
  const now = Date.now();
  const bucket = buckets[kind];
  const recent = (bucket.get(ip) || []).filter((stamp) => now - stamp < windowMs);
  if (recent.length >= max) {
    bucket.set(ip, recent);
    return {
      status: 429,
      error:
        kind === 'image'
          ? 'طلبات الصور كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.'
          : kind === 'auth'
            ? 'محاولات الحساب كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.'
            : 'الرسائل كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.',
    };
  }
  recent.push(now);
  bucket.set(ip, recent);
  if (bucket.size > 5000) {
    for (const [key, stamps] of bucket) {
      if (!stamps.some((stamp) => now - stamp < windowMs)) bucket.delete(key);
    }
  }
  return null;
}
