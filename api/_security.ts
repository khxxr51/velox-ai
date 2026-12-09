// Shared anti-abuse shield for the AI endpoints. It runs inside both the Node (chat) and the
// Edge (image) runtimes, so it sticks to Web APIs only (URL, Map, headers).

export const OFFICIAL_CLIENT = 'velox-official-app-2026';

export type GuardFailure = { status: number; error: string };

export type HeaderGetter = (name: string) => string | null;

const RATE_LIMITS = {
  chat: { max: 25, windowMs: 60_000 },
  image: { max: 6, windowMs: 60_000 },
  auth: { max: 30, windowMs: 60_000 },
} as const;

type LimitKind = keyof typeof RATE_LIMITS;

// Per-instance sliding windows keyed by client IP. Serverless instances each enforce their
// own budget, which is enough to stop a single script from draining provider credits.
const buckets: Record<LimitKind, Map<string, number[]>> = {
  chat: new Map(),
  image: new Map(),
  auth: new Map(),
};

function isTrustedSurface(getHeader: HeaderGetter): boolean {
  if ((getHeader('x-velox-client') || '').trim()) return true;
  if (/^bearer\s+\S+/i.test((getHeader('authorization') || '').trim())) return true;
  const surface = `${getHeader('origin') || ''} ${getHeader('referer') || ''}`.toLowerCase();
  return /velox-ai|localhost|127\.0\.0\.1|capacitor|\.vercel\.app/.test(surface);
}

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

// Lenient app-identity check: the official app shell sends X-Velox-Client and a session bearer
// token, and same-product origins (Vercel, localhost, Capacitor) pass too. Rate limits below
// remain the real abuse guard, so a legitimate build is never rejected with 403.
export function guardClient(getHeader: HeaderGetter): GuardFailure | null {
  if (isTrustedSurface(getHeader)) return null;
  return { status: 403, error: 'هذا المسار مخصص لتطبيق Velox الرسمي فقط.' };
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
            ? 'طلبات الحساب كثيرة جداً الآن. انتظر دقيقة ثم أعد المحاولة.'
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
