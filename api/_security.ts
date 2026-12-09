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

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Only the official app shell may call the AI routes: localhost for dev, any *.vercel.app
// deployment and the Capacitor WebView origins (capacitor://localhost and https://localhost).
function isAllowedOrigin(raw: string | null): boolean {
  if (!raw) return false;
  const value = raw.trim().toLowerCase();
  if (value === 'capacitor://localhost') return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname;
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.vercel.app')
  );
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

// Origin + app signature + optional shared secret. Returns a polite 403 payload or null.
export function guardClient(getHeader: HeaderGetter): GuardFailure | null {
  if (!isAllowedOrigin(getHeader('origin'))) {
    return { status: 403, error: 'هذا المسار مخصص لتطبيق Velox الرسمي فقط.' };
  }
  if (getHeader('x-velox-client') !== OFFICIAL_CLIENT) {
    return { status: 403, error: 'هذا المسار مخصص لتطبيق Velox الرسمي فقط.' };
  }
  const secret = (process.env.VELOX_APP_SECRET || '').trim();
  if (secret && !constantTimeEqual((getHeader('x-velox-secret') || '').trim(), secret)) {
    return { status: 403, error: 'تعذّر التحقق من هوية التطبيق.' };
  }
  return null;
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
