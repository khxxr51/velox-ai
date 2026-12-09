#!/usr/bin/env node
// Automated security regression checks for the Velox API surface and local vault.
//
// Runs on plain standard Node (no experimental flags). The Vercel handlers are executed
// in-process with mock req/res objects. Supabase is replaced by a deterministic fetch
// interceptor, so the suite needs no network, no live project and no secrets.
//
// These are unit/integration tests of OUR logic against mocks. They are not proof of the
// live Supabase / Vercel / Android environment.
//
// Run with: npm run test:security

import path from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');

let passed = 0;
const failures = [];

function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failures.push(name);
    console.error(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

// ---------- localStorage shim (cryptoStorage runs in the browser) ----------

const memoryStore = new Map();
globalThis.localStorage = {
  getItem: (key) => (memoryStore.has(key) ? memoryStore.get(key) : null),
  setItem: (key, value) => {
    memoryStore.set(key, String(value));
  },
  removeItem: (key) => {
    memoryStore.delete(key);
  },
  clear: () => memoryStore.clear(),
  key: (index) => Array.from(memoryStore.keys())[index] ?? null,
  get length() {
    return memoryStore.size;
  },
};

// ---------- deterministic Supabase stand-in ----------

// Handlers read these lazily, so they can be changed between scenarios.
process.env.SUPABASE_URL = 'https://bzuffzoguoknpkfygbuf.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key-0123456789abcdef';
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

// check_rate_limit RPC behaviour for the next scenario: 'allowed' | 'limited' | 'error' | 'bad'
let rpcMode = 'allowed';

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// ---------- JWT fixtures (Supabase access tokens are JWTs) ----------

const nowSec = Math.floor(Date.now() / 1000);
const b64u = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const makeJwt = (payload) =>
  `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u(payload)}.${Buffer.from('test-signature').toString('base64url')}`;
const subOf = (token) => {
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub ?? null;
  } catch {
    return null;
  }
};

const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';

const VALID_TOKEN = makeJwt({ sub: OWNER_ID, exp: nowSec + 3600 });
const EXPIRED_TOKEN = makeJwt({ sub: OWNER_ID, exp: nowSec - 60 });
const REVOKED_TOKEN = makeJwt({ sub: OWNER_ID, exp: nowSec + 3600, jti: 'revoked' });
const LIMITED_TOKEN = makeJwt({ sub: 'rate-limited-user', exp: nowSec + 3600 });
const RPC_FAIL_TOKEN = makeJwt({ sub: 'rpc-failure-user', exp: nowSec + 3600 });
const NO_KEY_TOKEN = makeJwt({ sub: 'no-service-key-user', exp: nowSec + 3600 });
const IMAGE_TOKEN = makeJwt({ sub: 'image-user', exp: nowSec + 3600 });
const MEMORY_TOKEN = makeJwt({ sub: 'memory-limit-user', exp: nowSec + 3600 });

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input?.url ?? String(input);
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return realFetch(input, init);
  }
  if (!parsed.hostname.endsWith('supabase.co')) return realFetch(input, init);

  if (parsed.pathname === '/auth/v1/user') {
    const authorization = new Headers(init.headers || {}).get('authorization') || '';
    const token = authorization.replace(/^Bearer\s+/i, '');
    if (token === REVOKED_TOKEN) return jsonResponse(401, { error: 'invalid_token' });
    const sub = subOf(token);
    if (!sub) return jsonResponse(401, { error: 'invalid_token' });
    return jsonResponse(200, { id: sub, email: `${sub}@example.com` });
  }
  if (parsed.pathname === '/rest/v1/rpc/check_rate_limit') {
    if (rpcMode === 'allowed') return jsonResponse(200, true);
    if (rpcMode === 'limited') return jsonResponse(200, false);
    if (rpcMode === 'error') return jsonResponse(500, { message: 'rpc unavailable' });
    return jsonResponse(200, null); // unreadable / non-boolean answer
  }
  if (parsed.pathname.startsWith('/rest/v1/user_chats')) {
    return jsonResponse(200, []);
  }
  return jsonResponse(404, {});
};

// ---------- handler harness ----------

function mockResponse() {
  return {
    statusCode: 0,
    payload: undefined,
    headers: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.payload = body;
      return this;
    },
    setHeader(name, value) {
      this.headers[String(name).toLowerCase()] = value;
    },
  };
}

async function callHandler(handler, request) {
  const res = mockResponse();
  await handler({ method: 'POST', body: {}, headers: {}, ...request }, res);
  return res;
}

const chatHandler = (await import(pathToFileURL(path.join(root, 'api/chat.ts')).href)).default;
const imageHandler = (await import(pathToFileURL(path.join(root, 'api/image.ts')).href)).default;
const authHandler = (await import(pathToFileURL(path.join(root, 'api/auth.ts')).href)).default;
const vault = await import(pathToFileURL(path.join(root, 'src/lib/cryptoStorage.ts')).href);

const chatBody = { messages: [{ role: 'user', content: 'hello' }] };

// ===================== /api/chat authentication =====================

const chatNoToken = await callHandler(chatHandler, { body: chatBody });
check('/api/chat rejects a request without a token (401)', chatNoToken.statusCode === 401, `got ${chatNoToken.statusCode}`);

const chatStaticHeaders = await callHandler(chatHandler, {
  body: chatBody,
  headers: { 'x-velox-client': 'velox-official-app-2026', 'x-velox-secret': 'any-value' },
});
check(
  '/api/chat rejects X-Velox-Client / X-Velox-Secret alone (401)',
  chatStaticHeaders.statusCode === 401,
  `got ${chatStaticHeaders.statusCode}`,
);

const chatOpaque = await callHandler(chatHandler, {
  body: chatBody,
  headers: { authorization: 'Bearer valid-test-token' },
});
check('/api/chat rejects a non-JWT Bearer token (401)', chatOpaque.statusCode === 401, `got ${chatOpaque.statusCode}`);

const chatExpired = await callHandler(chatHandler, {
  body: chatBody,
  headers: { authorization: `Bearer ${EXPIRED_TOKEN}` },
});
check('/api/chat rejects an expired JWT locally (401)', chatExpired.statusCode === 401, `got ${chatExpired.statusCode}`);

const chatRevoked = await callHandler(chatHandler, {
  body: chatBody,
  headers: { authorization: `Bearer ${REVOKED_TOKEN}` },
});
check('/api/chat rejects a revoked token via Supabase (401)', chatRevoked.statusCode === 401, `got ${chatRevoked.statusCode}`);

// Service role key is still deleted here: must fail closed, never allow.
const chatNoKey = await callHandler(chatHandler, {
  body: chatBody,
  headers: { authorization: `Bearer ${NO_KEY_TOKEN}` },
});
check('/api/chat answers 503 when the service key is missing (fail-closed)', chatNoKey.statusCode === 503, `got ${chatNoKey.statusCode}`);

// With a key present, exercise every RPC outcome.
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key-0123456789';

rpcMode = 'limited';
const chatLimited = await callHandler(chatHandler, {
  body: chatBody,
  headers: { authorization: `Bearer ${LIMITED_TOKEN}` },
});
check('/api/chat answers 429 when the RPC reports the limit reached', chatLimited.statusCode === 429, `got ${chatLimited.statusCode}`);

rpcMode = 'error';
const chatRpcError = await callHandler(chatHandler, {
  body: chatBody,
  headers: { authorization: `Bearer ${RPC_FAIL_TOKEN}` },
});
check('/api/chat answers 503 when the RPC fails (fail-closed)', chatRpcError.statusCode === 503, `got ${chatRpcError.statusCode}`);

rpcMode = 'bad';
const chatRpcBad = await callHandler(chatHandler, {
  body: chatBody,
  headers: { authorization: `Bearer ${RPC_FAIL_TOKEN}` },
});
check('/api/chat answers 503 when the RPC body is not a boolean (fail-closed)', chatRpcBad.statusCode === 503, `got ${chatRpcBad.statusCode}`);

rpcMode = 'allowed';
const chatAllowed = await callHandler(chatHandler, {
  body: {},
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
check(
  '/api/chat passes auth + rate limit with a verified token',
  ![401, 429, 503].includes(chatAllowed.statusCode),
  `got ${chatAllowed.statusCode}`,
);

// The per-user in-memory cap must still fire at 25 messages/minute even if the RPC allows.
let memoryLimited = false;
for (let attempt = 0; attempt < 27; attempt++) {
  const response = await callHandler(chatHandler, {
    body: {},
    headers: { authorization: `Bearer ${MEMORY_TOKEN}` },
  });
  if (response.statusCode === 429) {
    memoryLimited = true;
    break;
  }
}
check('/api/chat enforces the in-memory per-user cap (429)', memoryLimited);

// auth.ts reads the service key at cold start: if it was absent, login must answer 503.
const authLoginNoKey = await callHandler(authHandler, {
  body: { action: 'login', email: 'user@example.com', password: 'secret123' },
});
check(
  '/api/auth fails closed (503) when the service key was unavailable at startup',
  authLoginNoKey.statusCode === 503,
  `got ${authLoginNoKey.statusCode}`,
);

// ===================== /api/image authentication =====================

const imageNoToken = await callHandler(imageHandler, { body: { prompt: 'a cat' } });
check('/api/image rejects a request without a token (401)', imageNoToken.statusCode === 401, `got ${imageNoToken.statusCode}`);

const imageStaticHeaders = await callHandler(imageHandler, {
  body: { prompt: 'a cat' },
  headers: { 'x-velox-client': 'velox-official-app-2026' },
});
check('/api/image rejects the static client header alone (401)', imageStaticHeaders.statusCode === 401, `got ${imageStaticHeaders.statusCode}`);

const imageExpired = await callHandler(imageHandler, {
  body: { prompt: 'a cat' },
  headers: { authorization: `Bearer ${EXPIRED_TOKEN}` },
});
check('/api/image rejects an expired JWT locally (401)', imageExpired.statusCode === 401, `got ${imageExpired.statusCode}`);

const imageAllowed = await callHandler(imageHandler, {
  body: { prompt: 'a cat' },
  headers: { authorization: `Bearer ${IMAGE_TOKEN}` },
});
check(
  '/api/image passes auth + rate limit with a verified token',
  ![401, 429, 503].includes(imageAllowed.statusCode),
  `got ${imageAllowed.statusCode}`,
);

// ===================== /api/auth ownership =====================

const authMismatch = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: VALID_TOKEN, userId: OTHER_ID },
});
check("/api/auth rejects reading another user's chats (401)", authMismatch.statusCode === 401, `got ${authMismatch.statusCode}`);

const authOpaque = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: 'bogus-token', userId: OWNER_ID },
});
check('/api/auth rejects an unverifiable access token (401)', authOpaque.statusCode === 401, `got ${authOpaque.statusCode}`);

const authExpired = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: EXPIRED_TOKEN, userId: OWNER_ID },
});
check('/api/auth rejects an expired JWT locally (401)', authExpired.statusCode === 401, `got ${authExpired.statusCode}`);

const authRevoked = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: REVOKED_TOKEN, userId: OWNER_ID },
});
check('/api/auth rejects a revoked token via Supabase (401)', authRevoked.statusCode === 401, `got ${authRevoked.statusCode}`);

const authMatch = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: VALID_TOKEN, userId: OWNER_ID },
});
check('/api/auth accepts the token owner reading their own chats', authMatch.statusCode === 200, `got ${authMatch.statusCode}`);

// ===================== local vault (web path) =====================

const sealedWithPin = await vault.encryptJson({ hello: 'world', n: 7 }, '1234');
check('cryptoStorage rejects decryption with a wrong PIN', (await vault.decryptJson(sealedWithPin, '9999')) === null);
const openedWithPin = await vault.decryptJson(sealedWithPin, '1234');
check('cryptoStorage decrypts with the correct PIN', openedWithPin?.hello === 'world' && openedWithPin?.n === 7);

const sealedNoPin = await vault.encryptJson({ mode: 'no-pin' });
check('cryptoStorage seals a no-PIN vault with a device secret', (await vault.decryptJson(sealedNoPin))?.mode === 'no-pin');

const envelope = JSON.parse(sealedNoPin);
check(
  'cryptoStorage envelope uses AES-GCM + PBKDF2-SHA512 with 100,000 iterations',
  envelope.alg === 'AES-GCM' && envelope.kdf === 'PBKDF2-SHA512' && envelope.iter === 100000,
);

localStorage.removeItem('velox-vault-device-secret-v1');
check(
  'cryptoStorage rejects a vault sealed with a different device secret',
  (await vault.decryptJson(sealedNoPin)) === null,
);

// Pre-upgrade payloads derived from the old compiled-in fingerprint stay readable.
function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

async function legacySeal(plain, pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const material = new TextEncoder().encode(`velox-ai::local-vault::v1\u0000${pin}`);
  const baseKey = await crypto.subtle.importKey('raw', material, 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-512' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
  return JSON.stringify({
    tag: 'velox-aes-gcm-v1',
    v: 1,
    alg: 'AES-GCM',
    kdf: 'PBKDF2-SHA512',
    iter: 100000,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(sealed)),
  });
}

const legacyPayload = await legacySeal(JSON.stringify({ legacy: true }), '');
check('cryptoStorage still decrypts pre-upgrade payloads', (await vault.decryptJson(legacyPayload))?.legacy === true);

// ===================== native keystore migration (injected engine) =====================
// The Java AndroidKeyStore bridge cannot run in Node, so migration integrity is tested with
// an injected AES-GCM engine that follows the same contract as VeloxKeystorePlugin.

function makeFakeEngine() {
  const keyPromise = crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  let decryptCalls = 0;
  let failDecryptAfter = Infinity;
  return {
    failAfter(n) {
      failDecryptAfter = n;
    },
    async encrypt(plain) {
      const key = await keyPromise;
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain));
      return Buffer.concat([Buffer.from(iv), Buffer.from(sealed)]).toString('base64');
    },
    async decrypt(data) {
      decryptCalls++;
      if (decryptCalls > failDecryptAfter) throw new Error('simulated keystore failure');
      const key = await keyPromise;
      const packed = Buffer.from(data, 'base64');
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: packed.subarray(0, 12) },
        key,
        packed.subarray(12),
      );
      return new TextDecoder().decode(plain);
    },
  };
}

const MIGRATION_KEY = 'velox_ai_profiles_v3_test';
const profilePayload = JSON.stringify({ chats: [{ id: 'c1', title: 'secret chat' }], pin: '1234' });
const oldEnvelope = await vault.encryptJson(JSON.parse(profilePayload), '1234');

const engine = makeFakeEngine();
const direct = await vault.migrateEnvelopeToKeystore(oldEnvelope, '1234', engine);
check('migration re-seals an old envelope as velox-keystore-v1', direct.migrated === true && JSON.parse(direct.envelope).tag === 'velox-keystore-v1', direct.reason);
check('migration keeps the original envelope as backup', direct.backup === oldEnvelope);
check(
  'migration output decrypts to the exact original payload',
  (await engine.decrypt(JSON.parse(direct.envelope).data)) === profilePayload,
);

localStorage.setItem(MIGRATION_KEY, oldEnvelope);
const stored = await vault.migrateStoredEnvelope(MIGRATION_KEY, '1234', engine);
const storedRaw = localStorage.getItem(MIGRATION_KEY);
const backupRaw = localStorage.getItem(`velox-vault-pre-keystore-backup:${MIGRATION_KEY}`);
check('stored migration replaces the value with a keystore envelope', stored.migrated === true && JSON.parse(storedRaw).tag === 'velox-keystore-v1', stored.reason);
check('stored migration writes a backup of the original bytes', backupRaw === oldEnvelope);
check(
  'stored migration verifies the new value decrypts to the exact plaintext',
  (await engine.decrypt(JSON.parse(storedRaw).data)) === profilePayload,
);
check('stored migration leaves the old device secret untouched', localStorage.getItem('velox-vault-device-secret-v1') !== null);

// Verification failure must roll the storage value back and never lose data.
const failingEngine = makeFakeEngine();
failingEngine.failAfter(1); // 1st decrypt = migration round-trip, 2nd = stored verification
const rollbackEnvelope = await vault.encryptJson({ rollback: true }, '1234');
const ROLLBACK_KEY = 'velox_ai_profiles_rollback_test';
localStorage.setItem(ROLLBACK_KEY, rollbackEnvelope);
const rollback = await vault.migrateStoredEnvelope(ROLLBACK_KEY, '1234', failingEngine);
check('failed verification is reported, not recorded as success', rollback.migrated === false && rollback.reason === 'write-verify-failed', rollback.reason);
check(
  'failed migration restores the original stored bytes',
  localStorage.getItem(ROLLBACK_KEY) === rollbackEnvelope,
);
check(
  'failed migration keeps the backup copy',
  localStorage.getItem(`velox-vault-pre-keystore-backup:${ROLLBACK_KEY}`) === rollbackEnvelope,
);

// Web / no native engine: migration must be a no-op, never destructive.
const WEB_KEY = 'velox_ai_profiles_web_test';
localStorage.setItem(WEB_KEY, rollbackEnvelope);
const webNoop = await vault.migrateStoredEnvelope(WEB_KEY, '1234');
check('migration is skipped without a native keystore', webNoop.migrated === false && webNoop.reason === 'native-unavailable');
check('skipped migration leaves web storage untouched', localStorage.getItem(WEB_KEY) === rollbackEnvelope);

// ===================== static scans =====================

async function readIfExists(relativePath) {
  try {
    return await readFile(path.join(root, relativePath), 'utf8');
  } catch {
    return null;
  }
}

async function treeSource(dir) {
  let output = '';
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) output += await treeSource(relative);
    else if (/\.(ts|tsx|js|java)$/.test(entry.name)) output += (await readIfExists(relative)) || '';
  }
  return output;
}

const envExample = (await readIfExists('.env.example')) || '';
const clientSource = `${await treeSource('src')}\n${envExample}`.toLowerCase();
const clientLeaks = ['x-velox-client', 'x-velox-secret', 'velox_app_secret'].filter((needle) =>
  clientSource.includes(needle),
);
check('client sources and .env.example contain no static-secret references', clientLeaks.length === 0, clientLeaks.join(', '));

const androidSource = `${await readIfExists('android/app/src/main/java/com/veloxai/app/VeloxKeystorePlugin.java')}`;
check(
  'Android keystore plugin exists and never exports a JS key',
  androidSource.includes('@CapacitorPlugin(name = "VeloxKeystore")') &&
    androidSource.includes('AndroidKeyStore') &&
    !androidSource.toLowerCase().includes('getencoded'),
);

const apiSource = `${await readIfExists('api/chat.ts')}\n${await readIfExists('api/image.ts')}\n${await readIfExists('api/auth.ts')}`;
check('API sources no longer contain the bypass constant', !apiSource.includes('velox-official-app-2026'));
check(
  'token cache TTL is at most 15 seconds',
  apiSource.includes('TOKEN_CACHE_TTL_MS = 15_000') && !apiSource.includes('TOKEN_CACHE_TTL_MS = 60_000'),
);
check(
  'service role key is only read server-side',
  apiSource.includes('SUPABASE_SERVICE_ROLE_KEY') && !(await treeSource('src')).toLowerCase().includes('service_role_key'),
);

// ---------- summary ----------

if (failures.length > 0) {
  console.error(`\n${failures.length} security check(s) failed.`);
  process.exit(1);
}
console.log(`\nAll ${passed} security checks passed.`);
