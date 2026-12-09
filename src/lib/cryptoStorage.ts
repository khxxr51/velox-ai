// Encrypted local storage for Velox AI.
//
// Everything sensitive that reaches localStorage (Supabase session tokens and the cached
// conversation history) is sealed with AES-GCM 256-bit. The key is derived with
// PBKDF2-SHA512 (100,000 iterations) from a random per-device secret — generated once,
// stored under its own localStorage key and never compiled into the bundle — combined with
// the user's PIN when one is configured. A per-session random salt is stored in the envelope
// so a later session can re-derive the exact same key. A fresh random IV is generated for
// every encryption.
//
// Payloads sealed by older builds from the static app fingerprint are still readable through
// a legacy-only derivation; new writes always use the random device secret.

const DEVICE_SECRET_KEY = 'velox-vault-device-secret-v1';
const DEVICE_SECRET_BYTES = 32;
const DEVICE_SECRET_PATTERN = /^[A-Za-z0-9+/]{40,}={0,2}$/;
const KDF_CONTEXT = 'velox-ai::local-vault::v2';
// Legacy derivation input. Read-only: it must never be used to seal new payloads.
const LEGACY_FINGERPRINT = 'velox-ai::local-vault::v1';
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
let memoryDeviceSecret: string | null = null;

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

function readLocal(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocal(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the in-memory secret keeps this session working.
  }
}

// Random 256-bit secret, generated once per install. Because it lives outside the bundle,
// knowing the source code is not enough to derive a no-PIN vault key any more.
function deviceSecret(): string {
  const stored = readLocal(DEVICE_SECRET_KEY);
  if (stored && DEVICE_SECRET_PATTERN.test(stored)) return stored;
  if (memoryDeviceSecret) return memoryDeviceSecret;
  const generated = bytesToBase64(randomBytes(DEVICE_SECRET_BYTES));
  writeLocal(DEVICE_SECRET_KEY, generated);
  const persisted = readLocal(DEVICE_SECRET_KEY);
  if (persisted && DEVICE_SECRET_PATTERN.test(persisted)) return persisted;
  memoryDeviceSecret = generated;
  return generated;
}

function encryptionSalt(pin: string): Uint8Array<ArrayBuffer> {
  let salt = saltCache.get(pin);
  if (!salt) {
    salt = randomBytes(SALT_BYTES);
    saltCache.set(pin, salt);
  }
  return salt;
}

async function vaultKey(pin: string, salt: Uint8Array<ArrayBuffer>, legacy = false): Promise<CryptoKey> {
  const cryptoApi = subtle();
  if (!cryptoApi) throw new Error('Web Crypto غير متاح في هذه البيئة.');
  const secret = legacy ? LEGACY_FINGERPRINT : deviceSecret();
  // The device secret is part of the cache id so a re-generated secret can never reuse a
  // stale key from the previous one.
  const cacheId = `${legacy ? 'legacy' : 'device'}|${secret}|${pin}|${bytesToBase64(salt)}`;
  let cached = keyCache.get(cacheId);
  if (!cached) {
    cached = (async () => {
      const materialText = legacy
        ? `${LEGACY_FINGERPRINT}\u0000${pin}`
        : `${KDF_CONTEXT}\u0000${secret}\u0000${pin}`;
      const material = new TextEncoder().encode(materialText);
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

// A wrong PIN or a different device secret makes AES-GCM authentication fail, so null is
// returned. Only a payload that cannot be opened by the current key falls back to the
// legacy derivation, which keeps pre-upgrade data accessible without weakening new writes.
export async function decryptText(raw: string, pin = ''): Promise<string | null> {
  const envelope = parseEnvelope(raw);
  if (!envelope) return raw;
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const data = base64ToBytes(envelope.data);
  for (const legacy of [false, true]) {
    try {
      const key = await vaultKey(pin, salt, legacy);
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, data);
      return new TextDecoder().decode(plain);
    } catch {
      // Try the legacy derivation, then report the payload as unreadable.
    }
  }
  return null;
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
