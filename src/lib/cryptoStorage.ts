// Encrypted local storage for Velox AI.
//
// On Android everything sensitive that reaches localStorage (Supabase session tokens and the
// cached conversation history) is sealed by VeloxKeystorePlugin: an AES-256-GCM key generated
// inside AndroidKeyStore that never crosses the bridge. On the web the same payloads are sealed
// with Web Crypto instead, using a key derived with PBKDF2-SHA512 (100,000 iterations) from a
// random per-device secret — generated once, stored under its own localStorage key and never
// compiled into the bundle — combined with the user's PIN when one is configured.
//
// When a PIN is configured on Android the two layers are stacked: the payload is first sealed
// with a PBKDF2-SHA512(PIN) key (wrong PIN fails AES-GCM authentication), then that ciphertext
// is sealed again by AndroidKeyStore. Opening the device or exporting the keystore key is not
// enough — the PIN is still required to open the inner envelope.
//
// Payloads sealed by older builds (static fingerprint derivation) remain readable through a
// legacy-only derivation; new writes always use the device secret. Old envelopes are migrated
// to the native keystore only after decrypt → re-encrypt → decrypt verification, keeping a
// backup copy of the original envelope forever. Migration writes the backup first, verifies
// the replacement by decrypting it back, and rolls back to the original bytes on any failure;
// restoreEnvelopeFromBackup() recovers the original if the process dies mid-migration.

import { Capacitor, registerPlugin } from '@capacitor/core';

const DEVICE_SECRET_KEY = 'velox-vault-device-secret-v1';
const DEVICE_SECRET_BYTES = 32;
const DEVICE_SECRET_PATTERN = /^[A-Za-z0-9+/]{40,}={0,2}$/;
const KDF_CONTEXT = 'velox-ai::local-vault::v2';
// Legacy derivation input. Read-only: it must never be used to seal new payloads.
const LEGACY_FINGERPRINT = 'velox-ai::local-vault::v1';
const ENVELOPE_TAG = 'velox-aes-gcm-v1';
const KEYSTORE_TAG = 'velox-keystore-v1';
const ENVELOPE_VERSION = 1;
const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BITS = 256;
const BACKUP_PREFIX = 'velox-vault-pre-keystore-backup:';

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

export interface KeystoreEnvelope {
  tag: typeof KEYSTORE_TAG;
  v: number;
  alg: 'AES-GCM';
  key: 'AndroidKeyStore';
  data: string;
  // Present when the keystore payload is itself a PBKDF2(PIN) envelope (double encryption).
  pin?: true;
  kdf?: 'PBKDF2-SHA512';
  iter?: number;
}

interface VeloxKeystorePlugin {
  encrypt(options: { plaintext: string }): Promise<{ ciphertext?: string }>;
  decrypt(options: { ciphertext: string }): Promise<{ plaintext?: string }>;
  // Present in current Android builds; optional so older native shells still type-check.
  getSecurityInfo?: () => Promise<Partial<KeystoreSecurityInfo>>;
  // Native setAlarmClock path (VeloxAlarmScheduler). Optional so older shells type-check.
  scheduleAlarm?: (options: { id: number; atMs: number; title?: string; body?: string }) => Promise<{ id?: number; atMs?: number; scheduled?: boolean }>;
  cancelAlarm?: (options: { id: number }) => Promise<{ id?: number; cancelled?: boolean }>;
}

// Dedicated diagnostic plugin for the 10-second test alarm (VeloxAlarmPlugin.java).
export interface VeloxAlarmPlugin {
  scheduleTestAlarm(options?: { id?: number; delayMs?: number; title?: string; body?: string }): Promise<{
    id?: number;
    delayMs?: number;
    triggerAtMs?: number;
    canPostNotifications?: boolean;
    canScheduleExactAlarms?: boolean;
    scheduled?: boolean;
  }>;
  // Production absolute-time arming (epoch ms as JS number; read via getDouble).
  scheduleAlarm(options: { id: number; atMs: number; title?: string; body?: string }): Promise<{
    id?: number;
    atMs?: number;
    scheduled?: boolean;
  }>;
  cancelAlarm(options: { id: number }): Promise<{ id?: number; cancelled?: boolean }>;
  diagnose(): Promise<{ canPostNotifications?: boolean; canScheduleExactAlarms?: boolean; sdkInt?: number; nowMs?: number }>;
  // Silent sticky foreground keep-alive (VeloxKeepAliveService).
  startKeepAlive(): Promise<{ started?: boolean }>;
  stopKeepAlive(): Promise<{ stopped?: boolean }>;
}

export const veloxAlarmPlugin = registerPlugin<VeloxAlarmPlugin>('VeloxAlarm');

// What AndroidKeyStore verified about the vault key. `hardwareBackedKnown` is false when the
// check itself failed; a failed check is never reported as hardware-backed.
export interface KeystoreSecurityInfo {
  hardwareBacked: boolean;
  securityLevel: 'STRONGBOX' | 'TRUSTED_ENVIRONMENT' | 'SOFTWARE' | 'UNKNOWN';
  hardwareBackedKnown: boolean;
}

// Native engine contracts. `engine` parameters exist so hosts and tests can inject a cipher
// without a real AndroidKeyStore; production callers never pass one.
export interface KeystoreEngine {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

const nativePlugin = registerPlugin<VeloxKeystorePlugin>('VeloxKeystore');

const nativeEngine: KeystoreEngine = {
  async encrypt(plaintext) {
    const result = await nativePlugin.encrypt({ plaintext });
    if (!result || typeof result.ciphertext !== 'string' || !result.ciphertext) {
      throw new Error('VeloxKeystore.encrypt returned no ciphertext');
    }
    return result.ciphertext;
  },
  async decrypt(ciphertext) {
    const result = await nativePlugin.decrypt({ ciphertext });
    if (!result || typeof result.plaintext !== 'string') {
      throw new Error('VeloxKeystore.decrypt returned no plaintext');
    }
    return result.plaintext;
  },
};

export function nativeKeystoreAvailable(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

const UNKNOWN_SECURITY_INFO: KeystoreSecurityInfo = {
  hardwareBacked: false,
  securityLevel: 'UNKNOWN',
  hardwareBackedKnown: false,
};

// Reports the vault key's real protection level as verified by AndroidKeyStore (KeyInfo):
// StrongBox, TEE, software-only, or unknown when the check could not run / is unsupported.
// Anything unverifiable stays UNKNOWN — it is never upgraded to hardware-backed by guesswork.
export async function nativeKeystoreSecurityInfo(): Promise<KeystoreSecurityInfo> {
  if (!nativeKeystoreAvailable() || typeof nativePlugin.getSecurityInfo !== 'function') {
    return UNKNOWN_SECURITY_INFO;
  }
  try {
    const reported = await nativePlugin.getSecurityInfo();
    const level = reported?.securityLevel;
    const securityLevel: KeystoreSecurityInfo['securityLevel'] =
      level === 'STRONGBOX' || level === 'TRUSTED_ENVIRONMENT' || level === 'SOFTWARE'
        ? level
        : 'UNKNOWN';
    const hardwareBackedKnown = reported?.hardwareBackedKnown === true && securityLevel !== 'UNKNOWN';
    return {
      hardwareBacked: hardwareBackedKnown && reported?.hardwareBacked === true,
      securityLevel: hardwareBackedKnown ? securityLevel : 'UNKNOWN',
      hardwareBackedKnown,
    };
  } catch {
    return UNKNOWN_SECURITY_INFO;
  }
}

export interface MigrationResult {
  migrated: boolean;
  reason: string;
  envelope: string | null;
  backup: string | null;
  backupKey?: string;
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

function parseKeystoreEnvelope(raw: string | null | undefined): KeystoreEnvelope | null {
  if (!raw || !raw.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<KeystoreEnvelope>;
    const pinWrapped = parsed?.pin === true;
    if (
      parsed &&
      parsed.tag === KEYSTORE_TAG &&
      parsed.v === ENVELOPE_VERSION &&
      parsed.alg === 'AES-GCM' &&
      parsed.key === 'AndroidKeyStore' &&
      typeof parsed.data === 'string' &&
      parsed.data.length > 0 &&
      (parsed.pin === undefined || parsed.pin === true) &&
      (!pinWrapped ||
        (parsed.kdf === 'PBKDF2-SHA512' && typeof parsed.iter === 'number' && parsed.iter >= 10_000))
    ) {
      return parsed as KeystoreEnvelope;
    }
  } catch {
    return null;
  }
  return null;
}

export function isEncrypted(raw: string | null | undefined): boolean {
  return parseEnvelope(raw) !== null || parseKeystoreEnvelope(raw) !== null;
}

async function sealCipherEnvelope(plain: string, pin: string): Promise<string> {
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

async function openCipherEnvelope(raw: string, pin: string): Promise<string | null> {
  const envelope = parseEnvelope(raw);
  if (!envelope) return null;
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

function keystoreEnvelope(data: string, pin: string): KeystoreEnvelope {
  return {
    tag: KEYSTORE_TAG,
    v: ENVELOPE_VERSION,
    alg: 'AES-GCM',
    key: 'AndroidKeyStore',
    data,
    ...(pin ? { pin: true as const, kdf: 'PBKDF2-SHA512' as const, iter: PBKDF2_ITERATIONS } : {}),
  };
}

async function encryptWith(engine: KeystoreEngine | null, plain: string, pin: string): Promise<string> {
  if (engine) {
    // Double encryption when a PIN is configured: PBKDF2-SHA512(PIN) seals the payload first
    // (AES-GCM authentication fails on a wrong PIN), then AndroidKeyStore seals that ciphertext
    // with its non-exportable hardware key. Both layers must be opened to read the data.
    const inner = pin ? await sealCipherEnvelope(plain, pin) : plain;
    return JSON.stringify(keystoreEnvelope(await engine.encrypt(inner), pin));
  }
  return sealCipherEnvelope(plain, pin);
}

export async function encryptText(plain: string, pin = '', engine?: KeystoreEngine): Promise<string> {
  return encryptWith(engine ?? (nativeKeystoreAvailable() ? nativeEngine : null), plain, pin);
}

// A wrong PIN or a different device secret makes AES-GCM authentication fail, so null is
// returned. Only a payload that cannot be opened by the current key falls back to the
// legacy derivation. Keystore envelopes require the native engine; PIN-wrapped ones also
// require the correct PIN even while the device (and keystore) is unlocked.
async function decryptWith(engine: KeystoreEngine | null, raw: string, pin: string): Promise<string | null> {
  const stored = parseKeystoreEnvelope(raw);
  if (stored) {
    if (!engine) return null;
    try {
      const inner = await engine.decrypt(stored.data);
      return stored.pin ? openCipherEnvelope(inner, pin) : inner;
    } catch {
      return null;
    }
  }
  if (!parseEnvelope(raw)) return raw;
  return openCipherEnvelope(raw, pin);
}

export async function decryptText(raw: string, pin = '', engine?: KeystoreEngine): Promise<string | null> {
  return decryptWith(engine ?? (nativeKeystoreAvailable() ? nativeEngine : null), raw, pin);
}

export async function encryptJson(value: unknown, pin = '', engine?: KeystoreEngine): Promise<string> {
  return encryptText(JSON.stringify(value), pin, engine);
}

export async function decryptJson<T>(raw: string, pin = '', engine?: KeystoreEngine): Promise<T | null> {
  const text = await decryptText(raw, pin, engine);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function migrateWith(
  engine: KeystoreEngine,
  raw: string,
  pin: string,
): Promise<{ envelope: string; plaintext: string } | null> {
  const stored = parseKeystoreEnvelope(raw);
  let plaintext: string | null;
  if (stored) {
    // Single-layer keystore envelope being upgraded to the PIN-wrapped form.
    if (stored.pin) return null;
    try {
      plaintext = await engine.decrypt(stored.data);
    } catch {
      return null;
    }
  } else {
    plaintext = await decryptWith(null, raw, pin);
  }
  if (plaintext === null) return null;
  const inner = pin ? await sealCipherEnvelope(plaintext, pin) : plaintext;
  const sealed = await engine.encrypt(inner);
  if ((await engine.decrypt(sealed)) !== inner) return null;
  if (pin && (await openCipherEnvelope(inner, pin)) !== plaintext) return null;
  return { envelope: JSON.stringify(keystoreEnvelope(sealed, pin)), plaintext };
}

const skip = (reason: string, raw: string | null): MigrationResult => ({
  migrated: false,
  reason,
  envelope: raw,
  backup: null,
});

// Re-seals one envelope with the native keystore (double-sealed with the PIN when provided)
// and verifies the round-trip against the exact original plaintext before reporting success.
// The original envelope is returned as `backup`; nothing is deleted here.
export async function migrateEnvelopeToKeystore(
  raw: string | null | undefined,
  pin = '',
  engine?: KeystoreEngine,
): Promise<MigrationResult> {
  if (!raw) return skip('empty', null);
  const handle = engine ?? (nativeKeystoreAvailable() ? nativeEngine : null);
  if (!handle) return skip('native-unavailable', raw);
  const stored = parseKeystoreEnvelope(raw);
  if (stored && (!pin || stored.pin)) return skip('already-native', raw);
  if (!stored && !parseEnvelope(raw)) return skip('not-encrypted', raw);
  try {
    const migrated = await migrateWith(handle, raw, pin);
    if (!migrated) return skip('decrypt-or-verify-failed', raw);
    return { migrated: true, reason: 'migrated', envelope: migrated.envelope, backup: raw };
  } catch {
    return skip('migration-error', raw);
  }
}

// Android-only in production. Keeps the original bytes under a dedicated backup key, writes
// the migrated envelope, reads it back, and re-decrypts it to prove 100% integrity. Any
// mismatch restores the original value; the old device secret and the backup are never removed.
// A single-layer keystore envelope is upgraded to the PIN-wrapped form when a PIN is supplied.
export async function migrateStoredEnvelope(
  storageKey: string,
  pin = '',
  engine?: KeystoreEngine,
): Promise<MigrationResult> {
  const handle = engine ?? (nativeKeystoreAvailable() ? nativeEngine : null);
  if (!handle) return skip('native-unavailable', null);
  const raw = readLocal(storageKey);
  if (!raw) return skip('empty', null);
  const stored = parseKeystoreEnvelope(raw);
  if (stored && (!pin || stored.pin)) return skip('already-native', raw);
  if (!stored && !parseEnvelope(raw)) return skip('not-encrypted', raw);

  const backupKey = `${BACKUP_PREFIX}${storageKey}`;
  let backup = readLocal(backupKey);
  if (!backup) {
    writeLocal(backupKey, raw);
    backup = readLocal(backupKey);
    if (backup !== raw) return { migrated: false, reason: 'backup-failed', envelope: raw, backup: null, backupKey };
  }

  let migrated: { envelope: string; plaintext: string } | null = null;
  try {
    migrated = await migrateWith(handle, raw, pin);
  } catch {
    migrated = null;
  }
  if (!migrated) return { migrated: false, reason: 'decrypt-or-verify-failed', envelope: raw, backup, backupKey };

  writeLocal(storageKey, migrated.envelope);
  const readBack = readLocal(storageKey);
  let verified = false;
  if (readBack === migrated.envelope) {
    verified = (await decryptWith(handle, readBack, pin)) === migrated.plaintext;
  }
  if (!verified) {
    writeLocal(storageKey, raw);
    return { migrated: false, reason: 'write-verify-failed', envelope: raw, backup, backupKey };
  }
  return { migrated: true, reason: 'migrated', envelope: migrated.envelope, backup, backupKey };
}

export interface RestoreResult {
  restored: boolean;
  reason: 'restored' | 'no-backup' | 'backup-unreadable' | 'write-failed';
}

// Crash recovery for an interrupted migration: puts the pre-migration backup back only after
// confirming it still decrypts, so a partially rewritten value can never lose data.
export async function restoreEnvelopeFromBackup(
  storageKey: string,
  pin = '',
  engine?: KeystoreEngine,
): Promise<RestoreResult> {
  const handle = engine ?? (nativeKeystoreAvailable() ? nativeEngine : null);
  const backup = readLocal(`${BACKUP_PREFIX}${storageKey}`);
  if (!backup) return { restored: false, reason: 'no-backup' };
  if ((await decryptWith(handle, backup, pin)) === null) return { restored: false, reason: 'backup-unreadable' };
  writeLocal(storageKey, backup);
  if (readLocal(storageKey) !== backup) return { restored: false, reason: 'write-failed' };
  return { restored: true, reason: 'restored' };
}
