#!/usr/bin/env node
// Automated security regression checks for the Velox API surface and local vault.
//
// The Vercel handlers are executed in-process with mock req/res objects. Supabase is
// replaced by a deterministic fetch interceptor so the suite needs no network, no live
// project and no secrets. Run with: npm run test:security

import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const VALID_TOKEN = 'valid-test-token';
const OWNER_ID = 'user-alpha';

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

// The handlers read these lazily (chat/image) or at import time (auth), so set them first.
process.env.SUPABASE_URL = 'https://bzuffzoguoknpkfygbuf.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key-0123456789abcdef';
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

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
    if (authorization === `Bearer ${VALID_TOKEN}`) {
      return jsonResponse(200, { id: OWNER_ID, email: 'owner@example.com' });
    }
    return jsonResponse(401, { error: 'invalid_token' });
  }
  if (parsed.pathname === '/rest/v1/rpc/check_rate_limit') {
    // Only reachable with a service key, which this suite never provides.
    return new Response('true', { status: 200, headers: { 'content-type': 'application/json' } });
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

// 1) /api/chat — missing token.
const chatNoToken = await callHandler(chatHandler, { body: chatBody });
check('/api/chat rejects a request without a token (401)', chatNoToken.statusCode === 401, `got ${chatNoToken.statusCode}`);

// 2) /api/chat — the old static client headers alone must not authenticate.
const chatStaticHeaders = await callHandler(chatHandler, {
  body: chatBody,
  headers: { 'x-velox-client': 'velox-official-app-2026', 'x-velox-secret': 'any-value' },
});
check(
  '/api/chat rejects X-Velox-Client / X-Velox-Secret alone (401)',
  chatStaticHeaders.statusCode === 401,
  `got ${chatStaticHeaders.statusCode}`,
);

// 3) /api/chat — an invalid Bearer token is rejected.
const chatBadToken = await callHandler(chatHandler, {
  body: chatBody,
  headers: { authorization: 'Bearer not-a-real-token' },
});
check('/api/chat rejects an invalid Bearer token (401)', chatBadToken.statusCode === 401, `got ${chatBadToken.statusCode}`);

// 4) /api/chat — a Supabase-verified token passes authentication (payload error, not 401).
const chatGoodToken = await callHandler(chatHandler, {
  body: {},
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
check(
  '/api/chat accepts a Supabase-verified token',
  chatGoodToken.statusCode !== 401,
  `got ${chatGoodToken.statusCode}`,
);

// 5) /api/image — same rules as chat.
const imageNoToken = await callHandler(imageHandler, { body: { prompt: 'a cat' } });
check('/api/image rejects a request without a token (401)', imageNoToken.statusCode === 401, `got ${imageNoToken.statusCode}`);

const imageStaticHeaders = await callHandler(imageHandler, {
  body: { prompt: 'a cat' },
  headers: { 'x-velox-client': 'velox-official-app-2026' },
});
check(
  '/api/image rejects the static client header alone (401)',
  imageStaticHeaders.statusCode === 401,
  `got ${imageStaticHeaders.statusCode}`,
);

const imageBadToken = await callHandler(imageHandler, {
  body: { prompt: 'a cat' },
  headers: { authorization: 'Bearer not-a-real-token' },
});
check('/api/image rejects an invalid Bearer token (401)', imageBadToken.statusCode === 401, `got ${imageBadToken.statusCode}`);

// 6) /api/auth — the userId must belong to the presented token.
const authMismatch = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: VALID_TOKEN, userId: 'user-beta' },
});
check('/api/auth rejects a userId that differs from the token owner (401)', authMismatch.statusCode === 401, `got ${authMismatch.statusCode}`);

const authBadToken = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: 'bogus-token', userId: OWNER_ID },
});
check('/api/auth rejects an unverifiable access token (401)', authBadToken.statusCode === 401, `got ${authBadToken.statusCode}`);

const authMatch = await callHandler(authHandler, {
  body: { action: 'get_chats', accessToken: VALID_TOKEN, userId: OWNER_ID },
});
check('/api/auth accepts the token owner reading their own chats', authMatch.statusCode === 200, `got ${authMatch.statusCode}`);

// 7) Local vault: wrong key must fail, correct key must work.
const sealedWithPin = await vault.encryptJson({ hello: 'world', n: 7 }, '1234');
check('cryptoStorage rejects decryption with a wrong PIN', (await vault.decryptJson(sealedWithPin, '9999')) === null);
const openedWithPin = await vault.decryptJson(sealedWithPin, '1234');
check(
  'cryptoStorage decrypts with the correct PIN',
  openedWithPin?.hello === 'world' && openedWithPin?.n === 7,
);

const sealedNoPin = await vault.encryptJson({ mode: 'no-pin' });
check('cryptoStorage seals a no-PIN vault with a device secret', (await vault.decryptJson(sealedNoPin))?.mode === 'no-pin');

const envelope = JSON.parse(sealedNoPin);
check(
  'cryptoStorage envelope uses AES-GCM + PBKDF2-SHA512 with 100,000 iterations',
  envelope.alg === 'AES-GCM' && envelope.kdf === 'PBKDF2-SHA512' && envelope.iter === 100000,
);

// A new device (fresh random secret) cannot open the previous device's payload.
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
check(
  'cryptoStorage still decrypts pre-upgrade payloads',
  (await vault.decryptJson(legacyPayload))?.legacy === true,
);

// 8) Static scan: the bypass value must not survive in the client or API sources.
async function sourceOf(relativePath) {
  return (await readFile(path.join(root, relativePath), 'utf8')).toLowerCase();
}

const clientSource = `${await sourceOf('src/App.tsx')}\n${await sourceOf('.env.example')}`;
const clientLeaks = ['x-velox-client', 'x-velox-secret', 'velox_app_secret'].filter((needle) =>
  clientSource.includes(needle),
);
check('client and .env.example contain no static-secret references', clientLeaks.length === 0, clientLeaks.join(', '));

const apiSource = `${await sourceOf('api/chat.ts')}\n${await sourceOf('api/image.ts')}`;
check('API sources no longer contain the bypass constant', !apiSource.includes('velox-official-app-2026'));

// ---------- summary ----------

if (failures.length > 0) {
  console.error(`\n${failures.length} security check(s) failed.`);
  process.exit(1);
}
console.log(`\nAll ${passed} security checks passed.`);
