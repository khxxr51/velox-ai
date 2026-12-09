// Encrypted local storage for Velox AI.
//
// Everything sensitive that reaches localStorage (Supabase session tokens and the cached
// conversation history) is sealed with AES-GCM 256-bit. The key is derived with
// PBKDF2-SHA512 (100,000 iterations) from the compiled-in app fingerprint plus the user's
// PIN (empty string when no PIN is configured). A fresh random IV is generated for every
// encryption, and a per-session random salt is stored in the envelope so a later session
// can re-derive the exact same key.

const APP_FINGERPRINT = 'velox-ai::local-vault::v1';
const ENVELOPE_TAG = 'velox-aes-gcm-v1';
const ENVELOPE_VERSION = 1;
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BITS = 256;

export interface CipherEnvelope {
  tag: typeof ENVELOPE_TAG;
  v: number;
  alg: 'AES-GCM';
  kdf: 'PBKDF2-SHA512';
  iter: number;
  salt: string;
  iv: string;
  data: string;
}

const keyCache = new Map<string, Promise<CryptoKey>>();
const saltCache = new Map<string, Uint8Array<ArrayBuffer>>();

function subtle(): SubtleCrypto | null {
  return typeof crypto !== 'undefined' && crypto.subtle ? crypto.subtle : null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(offset, offset + chunk)));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

function encryptionSalt(pin: string): Uint8Array<ArrayBuffer> {
  let salt = saltCache.get(pin);
  if (!salt) {
    salt = randomBytes(SALT_BYTES);
    saltCache.set(pin, salt);
  }
  return salt;
}

async function vaultKey(pin: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const cryptoApi = subtle();
  if (!cryptoApi) throw new Error('Web Crypto غير متاح في هذه البيئة.');
  const cacheId = `${salt.length}:${pin}|${bytesToBase64(salt)}`;
  let cached = keyCache.get(cacheId);
  if (!cached) {
    cached = (async () => {
      const material = new TextEncoder().encode(`${APP_FINGERPRINT}\u0000${pin}`);
      const baseKey = await cryptoApi.importKey('raw', material, 'PBKDF2', false, ['deriveKey']);
      return cryptoApi.deriveKey(
        { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-512' },
        baseKey,
        { name: 'AES-GCM', length: KEY_BITS },
        false,
        ['encrypt', 'decrypt'],
      );
    })();
    keyCache.set(cacheId, cached);
    cached.catch(() => keyCache.delete(cacheId));
  }
  return cached;
}

function parseEnvelope(raw: string | null | undefined): CipherEnvelope | null {
  if (!raw || !raw.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CipherEnvelope>;
    if (
      parsed &&
      parsed.tag === ENVELOPE_TAG &&
      parsed.v === ENVELOPE_VERSION &&
      parsed.alg === 'AES-GCM' &&
      parsed.kdf === 'PBKDF2-SHA512' &&
      typeof parsed.iter === 'number' &&
      parsed.iter >= 10_000 &&
      typeof parsed.salt === 'string' &&
      typeof parsed.iv === 'string' &&
      typeof parsed.data === 'string'
    ) {
      return parsed as CipherEnvelope;
    }
  } catch {
    return null;
  }
  return null;
}

export function isEncrypted(raw: string | null | undefined): boolean {
  return parseEnvelope(raw) !== null;
}

export async function encryptText(plain: string, pin = ''): Promise<string> {
  const salt = encryptionSalt(pin);
  const key = await vaultKey(pin, salt);
  const iv = randomBytes(IV_BYTES);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  const envelope: CipherEnvelope = {
    tag: ENVELOPE_TAG,
    v: ENVELOPE_VERSION,
    alg: 'AES-GCM',
    kdf: 'PBKDF2-SHA512',
    iter: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(sealed)),
  };
  return JSON.stringify(envelope);
}

// Legacy values written before this module existed are plaintext. Returning them unchanged
// lets the app migrate on the first read instead of dropping the user's data.
export async function decryptText(raw: string, pin = ''): Promise<string | null> {
  const envelope = parseEnvelope(raw);
  if (!envelope) return raw;
  try {
    const key = await vaultKey(pin, base64ToBytes(envelope.salt));
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(envelope.iv) },
      key,
      base64ToBytes(envelope.data),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return null;
  }
}

export async function encryptJson(value: unknown, pin = ''): Promise<string> {
  return encryptText(JSON.stringify(value), pin);
}

export async function decryptJson<T>(raw: string, pin = ''): Promise<T | null> {
  const text = await decryptText(raw, pin);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
