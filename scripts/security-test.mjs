#!/usr/bin/env node
// Automated security regression checks for the Velox API surface and local vault.
//
// Runs on plain standard Node (no experimental flags): the TypeScript entries are bundled
// with esbuild into a temp dir first, so Node never evaluates a .ts file itself. The Vercel
// handlers are executed in-process with mock req/res objects. Supabase is replaced by a
// deterministic fetch interceptor, so the suite needs no network, no live project and no
// secrets.
//
// These are unit/integration tests of OUR logic against mocks. They are not proof of the
// live Supabase / Vercel / Android environment.
//
// Run with: npm run test:security

import { rmSync } from 'node:fs';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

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

// check_rate_limit RPC behaviour for the next scenario: 'allowed' | 'limited' | 'error' | 'bad' | 'shared'
let rpcMode = 'allowed';
// Every p_key the handlers send, so tests can assert key shape/length.
const rpcKeys = [];
// Stand-in for the public.rate_limits table: one shared store behind every simulated
// serverless instance. The fixed-window increment is atomic because the interceptor body
// runs synchronously between awaits.
const sharedCounters = new Map();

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
// Tokens added here between two requests simulate a sign-out / server-side revocation.
const revokedTokens = new Set([REVOKED_TOKEN]);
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
    if (revokedTokens.has(token)) return jsonResponse(401, { error: 'invalid_token' });
    const sub = subOf(token);
    if (!sub) return jsonResponse(401, { error: 'invalid_token' });
    return jsonResponse(200, { id: sub, email: `${sub}@example.com` });
  }
  if (parsed.pathname === '/rest/v1/rpc/check_rate_limit') {
    let rpcBody = {};
    try {
      rpcBody = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    } catch {
      rpcBody = {};
    }
    if (typeof rpcBody.p_key === 'string') rpcKeys.push(rpcBody.p_key);
    if (rpcMode === 'shared') {
      const next = (sharedCounters.get(rpcBody.p_key) || 0) + 1;
      sharedCounters.set(rpcBody.p_key, next);
      return jsonResponse(200, next <= rpcBody.p_limit);
    }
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

// The handlers are TypeScript, and this suite must run on plain `node` with no experimental
// flags on every Node version. esbuild (a devDependency) bundles each entry point into plain
// ESM in a temp dir; the suite imports that output. No .ts file is evaluated by Node itself.
const bundleDir = await mkdtemp(path.join(os.tmpdir(), 'velox-security-test-'));
process.on('exit', () => {
  try {
    rmSync(bundleDir, { recursive: true, force: true });
  } catch {
    // Temp dir cleanup is best-effort.
  }
});
await build({
  entryPoints: {
    chat: path.join(root, 'api/chat.ts'),
    image: path.join(root, 'api/image.ts'),
    auth: path.join(root, 'api/auth.ts'),
    vault: path.join(root, 'src/lib/cryptoStorage.ts'),
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outdir: bundleDir,
  logLevel: 'silent',
  // Lazily imported by /api/chat only inside generation paths; never needed by these checks.
  external: ['@google/genai'],
});

const chatHandler = (await import(pathToFileURL(path.join(bundleDir, 'chat.js')).href)).default;
const imageHandler = (await import(pathToFileURL(path.join(bundleDir, 'image.js')).href)).default;
const authHandler = (await import(pathToFileURL(path.join(bundleDir, 'auth.js')).href)).default;
const vault = await import(pathToFileURL(path.join(bundleDir, 'vault.js')).href);

// A second, independent copy of /api/chat with its own in-memory buckets. It shares the mocked
// Supabase store above exactly like a second Vercel instance shares public.rate_limits.
const chatHandlerInstanceB = (
  await import(`${pathToFileURL(path.join(bundleDir, 'chat.js')).href}?instance=b`)
).default;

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

// ===================== immediate revocation (no token cache) =====================
// A token that worked a moment ago must be rejected on its very next request once revoked.
// With a 15s cache the second request would still succeed, so these checks fail without the fix.

const CHAT_FLIP = makeJwt({ sub: 'chat-flip-user', exp: nowSec + 3600 });
const chatFlipBefore = await callHandler(chatHandler, {
  body: {},
  headers: { authorization: `Bearer ${CHAT_FLIP}` },
});
check(
  '/api/chat accepts a live token before revocation',
  chatFlipBefore.statusCode !== 401,
  `got ${chatFlipBefore.statusCode}`,
);
revokedTokens.add(CHAT_FLIP);
const chatFlipAfter = await callHandler(chatHandler, {
  body: {},
  headers: { authorization: `Bearer ${CHAT_FLIP}` },
});
check(
  '/api/chat rejects the same token immediately after revocation (401)',
  chatFlipAfter.statusCode === 401,
  `got ${chatFlipAfter.statusCode}`,
);

const IMAGE_FLIP = makeJwt({ sub: 'image-flip-user', exp: nowSec + 3600 });
const imageFlipBefore = await callHandler(imageHandler, {
  body: { prompt: 'a cat' },
  headers: { authorization: `Bearer ${IMAGE_FLIP}` },
});
check(
  '/api/image reaches business logic with a live token before revocation',
  imageFlipBefore.statusCode !== 401,
  `got ${imageFlipBefore.statusCode}`,
);
revokedTokens.add(IMAGE_FLIP);
const imageFlipAfter = await callHandler(imageHandler, {
  body: { prompt: 'a cat' },
  headers: { authorization: `Bearer ${IMAGE_FLIP}` },
});
check(
  '/api/image rejects the same token immediately after revocation (401)',
  imageFlipAfter.statusCode === 401,
  `got ${imageFlipAfter.statusCode}`,
);

const AUTH_FLIP = makeJwt({ sub: 'auth-flip-user', exp: nowSec + 3600 });
const authFlipBefore = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: AUTH_FLIP, userId: 'auth-flip-user' },
});
check(
  '/api/auth serves an owner with a live token before revocation',
  authFlipBefore.statusCode === 200,
  `got ${authFlipBefore.statusCode}`,
);
revokedTokens.add(AUTH_FLIP);
const authFlipAfter = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: AUTH_FLIP, userId: 'auth-flip-user' },
});
check(
  '/api/auth rejects the same token immediately after revocation (401)',
  authFlipAfter.statusCode === 401,
  `got ${authFlipAfter.statusCode}`,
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

// ===================== rate-limit key normalization (120-char SQL cap) =====================

rpcMode = 'allowed';
rpcKeys.length = 0;
const PLAIN_TOKEN = makeJwt({ sub: 'plain-key-user', exp: nowSec + 3600 });
await callHandler(chatHandler, { body: {}, headers: { authorization: `Bearer ${PLAIN_TOKEN}` } });
check('short rate-limit keys stay readable as scope:subject', rpcKeys[0] === 'chat:plain-key-user', rpcKeys[0]);

// A 220-char subject would produce a 225-char p_key, which check_rate_limit rejects (and
// rejects the user with it). It must be fingerprinted instead.
rpcKeys.length = 0;
const LONG_SUB = `long-${'x'.repeat(220)}`;
const LONG_TOKEN = makeJwt({ sub: LONG_SUB, exp: nowSec + 3600 });
await callHandler(chatHandler, { body: {}, headers: { authorization: `Bearer ${LONG_TOKEN}` } });
await callHandler(chatHandler, { body: {}, headers: { authorization: `Bearer ${LONG_TOKEN}` } });
check(
  'an over-long rate-limit key is replaced by scope:sha256_<32 hex>',
  /^chat:sha256_[0-9a-f]{32}$/.test(rpcKeys[0] || ''),
  rpcKeys[0],
);
check('the hashed rate-limit key is under the SQL 120-char limit', (rpcKeys[0] || '').length <= 120);
check('the fingerprint is stable for the same subject', rpcKeys[1] === rpcKeys[0]);

// ===================== parallel bursts across two instances, one shared DB =====================

rpcMode = 'shared';
sharedCounters.clear();
rpcKeys.length = 0;
const CROSS_TOKEN = makeJwt({ sub: 'cross-instance-user', exp: nowSec + 3600 });
const crossCalls = [];
for (let index = 0; index < 20; index++) {
  crossCalls.push(callHandler(chatHandler, { body: {}, headers: { authorization: `Bearer ${CROSS_TOKEN}` } }));
  crossCalls.push(callHandler(chatHandlerInstanceB, { body: {}, headers: { authorization: `Bearer ${CROSS_TOKEN}` } }));
}
const crossResults = await Promise.all(crossCalls);
const crossLimited = crossResults.filter((response) => response.statusCode === 429).length;
check(
  'two instances on one shared counter allow exactly 25/min under a parallel 40-request burst',
  crossLimited === 15,
  `limited=${crossLimited} (expected 15 of 40)`,
);
check(
  'every parallel request reached the shared counter (40 atomic increments)',
  sharedCounters.get('chat:cross-instance-user') === 40,
  String(sharedCounters.get('chat:cross-instance-user')),
);
check(
  'parallel request keys are never over 120 chars',
  rpcKeys.every((key) => key.length <= 120),
);

// Different users firing at the same time must not consume each other's quota.
sharedCounters.clear();
const PARALLEL_USERS = Array.from({ length: 10 }, (_, index) =>
  makeJwt({ sub: `parallel-user-${index}`, exp: nowSec + 3600 }),
);
const parallelCalls = [];
for (const token of PARALLEL_USERS) {
  for (let index = 0; index < 5; index++) {
    parallelCalls.push(callHandler(chatHandler, { body: {}, headers: { authorization: `Bearer ${token}` } }));
  }
}
const parallelResults = await Promise.all(parallelCalls);
check(
  '50 parallel requests from 10 different users are all admitted (no cross-user starvation)',
  parallelResults.every((response) => response.statusCode !== 429),
);
check(
  'the shared DB keeps an isolated counter per user',
  sharedCounters.size === 10 && Array.from(sharedCounters.values()).every((count) => count === 5),
);
rpcMode = 'allowed';

// auth.ts reads the service key at cold start: if it was absent, login must answer 503.
const authLoginNoKey = await callHandler(authHandler, {
  body: { action: 'login', email: 'user@example.com', password: 'secret123' },
});
check(
  '/api/auth fails closed (503) when the service key was unavailable at startup',
  authLoginNoKey.statusCode === 503,
  `got ${authLoginNoKey.statusCode}`,
);

// Fresh auth module imported after the service key exists, so the RPC path is live.
const keyedAuthHandler = (
  await import(`${pathToFileURL(path.join(bundleDir, 'auth.js')).href}?keyed=1`)
).default;
rpcKeys.length = 0;
await callHandler(keyedAuthHandler, {
  body: { action: 'login', email: 'user@example.com', password: 'secret123' },
  headers: { 'x-real-ip': `2001:db8:${'f'.repeat(120)}` },
});
check(
  '/api/auth fingerprints over-long client identities instead of letting the SQL reject them',
  /^auth:sha256_[0-9a-f]{32}$/.test(rpcKeys[0] || ''),
  rpcKeys[0],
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

// ===================== PIN + AndroidKeyStore double encryption =====================

const engine = makeFakeEngine();
const doubleSealed = await vault.encryptJson(JSON.parse(profilePayload), '1234', engine);
const doubleEnvelope = JSON.parse(doubleSealed);
check(
  'PIN vault on Android uses a keystore envelope marked pin:true',
  doubleEnvelope.tag === 'velox-keystore-v1' &&
    doubleEnvelope.pin === true &&
    doubleEnvelope.kdf === 'PBKDF2-SHA512' &&
    doubleEnvelope.iter === 100000,
);
const innerRaw = await engine.decrypt(doubleEnvelope.data);
check(
  'the keystore layer wraps a PBKDF2-SHA512(PIN) envelope, not plaintext',
  JSON.parse(innerRaw).tag === 'velox-aes-gcm-v1' &&
    JSON.parse(innerRaw).iter === 100000 &&
    !innerRaw.includes('secret chat'),
);
check(
  'the correct PIN opens the double-encrypted vault',
  JSON.stringify(await vault.decryptJson(doubleSealed, '1234', engine)) === profilePayload,
);
check(
  'a wrong PIN is rejected even while the device/keystore is unlocked',
  (await vault.decryptJson(doubleSealed, '0000', engine)) === null,
);
check(
  'a missing PIN is rejected even while the device/keystore is unlocked',
  (await vault.decryptJson(doubleSealed, '', engine)) === null,
);
const noPinSealed = await vault.encryptJson({ open: true }, '', engine);
check(
  'a no-PIN Android vault stays a single keystore layer',
  JSON.parse(noPinSealed).pin === undefined && (await vault.decryptJson(noPinSealed, '', engine))?.open === true,
);

// ===================== native keystore migration (injected engine) =====================
// The Java AndroidKeyStore bridge cannot run in Node, so migration integrity is tested with
// an injected AES-GCM engine that follows the same contract as VeloxKeystorePlugin.

const direct = await vault.migrateEnvelopeToKeystore(oldEnvelope, '1234', engine);
check(
  'migration re-seals an old envelope as a PIN-wrapped velox-keystore-v1',
  direct.migrated === true && JSON.parse(direct.envelope).tag === 'velox-keystore-v1' && JSON.parse(direct.envelope).pin === true,
  direct.reason,
);
check('migration keeps the original envelope as backup', direct.backup === oldEnvelope);
check(
  'migration wraps a PBKDF2(PIN) envelope inside the keystore layer',
  JSON.parse(await engine.decrypt(JSON.parse(direct.envelope).data)).tag === 'velox-aes-gcm-v1',
);
check(
  'migration output decrypts to the exact original payload with the PIN',
  (await vault.decryptText(direct.envelope, '1234', engine)) === profilePayload,
);
check(
  'migration output rejects the wrong PIN even with the keystore open',
  (await vault.decryptText(direct.envelope, '9999', engine)) === null,
);

localStorage.setItem(MIGRATION_KEY, oldEnvelope);
const stored = await vault.migrateStoredEnvelope(MIGRATION_KEY, '1234', engine);
const storedRaw = localStorage.getItem(MIGRATION_KEY);
const backupRaw = localStorage.getItem(`velox-vault-pre-keystore-backup:${MIGRATION_KEY}`);
check(
  'stored migration replaces the value with a PIN-wrapped keystore envelope',
  stored.migrated === true && JSON.parse(storedRaw).tag === 'velox-keystore-v1' && JSON.parse(storedRaw).pin === true,
  stored.reason,
);
check('stored migration writes a backup of the original bytes', backupRaw === oldEnvelope);
check(
  'stored migration verifies the new value decrypts to the exact plaintext',
  JSON.stringify(await vault.decryptJson(storedRaw, '1234', engine)) === profilePayload,
);
check(
  'stored PIN-wrapped value rejects the wrong PIN',
  (await vault.decryptJson(storedRaw, '9999', engine)) === null,
);
check('stored migration leaves the old device secret untouched', localStorage.getItem('velox-vault-device-secret-v1') !== null);
check(
  're-running migration on a PIN-wrapped value is a no-op',
  (await vault.migrateStoredEnvelope(MIGRATION_KEY, '1234', engine)).reason === 'already-native',
);

// A single-layer keystore envelope (no PIN yet) is upgraded once the user sets a PIN.
const UPGRADE_KEY = 'velox_ai_profiles_upgrade_test';
const singleLayer = await vault.encryptJson({ upgrade: true }, '', engine);
localStorage.setItem(UPGRADE_KEY, singleLayer);
const upgraded = await vault.migrateStoredEnvelope(UPGRADE_KEY, '1234', engine);
const upgradedRaw = localStorage.getItem(UPGRADE_KEY);
check(
  'migration upgrades a single-layer keystore envelope to PIN-wrapped',
  upgraded.migrated === true && JSON.parse(upgradedRaw).pin === true,
  upgraded.reason,
);
check(
  'the upgrade keeps the single-layer value as backup',
  localStorage.getItem(`velox-vault-pre-keystore-backup:${UPGRADE_KEY}`) === singleLayer,
);
check(
  'the upgraded value needs the PIN to open',
  (await vault.decryptJson(upgradedRaw, '1234', engine))?.upgrade === true &&
    (await vault.decryptJson(upgradedRaw, '0000', engine)) === null,
);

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

// An engine failure mid-migration must abort without touching the stored value.
const ABORT_KEY = 'velox_ai_profiles_abort_test';
const abortEnvelope = await vault.encryptJson({ abort: true }, '1234');
localStorage.setItem(ABORT_KEY, abortEnvelope);
const explodingEngine = {
  async encrypt() {
    throw new Error('simulated process kill during re-encryption');
  },
  async decrypt() {
    throw new Error('simulated process kill during decryption');
  },
};
const aborted = await vault.migrateStoredEnvelope(ABORT_KEY, '1234', explodingEngine);
check(
  'an aborted migration keeps the original value',
  aborted.migrated === false && localStorage.getItem(ABORT_KEY) === abortEnvelope,
  aborted.reason,
);
check(
  'an aborted migration keeps the backup for recovery',
  localStorage.getItem(`velox-vault-pre-keystore-backup:${ABORT_KEY}`) === abortEnvelope,
);

// Interruption recovery: the process died after the backup was written but before the new
// value was verified, leaving an unreadable primary value. Restore must bring the data back.
const CRASH_KEY = 'velox_ai_profiles_crash_test';
const crashOriginal = await vault.encryptJson({ crash: true }, '1234');
localStorage.setItem(`velox-vault-pre-keystore-backup:${CRASH_KEY}`, crashOriginal);
localStorage.setItem(CRASH_KEY, '{"tag":"velox-keystore-v1","v":1');
check(
  'interrupted migration leaves the primary value unreadable',
  (await vault.decryptJson(localStorage.getItem(CRASH_KEY), '1234', engine)) === null,
);
const restored = await vault.restoreEnvelopeFromBackup(CRASH_KEY, '1234', engine);
check('restore from backup reports success', restored.restored === true && restored.reason === 'restored');
check('restore rewrites the exact original bytes', localStorage.getItem(CRASH_KEY) === crashOriginal);
check(
  'restored data decrypts with the correct PIN',
  (await vault.decryptJson(localStorage.getItem(CRASH_KEY), '1234', engine))?.crash === true,
);
check(
  'restore refuses when no backup exists',
  (await vault.restoreEnvelopeFromBackup('velox_ai_profiles_no_backup_test', '1234', engine)).reason === 'no-backup',
);
localStorage.setItem('velox-vault-pre-keystore-backup:velox_ai_profiles_wrong_pin_test', crashOriginal);
const wrongPinRestore = await vault.restoreEnvelopeFromBackup('velox_ai_profiles_wrong_pin_test', '0000', engine);
check(
  'restore refuses a backup that does not decrypt with the given PIN',
  wrongPinRestore.restored === false && wrongPinRestore.reason === 'backup-unreadable',
);

// Web / no native engine: migration must be a no-op, never destructive.
const WEB_KEY = 'velox_ai_profiles_web_test';
localStorage.setItem(WEB_KEY, rollbackEnvelope);
const webNoop = await vault.migrateStoredEnvelope(WEB_KEY, '1234');
check('migration is skipped without a native keystore', webNoop.migrated === false && webNoop.reason === 'native-unavailable');
check('skipped migration leaves web storage untouched', localStorage.getItem(WEB_KEY) === rollbackEnvelope);

// ===================== live RLS check (separate Supabase test project only) =====================
// This one runs against a real database, so it only executes when a dedicated TEST project
// with dedicated TEST accounts is configured. Pointing it at the production project is
// refused: the markers it writes must never land in real user data.
//
// The test only ever touches the TEST accounts' own rows (RLS requires auth.uid() = user_id).
// Before writing, the owner's existing row is snapshotted; the exact chats_data/updated_at are
// restored inside a finally block — even if an assertion throws — and the restore is then
// verified by re-reading the row, not merely reported.

const rls = {
  url: (process.env.SUPABASE_TEST_URL || '').trim().replace(/\/+$/, ''),
  anonKey: (process.env.SUPABASE_TEST_ANON_KEY || '').trim(),
  idA: (process.env.SUPABASE_TEST_USER_A_ID || '').trim(),
  tokenA: (process.env.SUPABASE_TEST_USER_A_TOKEN || '').trim(),
  idB: (process.env.SUPABASE_TEST_USER_B_ID || '').trim(),
  tokenB: (process.env.SUPABASE_TEST_USER_B_TOKEN || '').trim(),
};

const hostOf = (value) => {
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
};
const rlsHost = hostOf(rls.url);
const productionHost = hostOf(process.env.SUPABASE_URL || '');

if (!rls.url || !rls.anonKey || !rls.idA || !rls.tokenA || !rls.idB || !rls.tokenB) {
  console.log(
    'SKIP  live RLS isolation test — no separate Supabase test project configured ' +
      '(set SUPABASE_TEST_URL, SUPABASE_TEST_ANON_KEY and SUPABASE_TEST_USER_A_ID/TOKEN, ' +
      'SUPABASE_TEST_USER_B_ID/TOKEN to run it).',
  );
} else if (!rlsHost) {
  console.log('SKIP  live RLS isolation test — SUPABASE_TEST_URL is not a valid URL.');
} else if (productionHost && rlsHost === productionHost) {
  console.log(
    'SKIP  live RLS isolation test — SUPABASE_TEST_URL points at the production project; ' +
      'refusing to write to live user data.',
  );
} else if (rls.idA === rls.idB) {
  console.log('SKIP  live RLS isolation test — SUPABASE_TEST_USER_A_ID and _B_ID must be two distinct test accounts.');
} else {
  // realFetch bypasses the deterministic supabase.co interceptor above.
  const rest = `${rls.url}/rest/v1/user_chats`;
  const asUser = (token) => ({
    apikey: rls.anonKey,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  });
  const ownerFilter = `user_id=eq.${encodeURIComponent(rls.idA)}`;
  const ownerSelect = `${rest}?${ownerFilter}&select=user_id,chats_data,updated_at`;
  const marker = `rls-probe-${crypto.randomUUID()}`;

  // Snapshot the TEST owner's current row (if any) before touching anything.
  const backupResponse = await realFetch(ownerSelect, { headers: asUser(rls.tokenA) });
  const backupRows = backupResponse.ok ? await backupResponse.json() : null;
  const backupRow = Array.isArray(backupRows) ? backupRows[0] ?? null : null;

  if (!backupResponse.ok || !Array.isArray(backupRows)) {
    console.log(
      `SKIP  live RLS isolation test — could not snapshot the test row (status ${backupResponse.status}); no writes attempted.`,
    );
  } else {
    try {
      const writeA = await realFetch(rest, {
        method: 'POST',
        headers: { ...asUser(rls.tokenA), Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({ user_id: rls.idA, chats_data: [{ marker }], updated_at: new Date().toISOString() }),
      });
      check('RLS live: the owner can write their own row', writeA.ok, `status ${writeA.status}`);

      const readB = await realFetch(`${rest}?${ownerFilter}&select=user_id`, {
        headers: asUser(rls.tokenB),
      });
      const rowsB = readB.ok ? await readB.json() : null;
      const leaked = Array.isArray(rowsB) && rowsB.some((row) => row?.user_id === rls.idA);
      check('RLS live: another user cannot read the owner row', !leaked, `status ${readB.status}`);

      const patchB = await realFetch(`${rest}?${ownerFilter}`, {
        method: 'PATCH',
        headers: { ...asUser(rls.tokenB), Prefer: 'return=representation' },
        body: JSON.stringify({ chats_data: [{ marker: 'hijacked' }] }),
      });
      const patched = patchB.ok ? await patchB.json() : null;
      check(
        "RLS live: another user cannot modify the owner row (0 rows affected)",
        !patchB.ok || (Array.isArray(patched) && patched.length === 0),
        `status ${patchB.status}`,
      );

      const anonRead = await realFetch(`${rest}?select=user_id`, { headers: { apikey: rls.anonKey } });
      const anonRows = anonRead.ok ? await anonRead.json() : null;
      check(
        'RLS live: an anonymous select leaks no rows',
        !anonRead.ok || (Array.isArray(anonRows) && anonRows.length === 0),
        `status ${anonRead.status}`,
      );

      const readA = await realFetch(`${rest}?${ownerFilter}&select=chats_data`, {
        headers: asUser(rls.tokenA),
      });
      const rowsA = readA.ok ? await readA.json() : null;
      check(
        'RLS live: the owner still reads the untouched row back',
        Array.isArray(rowsA) && rowsA.some((row) => JSON.stringify(row?.chats_data).includes(marker)),
      );
    } finally {
      // Put the TEST owner's row back exactly as it was — even after an exception above.
      let restoreStatus = 0;
      try {
        const restore = backupRow
          ? await realFetch(`${rest}?${ownerFilter}`, {
              method: 'PATCH',
              headers: { ...asUser(rls.tokenA), Prefer: 'return=representation' },
              body: JSON.stringify({ chats_data: backupRow.chats_data, updated_at: backupRow.updated_at }),
            })
          : await realFetch(`${rest}?${ownerFilter}`, {
              method: 'DELETE',
              headers: asUser(rls.tokenA),
            });
        restoreStatus = restore.status;
      } catch {
        restoreStatus = 0;
      }

      // Verify the restore by re-reading, not by trusting the restore response.
      const verifyResponse = await realFetch(ownerSelect, { headers: asUser(rls.tokenA) });
      const verifyRows = verifyResponse.ok ? await verifyResponse.json() : null;
      const verifyRow = Array.isArray(verifyRows) ? verifyRows[0] ?? null : null;
      const restoredExactly = backupRow
        ? verifyRow !== null &&
          verifyRow.user_id === backupRow.user_id &&
          JSON.stringify(verifyRow.chats_data) === JSON.stringify(backupRow.chats_data) &&
          verifyRow.updated_at === backupRow.updated_at
        : verifyRows !== null && verifyRow === null;
      check(
        backupRow
          ? 'RLS live: the pre-existing test row was restored exactly (chats_data + updated_at)'
          : 'RLS live: the test run left no row behind (none existed before)',
        restoredExactly,
        `restore status ${restoreStatus}, verify status ${verifyResponse.status}`,
      );
    }
  }
}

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
check(
  'Android keystore plugin answers hardwareBacked / securityLevel / hardwareBackedKnown via KeyInfo',
  androidSource.includes('KeyInfo') &&
    androidSource.includes('SecretKeyFactory.getInstance(key.getAlgorithm(), KEYSTORE_PROVIDER)') &&
    androidSource.includes('isInsideSecureHardware') &&
    androidSource.includes('SECURITY_LEVEL_STRONGBOX') &&
    androidSource.includes('"hardwareBacked"') &&
    androidSource.includes('"securityLevel"') &&
    androidSource.includes('"hardwareBackedKnown"') &&
    androidSource.includes('"UNKNOWN"'),
);

const apiSource = `${await readIfExists('api/chat.ts')}\n${await readIfExists('api/image.ts')}\n${await readIfExists('api/auth.ts')}`;
check('API sources no longer contain the bypass constant', !apiSource.includes('velox-official-app-2026'));
check(
  'API tokens are re-verified with Supabase on every request (no token cache)',
  !/tokenCache|TOKEN_CACHE_TTL_MS|TOKEN_CACHE_MAX/.test(apiSource) &&
    (apiSource.match(/\/auth\/v1\/user/g) || []).length >= 3,
);
check(
  'service role key is only read server-side',
  apiSource.includes('SUPABASE_SERVICE_ROLE_KEY') && !(await treeSource('src')).toLowerCase().includes('service_role_key'),
);

// Gemini is a server-only credential: no VITE_ copy may be read by any API route.
check('API sources never read the browser-exposed VITE_GEMINI_API_KEY', !apiSource.includes('VITE_GEMINI_API_KEY'));

const rateKeyCalls = (apiSource.match(/p_key:\s*rateKey\(/g) || []).length;
check(
  'all three API routes normalize the RPC p_key with rateKey()',
  rateKeyCalls === 3 && !apiSource.includes('p_key: `${scope}'),
  `p_key: rateKey( occurrences: ${rateKeyCalls}`,
);

const rateLimitSql = (await readIfExists('supabase/migrations/20261209235500_global_rate_limit.sql')) || '';
check('check_rate_limit rejects p_key longer than 120 characters', rateLimitSql.includes('length(p_key) > 120'));

const publicSw = (await readIfExists('public/sw.js')) || '';
check("public/sw.js cache name is 'velox-v62'", /CACHE_NAME\s*=\s*'velox-v62'/.test(publicSw));

const androidSwPath = 'android/app/src/main/assets/public/sw.js';
const androidSw = await readIfExists(androidSwPath);
if (androidSw !== null) {
  check('android web assets were synced from the velox-v62 build', /CACHE_NAME\s*=\s*'velox-v62'/.test(androidSw));
} else {
  console.log('SKIP  Android web assets not present in this checkout (android assets/public/sw.js missing).');
}

// ---------- summary ----------

if (failures.length > 0) {
  console.error(`\n${failures.length} security check(s) failed.`);
  process.exit(1);
}
console.log(`\nAll ${passed} security checks passed.`);
