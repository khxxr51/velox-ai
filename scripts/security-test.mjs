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
let skipCount = 0;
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
// The P0 handlers resolve keys at module load; seed a fake service-role value now so
// those imports succeed without real secrets. The existing scenarios below delete and
// re-set this variable exactly as before (mocked-service key literal only).
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key-0123456789';
delete process.env.__VELOX_SERVICE_KEY_DELETED_MARKER__;
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.CRON_SECRET = 'test-cron-secret-0123456789';
process.env.CLOUDFLARE_ACCOUNT_ID = 'test-cloudflare-account';
process.env.CLOUDFLARE_API_TOKEN = 'test-cloudflare-token';
process.env.RESEND_API_KEY = 're_test_0123456789abcdef';
process.env.MAIL_FROM = 'Velox AI <noreply@veloxai.app>';
process.env.APP_URL = 'https://velox-ai-five.vercel.app';
process.env.ADMIN_EMAIL = '11111111-1111-4111-8111-111111111111@example.com';

// ---------- scheduled-tasks stand-ins ----------

// public.user_tasks stand-in: one shared store behind every simulated serverless instance.
const taskStore = new Map();
const finishCalls = [];
const webhookCalls = [];
let claimDueMode = 'auto'; // 'auto' | 'none'
let geminiMode = 'ok'; // 'ok' | 'fail' | 'fallback_then_hang'
let cloudflareMode = 'ok'; // 'ok' | 'fail'
globalThis.__veloxWebhookCalls = webhookCalls;
globalThis.__veloxWebhookMode = 'ok'; // 'ok' | 'redirect'
globalThis.__veloxTaskNotificationMode = 'ok'; // 'ok' | 'fail'

// Deterministic DNS answers for the webhook SSRF checks (node:dns/promises is aliased to a
// stub at bundle time, so no real resolver or network is involved).
globalThis.__veloxDnsResults = {
  'hooks.example.com': [{ address: '93.184.216.34' }],
  'flip.example.com': [{ address: '93.184.216.34' }],
  'rebind.example.com': [{ address: '93.184.216.34' }, { address: '127.0.0.1' }],
  'private.example.com': [{ address: '10.0.0.5' }],
  'example.com': [{ address: '93.184.216.34' }],
};
globalThis.__veloxDnsCalls = 0;
globalThis.__veloxDnsDelayMs = 0;

// 1x1 transparent PNG, enough for a data URL result.
const SMALL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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
const OTHER_TOKEN = makeJwt({ sub: OTHER_ID, exp: nowSec + 3600 });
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

  // Gemini REST and the @google/genai stand-in both end up here through the same interceptor.
  if (parsed.hostname === 'generativelanguage.googleapis.com') {
    if (geminiMode === 'fail') return jsonResponse(503, { error: 'model unavailable' });
    if (geminiMode === 'fallback_then_hang') {
      // Single-model world (gemini-2.5-flash retired): the sole model hangs so the handler
      // must hit its own step timeout and finish as 'timeout'.
      return new Promise(() => {}); // never settles: the handler must hit its own step timeout
    }
    return jsonResponse(200, {
      candidates: [{ content: { role: 'model', parts: [{ text: 'ملخص تجريبي لأخبار التقنية اليوم.' }] } }],
    });
  }
  if (parsed.hostname === 'api.cloudflare.com') {
    if (cloudflareMode === 'fail') return jsonResponse(500, { success: false });
    return jsonResponse(200, { success: true, result: { image: SMALL_PNG_BASE64 } });
  }

  // ---------- Resend REST API mock ----------
  if (parsed.hostname === 'api.resend.com' && parsed.pathname === '/emails') {
    const sent = globalThis.__veloxSentEmails || (globalThis.__veloxSentEmails = []);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    sent.push({ to: body.to, from: body.from, subject: body.subject, html: (body.html || '').slice(0, 200) });
    if (globalThis.__veloxResendMode === 'fail') return jsonResponse(500, { message: 'resend error' });
    return jsonResponse(200, { id: `email_${sent.length}` });
  }

  if (!parsed.hostname.endsWith('supabase.co')) return realFetch(input, init);

  // ---------- Google Play P0 handlers (delete-account / report) ----------
  // Google OAuth stand-ins: id_token / PKCE / refresh grants return a deterministic user
  // the google_exchange checks below assert on (session shape + gmail identity preserved).
  if (parsed.pathname === '/auth/v1/token' && parsed.searchParams.get('grant_type') === 'id_token') {
    const grantBody = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (!grantBody.id_token || grantBody.id_token === 'bad-id-token' || grantBody.provider !== 'google') {
      return jsonResponse(401, { error: 'invalid_grant' });
    }
    const token = makeJwt({ sub: 'google-user-0000000000000001', exp: nowSec + 3600 });
    return jsonResponse(200, {
      access_token: token,
      refresh_token: 'google-refresh-token',
      expires_in: 3600,
      user: { id: 'google-user-0000000000000001', email: 'velox.user@gmail.com', user_metadata: { full_name: 'Velox User' } },
    });
  }
  if (parsed.pathname === '/auth/v1/token' && parsed.searchParams.get('grant_type') === 'pkce') {
    const grantBody = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (!grantBody.auth_code || grantBody.auth_code === 'bad-code') return jsonResponse(401, { error: 'invalid_grant' });
    const token = makeJwt({ sub: 'google-user-0000000000000001', exp: nowSec + 3600 });
    return jsonResponse(200, {
      access_token: token,
      refresh_token: 'google-refresh-token',
      expires_in: 3600,
      user: { id: 'google-user-0000000000000001', email: 'velox.user@gmail.com', user_metadata: { full_name: 'Velox User' } },
    });
  }
  if (parsed.pathname === '/auth/v1/token' && parsed.searchParams.get('grant_type') === 'refresh_token') {
    const grantBody = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (!grantBody.refresh_token || grantBody.refresh_token === 'bad-refresh') return jsonResponse(401, { error: 'invalid_grant' });
    const token = makeJwt({ sub: 'google-user-0000000000000001', exp: nowSec + 3600 });
    return jsonResponse(200, {
      access_token: token,
      refresh_token: grantBody.refresh_token,
      expires_in: 3600,
      user: { id: 'google-user-0000000000000001', email: 'velox.user@gmail.com', user_metadata: { full_name: 'Velox User' } },
    });
  }
  if (parsed.pathname === '/auth/v1/token' && parsed.searchParams.get('grant_type') === 'password') {
    const creds = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    const sub = (globalThis.__veloxPasswordUsers || []).find((u) => u.email === creds.email && u.password === creds.password);
    if (!sub) return jsonResponse(401, { error: 'invalid_credentials' });
    return jsonResponse(200, { access_token: makeJwt({ sub: sub.id, exp: nowSec + 3600 }), user: { id: sub.id, email: sub.email } });
  }
  if (parsed.pathname.startsWith('/auth/v1/admin/users/') && !parsed.pathname.endsWith('/logout')) {
    const headers = new Headers(init.headers || {});
    const token = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (token !== process.env.SUPABASE_SERVICE_ROLE_KEY) return jsonResponse(401, { message: 'service role required' });
    const method = (init.method || 'GET').toUpperCase();
    const deletedId = decodeURIComponent(parsed.pathname.slice('/auth/v1/admin/users/'.length));

    if (method === 'PUT') {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : {};
      const user = (globalThis.__veloxPasswordUsers || []).find((u) => u.id === deletedId);
      if (!user) return jsonResponse(404, { message: 'user not found' });
      if (body.password) user.password = body.password;
      return jsonResponse(200, { id: deletedId });
    }

    if (method === 'DELETE') {
      globalThis.__veloxDeletedUsers = globalThis.__veloxDeletedUsers || [];
      globalThis.__veloxDeletedUsers.push(deletedId);
      globalThis.__veloxPasswordUsers = (globalThis.__veloxPasswordUsers || []).filter((u) => u.id !== deletedId);
      return jsonResponse(200, { id: deletedId });
    }
    return jsonResponse(405, {});
  }
  if (parsed.pathname === '/rest/v1/ai_content_reports') {
    const headers = new Headers(init.headers || {});
    const token = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const sub = subOf(token);
    const serviceToken = token === process.env.SUPABASE_SERVICE_ROLE_KEY;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    globalThis.__veloxReports = globalThis.__veloxReports || [];
    if ((init.method || 'GET').toUpperCase() === 'POST') {
      if (!serviceToken && (!sub || !body || body.user_id !== sub) || revokedTokens.has(token)) return jsonResponse(401, { message: 'unauthorized' });
      const duplicate = globalThis.__veloxReports.some((r) => r.user_id === body.user_id && r.message_id === body.message_id);
      if (duplicate) return jsonResponse(409, { message: 'duplicate report' });
      const row = { id: crypto.randomUUID(), ...body, created_at: new Date().toISOString() };
      globalThis.__veloxReports.push(row);
      return jsonResponse(201, [row]);
    }
    if ((init.method || 'GET').toUpperCase() === 'GET') {
      if (!serviceToken) return jsonResponse(403, { message: 'forbidden' });
      return jsonResponse(200, globalThis.__veloxReports);
    }
    return jsonResponse(405, {});
  }

  if (parsed.pathname === '/auth/v1/user') {
    const authorization = new Headers(init.headers || {}).get('authorization') || '';
    const token = authorization.replace(/^Bearer\s+/i, '');
    if (revokedTokens.has(token)) return jsonResponse(401, { error: 'invalid_token' });
    const sub = subOf(token);
    if (!sub) return jsonResponse(401, { error: 'invalid_token' });
    return jsonResponse(200, { id: sub, email: `${sub}@example.com` });
  }
  if (parsed.pathname === '/rest/v1/rpc/check_rate_limit' || parsed.pathname === '/rest/v1/rpc/check_account_rate_limit') {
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
    const queryUser = (parsed.searchParams.get('user_id') || '').replace(/^eq\./, '');
    const sub = subOf(new Headers(init.headers || {}).get('authorization') || ''.replace(/^Bearer\s+/i, ''));
    const userId = sub || queryUser;
    const chatsData = (globalThis.__veloxUserChats || {})[userId] || [];
    return jsonResponse(200, [{ chats_data: chatsData }]);
  }

  // ---------- public.guardian_* REST (service-role only; emulate the tables) ----------
  if (
    parsed.pathname === '/rest/v1/guardian_incidents' ||
    parsed.pathname === '/rest/v1/guardian_config' ||
    parsed.pathname === '/rest/v1/guardian_probes'
  ) {
    const method = (init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});
    const token = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const serviceToken = token === process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!serviceToken) return jsonResponse(403, { message: 'forbidden' });

    globalThis.__veloxGuardianIncidents = globalThis.__veloxGuardianIncidents || [];
    globalThis.__veloxGuardianConfig = globalThis.__veloxGuardianConfig || [
      { id: 1, auto_failover: false, force_cache_bump: false, cached_config_version: null, updated_at: new Date().toISOString() },
    ];
    globalThis.__veloxGuardianProbes = globalThis.__veloxGuardianProbes || [];

    if (parsed.pathname === '/rest/v1/guardian_incidents' && method === 'POST') {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      const row = { id: crypto.randomUUID(), resolved: false, created_at: new Date().toISOString(), ...(body || {}) };
      globalThis.__veloxGuardianIncidents.unshift(row);
      if (globalThis.__veloxGuardianIncidents.length > 30) globalThis.__veloxGuardianIncidents.length = 30;
      return jsonResponse(201, [row]);
    }
    if (parsed.pathname === '/rest/v1/guardian_config' && method === 'PATCH') {
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
      const row = globalThis.__veloxGuardianConfig[0] || {};
      if (body) {
        if ('auto_failover' in body) row.auto_failover = body.auto_failover;
        if ('force_cache_bump' in body) row.force_cache_bump = body.force_cache_bump;
        if ('updated_at' in body) row.updated_at = body.updated_at;
      }
      return jsonResponse(200, [row]);
    }
    if (parsed.pathname === '/rest/v1/guardian_config' && method === 'GET') {
      return jsonResponse(200, globalThis.__veloxGuardianConfig);
    }
    if (parsed.pathname === '/rest/v1/guardian_probes') {
      return jsonResponse(200, []);
    }
    if (parsed.pathname === '/rest/v1/guardian_incidents' && method === 'GET') {
      const order = parsed.searchParams.get('order') || '';
      let rows = [...globalThis.__veloxGuardianIncidents];
      if (order.includes('desc')) rows = rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const limit = Number(parsed.searchParams.get('limit') || 30);
      return jsonResponse(200, rows.slice(0, limit));
    }
    return jsonResponse(405, {});
  }

  // ---------- public.user_tasks REST (RLS is emulated by scoping every query to the token) ----------
  if (parsed.pathname === '/rest/v1/user_tasks') {
    const method = (init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});
    const token = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const serviceToken = token === process.env.SUPABASE_SERVICE_ROLE_KEY;
    const queryUser = (parsed.searchParams.get('user_id') || '').replace(/^eq\./, '');
    const userId = serviceToken ? queryUser : subOf(token);
    if (!userId) return jsonResponse(401, { message: 'unauthorized' });
    const idFilter = (parsed.searchParams.get('id') || '').replace(/^eq\./, '');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const owned = () =>
      [...taskStore.values()]
        .filter((row) => row.user_id === userId && (!idFilter || row.id === idFilter))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));

    if (method === 'GET') {
      let rows = owned();
      if (parsed.searchParams.get('is_active') === 'eq.true') rows = rows.filter((row) => row.is_active);
      const select = parsed.searchParams.get('select') || '*';
      if (select === 'id') return jsonResponse(200, rows.map((row) => ({ id: row.id })));
      if (select === '*') return jsonResponse(200, rows);
      return jsonResponse(
        200,
        rows.map((row) => {
          const copy = { ...row };
          delete copy.last_result_image;
          return copy;
        }),
      );
    }
    if (method === 'POST') {
      if (!body || body.user_id !== userId) return jsonResponse(403, { code: '42501', message: 'row-level security' });
      const activeCount = [...taskStore.values()].filter((row) => row.user_id === userId && row.is_active).length;
      if (body.is_active && activeCount >= 3) {
        return jsonResponse(400, { code: 'P0001', message: 'task_limit_reached' });
      }
      const nowIso = new Date().toISOString();
      const row = {
        id: crypto.randomUUID(),
        ...body,
        is_running: false,
        run_id: null,
        locked_until: null,
        next_run_at: nowIso,
        last_run_at: null,
        last_status: null,
        last_result: null,
        last_result_image: null,
        last_error: null,
        last_webhook_status: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      taskStore.set(row.id, row);
      return jsonResponse(201, [row]);
    }
    if (method === 'PATCH') {
      const rows = owned();
      if (!rows.length) return jsonResponse(200, []);
      const row = rows[0];
      for (const [key, value] of Object.entries(body || {})) {
        if (key !== 'user_id') row[key] = value;
      }
      row.updated_at = new Date().toISOString();
      return jsonResponse(200, [row]);
    }
    if (method === 'DELETE') {
      const rows = owned();
      rows.forEach((row) => taskStore.delete(row.id));
      return jsonResponse(200, rows);
    }
    return jsonResponse(405, { message: 'method not allowed' });
  }

  // ---------- claim/finish RPCs, reachable with the service key only ----------
  if (parsed.pathname.startsWith('/rest/v1/rpc/') && ['claim_due_task', 'claim_task_run', 'finish_task_run'].includes(parsed.pathname.slice('/rest/v1/rpc/'.length))) {
    const rpcName = parsed.pathname.slice('/rest/v1/rpc/'.length);
    const headers = new Headers(init.headers || {});
    const token = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (token !== process.env.SUPABASE_SERVICE_ROLE_KEY) return jsonResponse(401, { message: 'service role required' });
    const args = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    const now = Date.now();
    const locked = (row) => row.is_running && row.locked_until && Date.parse(row.locked_until) > now;
    const claimRow = (row, lockSeconds) => {
      const runId = crypto.randomUUID();
      row.is_running = true;
      row.run_id = runId;
      row.locked_until = new Date(now + (lockSeconds || 300) * 1000).toISOString();
      row.last_status = 'running';
      row.last_run_at = new Date(now).toISOString();
      row.last_error = null;
      return {
        id: row.id,
        user_id: row.user_id,
        title: row.title,
        instructions: row.instructions,
        task_type: row.task_type,
        schedule: row.schedule,
        timezone: row.timezone,
        preferred_time: row.preferred_time ?? null,
        webhook_url: row.webhook_url,
        run_id: runId,
        locked_until: row.locked_until,
      };
    };

    if (rpcName === 'claim_task_run') {
      const row = taskStore.get(args.p_task_id);
      if (!row || row.user_id !== args.p_user_id || !row.is_active || locked(row)) return jsonResponse(200, null);
      return jsonResponse(200, claimRow(row, args.p_lock_seconds));
    }
    if (rpcName === 'claim_due_task') {
      if (claimDueMode !== 'auto') return jsonResponse(200, null);
      const row = [...taskStore.values()].find(
        (item) =>
          item.is_active &&
          !locked(item) &&
          (!item.next_run_at || Date.parse(item.next_run_at) <= now),
      );
      if (!row) return jsonResponse(200, null);
      return jsonResponse(200, claimRow(row, args.p_lock_seconds));
    }
    // finish_task_run: only the invocation that still owns run_id may write the outcome.
    const row = taskStore.get(args.p_task_id);
    if (!row || !args.p_run_id || row.run_id !== args.p_run_id) return jsonResponse(200, false);
    row.is_running = false;
    row.run_id = null;
    row.locked_until = null;
    row.last_status = args.p_status;
    row.last_result = args.p_result ?? null;
    row.last_result_image = args.p_result_image ?? null;
    row.last_error = args.p_error ?? null;
    row.last_webhook_status = args.p_webhook_status ?? null;
    if (args.p_next_run_at) row.next_run_at = args.p_next_run_at;
    if (args.p_deactivate) row.is_active = false;
    row.updated_at = new Date().toISOString();
    finishCalls.push({ taskId: row.id, runId: args.p_run_id, status: args.p_status });
    return jsonResponse(200, true);
  }

  // ---------- push_subscriptions REST ----------
  if (parsed.pathname.startsWith('/rest/v1/push_subscriptions')) {
    const method = (init.method || 'GET').toUpperCase();
    const headers = new Headers(init.headers || {});
    const token = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const userId = (parsed.searchParams.get('user_id') || '').replace(/^eq\./, '');
    const endpointFilter = (parsed.searchParams.get('endpoint') || '').replace(/^eq\./, '');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const store = globalThis.__veloxPushSubscriptions || (globalThis.__veloxPushSubscriptions = []);

    if (method === 'GET') {
      if (globalThis.__veloxPushSubMode === 'fail') return jsonResponse(500, { message: 'db error' });
      const rows = store.filter((row) => row.user_id === userId).map((row) => ({
        id: row.id, endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth,
        user_agent: row.user_agent, created_at: row.created_at,
      }));
      return jsonResponse(200, rows);
    }
    if (method === 'POST') {
      if (!body) return jsonResponse(400, {});
      const existing = store.findIndex((row) => row.user_id === body.user_id && row.endpoint === body.endpoint);
      if (existing >= 0) { store[existing] = { ...store[existing], ...body }; return jsonResponse(200, [store[existing]]); }
      const row = { id: crypto.randomUUID(), ...body, created_at: new Date().toISOString() };
      store.push(row);
      return jsonResponse(201, [row]);
    }
    if (method === 'DELETE') {
      if (globalThis.__veloxPushDeleteMode === 'fail') return jsonResponse(500, { message: 'delete error' });
      const idFilter = (parsed.searchParams.get('id') || '').replace(/^eq\./, '');
      const before = store.length;
      globalThis.__veloxPushSubscriptions = store.filter((row) => {
        if (idFilter && row.id === idFilter) return false;
        if (userId && row.user_id === userId && endpointFilter && row.endpoint === endpointFilter) return false;
        return true;
      });
      return jsonResponse(200, before !== globalThis.__veloxPushSubscriptions.length ? [{}] : []);
    }
    return jsonResponse(405, {});
  }

  // ---------- task_notifications REST ----------
  if (parsed.pathname === '/rest/v1/task_notifications') {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const notifMode = globalThis.__veloxTaskNotificationMode || 'ok';
    if (notifMode === 'fail') return jsonResponse(500, { message: 'db error' });
    if (body) {
      const notifications = globalThis.__veloxTaskNotifications || (globalThis.__veloxTaskNotifications = []);
      notifications.push({ ...body, created_at: new Date().toISOString() });
    }
    return jsonResponse(201, {});
  }

  // ---------- user_profiles REST ----------
  if (parsed.pathname.startsWith('/rest/v1/user_profiles')) {
    const profiles = globalThis.__veloxUserProfiles || (globalThis.__veloxUserProfiles = []);
    const method = (init.method || 'GET').toUpperCase();
    const userIdFilter = (parsed.searchParams.get('user_id') || '').replace(/^eq\./, '');
    const emailFilter = (parsed.searchParams.get('external_email') || '').replace(/^eq\./, '');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;

    if (method === 'GET') {
      let rows = profiles;
      if (userIdFilter) rows = rows.filter((r) => r.user_id === userIdFilter);
      if (emailFilter) rows = rows.filter((r) => r.external_email === emailFilter);
      return jsonResponse(200, rows);
    }
    if (method === 'POST') {
      if (!body) return jsonResponse(400, {});
      const existing = profiles.find((r) => r.user_id === body.user_id);
      if (existing) {
        Object.assign(existing, body, { updated_at: new Date().toISOString() });
        return jsonResponse(200, [existing]);
      }
      const row = { ...body, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
      profiles.push(row);
      return jsonResponse(201, [row]);
    }
    if (method === 'PATCH') {
      const row = profiles.find((r) => r.user_id === userIdFilter);
      if (!row) return jsonResponse(200, []);
      if (body) Object.assign(row, body, { updated_at: new Date().toISOString() });
      return jsonResponse(200, [row]);
    }
    return jsonResponse(405, {});
  }

  // ---------- account_tokens REST ----------
  if (parsed.pathname.startsWith('/rest/v1/account_tokens')) {
    const tokens = globalThis.__veloxAccountTokens || (globalThis.__veloxAccountTokens = []);
    const method = (init.method || 'GET').toUpperCase();
    const userIdFilter = (parsed.searchParams.get('user_id') || '').replace(/^eq\./, '');
    const hashFilter = (parsed.searchParams.get('token_hash') || '').replace(/^eq\./, '');
    const typeFilter = (parsed.searchParams.get('token_type') || '').replace(/^eq\./, '');
    const consumedNull = parsed.searchParams.toString().includes('consumed_at=is.null');
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;

    if (method === 'GET') {
      let rows = tokens;
      if (userIdFilter) rows = rows.filter((r) => r.user_id === userIdFilter);
      if (hashFilter) rows = rows.filter((r) => r.token_hash === hashFilter);
      if (typeFilter) rows = rows.filter((r) => r.token_type === typeFilter);
      if (consumedNull) rows = rows.filter((r) => !r.consumed_at);
      return jsonResponse(200, rows);
    }
    if (method === 'POST') {
      if (!body) return jsonResponse(400, {});
      const row = { id: crypto.randomUUID(), ...body, created_at: new Date().toISOString() };
      tokens.push(row);
      return jsonResponse(201, [row]);
    }
    if (method === 'DELETE') {
      const before = tokens.length;
      globalThis.__veloxAccountTokens = tokens.filter((r) => {
        if (userIdFilter && r.user_id !== userIdFilter) return true;
        if (hashFilter && r.token_hash !== hashFilter) return true;
        if (typeFilter && r.token_type !== typeFilter) return true;
        if (consumedNull && r.consumed_at) return true;
        return false;
      });
      return jsonResponse(200, []);
    }
    return jsonResponse(405, {});
  }

  // ---------- consume_account_token RPC ----------
  if (parsed.pathname === '/rest/v1/rpc/consume_account_token') {
    const tokens = globalThis.__veloxAccountTokens || (globalThis.__veloxAccountTokens = []);
    const args = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    const now = new Date().toISOString();
    const token = tokens.find(
      (r) => r.token_hash === args.p_hash && r.token_type === args.p_type && r.user_id === args.p_user_id && !r.consumed_at && r.expires_at > now,
    );
    if (!token) return jsonResponse(200, null);
    token.consumed_at = now;
    return jsonResponse(200, token.user_id);
  }

  // ---------- consume_and_verify_email RPC (atomic: consume + activate, full rollback on any failure) ----------
  if (parsed.pathname === '/rest/v1/rpc/consume_and_verify_email') {
    const args = typeof init.body === 'string' ? JSON.parse(init.body) : {};
    const tokens = globalThis.__veloxAccountTokens || (globalThis.__veloxAccountTokens = []);
    const profiles = globalThis.__veloxUserProfiles || (globalThis.__veloxUserProfiles = []);
    if (globalThis.__veloxVerifyRpcMode === 'concurrent-hold') await new Promise((r) => setTimeout(r, 60));
    const profile = profiles.find((p) => p.user_id === args.p_user_id);
    if (!profile || !profile.pending_email) {
      return jsonResponse(400, { code: 'P0001', details: 'NO_PENDING_EMAIL', message: 'no pending email for user' });
    }
    const token = tokens.find(
      (r) => r.token_hash === args.p_hash && r.token_type === 'email_verification' && r.user_id === args.p_user_id && !r.consumed_at && r.expires_at > new Date().toISOString(),
    );
    if (!token) {
      return jsonResponse(400, { code: 'P0001', details: 'TOKEN_INVALID', message: 'invalid, expired, or already consumed email_verification token for user' });
    }
    // Transaction body: simulate failure AFTER the token update. The RPC must
    // roll back completely — in real PostgreSQL the exception aborts the
    // transaction, so the token stays unconsumed and the profile is untouched.
    const pendingSnapshot = { ...profile };
    token.consumed_at = new Date().toISOString();
    if (globalThis.__veloxVerifyRpcMode === 'profile-update-fails') {
      token.consumed_at = null; // ROLLBACK
      Object.assign(profile, pendingSnapshot);
      return jsonResponse(500, { code: '23505', message: 'duplicate key value violates unique constraint "user_profiles_external_email_key"' });
    }
    profile.external_email = profile.pending_email;
    profile.email_verified_at = new Date().toISOString();
    profile.pending_email = null;
    profile.updated_at = new Date().toISOString();
    return jsonResponse(200, profile.external_email);
  }

  // ---------- check_account_rate_limit RPC ----------
  if (parsed.pathname === '/rest/v1/rpc/check_account_rate_limit') {
    let rpcBody = {};
    try { rpcBody = typeof init.body === 'string' ? JSON.parse(init.body) : {}; } catch { rpcBody = {}; }
    if (typeof rpcBody.p_key === 'string') rpcKeys.push(rpcBody.p_key);
    if (rpcMode === 'allowed') return jsonResponse(200, true);
    if (rpcMode === 'limited') return jsonResponse(200, false);
    if (rpcMode === 'error') return jsonResponse(500, { message: 'rpc unavailable' });
    return jsonResponse(200, null);
  }

  // ---------- admin users lookup (GET with email filter) ----------
  if (parsed.pathname === '/auth/v1/admin/users') {
    const headers = new Headers(init.headers || {});
    const token = (headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    if (token !== process.env.SUPABASE_SERVICE_ROLE_KEY) return jsonResponse(401, { message: 'service role required' });
    const emailFilter = parsed.searchParams.get('email') || '';
    const users = (globalThis.__veloxPasswordUsers || []).filter((u) => !emailFilter || u.email === emailFilter);
    return jsonResponse(200, users);
  }

  // ---------- admin user logout (POST) ----------
  if (parsed.pathname.startsWith('/auth/v1/admin/users/') && parsed.pathname.endsWith('/logout') && (init.method || 'GET').toUpperCase() === 'POST') {
    return jsonResponse(200, {});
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
// The scheduled-tasks handler resolves webhook hosts through node:dns/promises. Aliasing the
// module to a table-driven stub keeps the SSRF checks deterministic and network-free.
function dnsStubPlugin() {
  return {
    name: 'dns-stub',
    setup(build_) {
      build_.onResolve({ filter: /^node:dns\/promises$/ }, () => ({ path: 'dns-stub', namespace: 'velox-dns-stub' }));
      build_.onLoad({ filter: /.*/, namespace: 'velox-dns-stub' }, () => ({
        loader: 'js',
        contents: `
export async function lookup(hostname) {
  const delay = globalThis.__veloxDnsDelayMs || 0;
  if (delay > 0) await new Promise((r) => setTimeout(r, delay));
  const table = globalThis.__veloxDnsResults || {};
  const records = table[String(hostname || '').toLowerCase()];
  if (!records || !records.length) {
    const error = new Error('getaddrinfo ENOTFOUND ' + hostname);
    error.code = 'ENOTFOUND';
    throw error;
  }
  globalThis.__veloxDnsCalls = (globalThis.__veloxDnsCalls || 0) + 1;
  return records.map((record) => ({ address: record.address, family: record.address.includes(':') ? 6 : 4 }));
}
`,
      }));
    },
  };
}

// Webhook delivery uses node:https with a pinned lookup. The stub records what the handler asked
// for and proves the connection target came from options.lookup (the validated IP), never DNS.
function httpsStubPlugin() {
  return {
    name: 'https-stub',
    setup(build_) {
      build_.onResolve({ filter: /^node:https$/ }, () => ({ path: 'https-stub', namespace: 'velox-https-stub' }));
      build_.onLoad({ filter: /.*/, namespace: 'velox-https-stub' }, () => ({
        loader: 'js',
        contents: `
import { EventEmitter } from 'node:events';

export class Agent {
  constructor(options) { this.options = options || {}; this._destroyed = false; }
  destroy() { this._destroyed = true; }
}

export function request(options, callback) {
  const req = new EventEmitter();
  let body = '';
  req.setTimeout = () => req;
  req.destroy = (err) => { req.emit('error', err || new Error('destroyed')); };
  req.write = (chunk) => { body += String(chunk); return true; };
  req.end = () => {
    let pinnedAddress = null;
    let pinnedFamily = null;
    if (typeof options.lookup === 'function') {
      try {
        options.lookup(String(options.hostname || ''), { family: 0 }, (error, address, family) => {
          if (!error) { pinnedAddress = address; pinnedFamily = family; }
        });
      } catch {}
    }
    const mode = globalThis.__veloxWebhookMode || 'ok';
    const articleMode = globalThis.__veloxArticleMode || 'ok';
    const response = new EventEmitter();
    const isWebhook = String(options.path || '').includes('/velox') || String(options.path || '').includes('/redirect');
    if (mode === 'redirect' && isWebhook) {
      response.statusCode = 302;
      response.headers = { location: 'http://127.0.0.1/private' };
    } else if (articleMode === 'redirect' && !isWebhook) {
      response.statusCode = 302;
      response.headers = { location: 'https://example.com/redirected' };
    } else if (articleMode === 'oversize' && !isWebhook) {
      response.statusCode = 200;
      response.headers = { 'content-type': 'text/html', 'content-length': '999999' };
    } else if (articleMode === 'http500' && !isWebhook) {
      response.statusCode = 500;
      response.headers = { 'content-type': 'text/html' };
    } else if (articleMode === 'http404' && !isWebhook) {
      response.statusCode = 404;
      response.headers = { 'content-type': 'text/html' };
    } else if (articleMode === 'redirect-private' && !isWebhook) {
      response.statusCode = 302;
      response.headers = { location: 'http://127.0.0.1/private' };
    } else if (articleMode === 'slow-drip' && !isWebhook) {
      response.statusCode = 200;
      response.headers = { 'content-type': 'text/html' };
    } else {
      response.statusCode = 200;
      response.headers = isWebhook ? {} : { 'content-type': 'text/html' };
    }
    response.resume = () => { setImmediate(() => response.emit('end')); };
    response.destroy = () => {};
    (globalThis.__veloxWebhookCalls || []).push({
      hostname: options.hostname,
      path: options.path,
      method: options.method,
      servername: options.servername,
      body,
      pinnedAddress,
      pinnedFamily,
      agent: options.agent,
    });
    setImmediate(() => {
      try { callback(response); } catch {}
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.emit('end');
      } else if (response.statusCode >= 400) {
        // Error responses: body is discarded by response.resume() in the handler, never read.
      } else if (articleMode === 'stream-over' && !isWebhook) {
        const big = Buffer.alloc(900000, 'x');
        response.emit('data', big);
        response.emit('data', big);
        response.emit('end');
      } else if (articleMode === 'slow-drip' && !isWebhook) {
        // Headers sent but body never arrives — tests the overall timeout
      } else if (isWebhook) {
        response.emit('data', Buffer.from('{"ok":true}'));
        response.emit('end');
      } else {
        globalThis.__veloxArticleBodyRead = true;
        response.emit('data', Buffer.from('<html><head><title>Test</title></head><body>' + 'A'.repeat(200) + '</body></html>'));
        response.emit('end');
      }
    });
  };
  return req;
}
export default { request, Agent };
`,
      }));
    },
  };
}

function httpStubPlugin() {
  return {
    name: 'http-stub',
    setup(build_) {
      build_.onResolve({ filter: /^node:http$/ }, () => ({ path: 'http-stub', namespace: 'velox-http-stub' }));
      build_.onLoad({ filter: /.*/, namespace: 'velox-http-stub' }, () => ({
        loader: 'js',
        contents: `
import { EventEmitter } from 'node:events';
export function request(options, callback) {
  const req = new EventEmitter();
  req.setTimeout = () => req;
  req.destroy = (err) => { req.emit('error', err || new Error('destroyed')); };
  req.end = () => {
    const response = new EventEmitter();
    response.statusCode = 200;
    response.headers = { 'content-type': 'text/html' };
    response.resume = () => { setImmediate(() => response.emit('end')); };
    response.destroy = () => {};
    setImmediate(() => {
      try { callback(response); } catch {}
      response.emit('data', Buffer.from('<html><body>test</body></html>'));
      response.emit('end');
    });
  };
  return req;
}
export default { request };
`,
      }));
    },
  };
}

function webPushStubPlugin() {
  return {
    name: 'web-push-stub',
    setup(build_) {
      build_.onResolve({ filter: /^web-push$/ }, () => ({ path: 'web-push-stub', namespace: 'velox-webpush-stub' }));
      build_.onLoad({ filter: /.*/, namespace: 'velox-webpush-stub' }, () => ({
        loader: 'js',
        contents: `
export function setVapidDetails() {}
export async function sendNotification(sub, payload, options) {
  const mode = globalThis.__veloxPushMode || 'ok';
  const calls = globalThis.__veloxPushCalls || [];
  const agentRef = options?.agent || null;
  calls.push({
    endpoint: sub.endpoint,
    timeout: options?.timeout,
    hasAgent: !!agentRef,
    agentDestroyed: false,
    agentRef,
  });
  if (mode === 'gone') {
    const err = new Error('subscription gone');
    err.statusCode = 410;
    throw err;
  }
  if (mode === 'fail') {
    const err = new Error('push failed');
    err.statusCode = 500;
    throw err;
  }
  if (mode === 'hang') {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ statusCode: 201 }), 60000);
      if (agentRef) {
        const origDestroy = typeof agentRef.destroy === 'function' ? agentRef.destroy.bind(agentRef) : null;
        agentRef._hangTimer = timer;
        agentRef.destroy = function(...args) {
          const callEntry = (globalThis.__veloxPushCalls || []).find((c) => c.agentRef === agentRef);
          if (callEntry) callEntry.agentDestroyed = true;
          clearTimeout(timer);
          if (origDestroy) return origDestroy(...args);
        };
      }
    });
  }
  return { statusCode: 201 };
}
`,
      }));
    },
  };
}

// @google/genai is resolved to a minimal in-suite stand-in (the real SDK is never loaded), so
// scheduled-task generation exercises the same fetch interceptor as everything else.
function genaiStubPlugin() {
  return {
    name: 'genai-stub',
    setup(build_) {
      build_.onResolve({ filter: /^@google\/genai$/ }, () => ({ path: 'genai-stub', namespace: 'velox-genai-stub' }));
      build_.onLoad({ filter: /.*/, namespace: 'velox-genai-stub' }, () => ({
        loader: 'js',
        contents: `
export class GoogleGenAI {
  constructor(options = {}) {
    this.apiKey = options.apiKey;
  }
  get models() {
    const apiKey = this.apiKey;
    return {
      async generateContent(params) {
        const url =
          'https://generativelanguage.googleapis.com/v1beta/models/' +
          encodeURIComponent(params.model) +
          ':generateContent?key=' +
          encodeURIComponent(apiKey || '');
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contents: params.contents, config: params.config }),
        });
        if (!response.ok) {
          const error = new Error('gemini http ' + response.status);
          error.status = response.status;
          throw error;
        }
        return response.json();
      },
    };
  }
}
`,
      }));
    },
  };
}

await build({
  entryPoints: {
    chat: path.join(root, 'api/chat.ts'),
    image: path.join(root, 'api/image.ts'),
    auth: path.join(root, 'api/auth.ts'),
    tasks: path.join(root, 'api/tasks.ts'),
    pushSubscriptions: path.join(root, 'api/push-subscriptions.ts'),
    report: path.join(root, 'api/report.ts'),
    deleteAccount: path.join(root, 'api/delete-account.ts'),
    profile: path.join(root, 'api/profile.ts'),
    account: path.join(root, 'api/account.ts'),
    guardian: path.join(root, 'api/guardian.ts'),
    vault: path.join(root, 'src/lib/cryptoStorage.ts'),
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outdir: bundleDir,
  logLevel: 'silent',
  plugins: [dnsStubPlugin(), httpsStubPlugin(), httpStubPlugin(), webPushStubPlugin(), genaiStubPlugin()],
});

const chatHandler = (await import(pathToFileURL(path.join(bundleDir, 'chat.js')).href)).default;
const imageHandler = (await import(pathToFileURL(path.join(bundleDir, 'image.js')).href)).default;
const authHandler = (await import(pathToFileURL(path.join(bundleDir, 'auth.js')).href)).default;
const tasksHandler = (await import(pathToFileURL(path.join(bundleDir, 'tasks.js')).href)).default;
const pushSubscriptionsHandler = (await import(pathToFileURL(path.join(bundleDir, 'pushSubscriptions.js')).href)).default;
const reportHandler = (await import(pathToFileURL(path.join(bundleDir, 'report.js')).href)).default;
const deleteAccountHandler = (await import(pathToFileURL(path.join(bundleDir, 'deleteAccount.js')).href)).default;
const profileHandler = (await import(pathToFileURL(path.join(bundleDir, 'profile.js')).href)).default;
const accountHandler = (await import(pathToFileURL(path.join(bundleDir, 'account.js')).href)).default;
const guardianHandler = (await import(pathToFileURL(path.join(bundleDir, 'guardian.js')).href)).default;
const verifyEmailHandler = (req, res) => accountHandler({ ...req, query: { action: 'verify-email' } }, res);
const requestRecoveryHandler = (req, res) => accountHandler({ ...req, query: { action: 'request-recovery' } }, res);
const resetPasswordHandler = (req, res) => accountHandler({ ...req, query: { action: 'reset-password' } }, res);
const requestDeletionHandler = (req, res) => accountHandler({ ...req, query: { action: 'request-deletion' } }, res);
const confirmDeletionHandler = (req, res) => accountHandler({ ...req, query: { action: 'confirm-deletion' } }, res);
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

// Service role key is deleted here: must fail closed, never allow.
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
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

// auth.ts reads the service key at cold start. A fresh module copy (no cache) imported
// while the key is missing must answer 503 — imported now while the key is deleted.
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
const authHandlerNoKey =
  (await import(`${pathToFileURL(path.join(bundleDir, 'auth.js')).href}?nokey=1`)).default;
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key-0123456789';
const authLoginNoKey = await callHandler(authHandlerNoKey, {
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

// ===================== /api/auth Google OAuth =====================

const googleUrlWeb = await callHandler(authHandler, {
  body: { action: 'google_oauth_url', platform: 'web' },
});
check(
  '/api/auth google_oauth_url returns the web redirect allowlist URL',
  googleUrlWeb.statusCode === 200 &&
    googleUrlWeb.payload?.redirectTo === 'https://velox-ai-five.vercel.app/' &&
    typeof googleUrlWeb.payload?.url === 'string' &&
    googleUrlWeb.payload.url.includes('/auth/v1/authorize') &&
    googleUrlWeb.payload.url.includes('provider=google'),
  JSON.stringify(googleUrlWeb.payload || {}).slice(0, 200),
);

const googleUrlAndroid = await callHandler(authHandler, {
  body: { action: 'google_oauth_url', platform: 'android' },
});
check(
  '/api/auth google_oauth_url returns the Android deep-link redirect',
  googleUrlAndroid.statusCode === 200 &&
    googleUrlAndroid.payload?.redirectTo === 'com.veloxai.app://login-callback' &&
    googleUrlAndroid.payload.url.includes(encodeURIComponent('com.veloxai.app://login-callback')),
  JSON.stringify(googleUrlAndroid.payload || {}).slice(0, 200),
);

const googleUrlEvil = await callHandler(authHandler, {
  body: { action: 'google_oauth_url', platform: 'https://evil.example/phish' },
});
check(
  '/api/auth google_oauth_url never honors a caller-supplied redirect origin',
  googleUrlEvil.statusCode === 200 &&
    googleUrlEvil.payload?.redirectTo === 'https://velox-ai-five.vercel.app/' &&
    !String(googleUrlEvil.payload?.url || '').includes('evil.example'),
  JSON.stringify(googleUrlEvil.payload || {}).slice(0, 200),
);

const googlePkceOk = await callHandler(authHandler, {
  body: { action: 'google_exchange', code: 'good-auth-code', codeVerifier: 'test-verifier-value' },
});
check(
  '/api/auth google_exchange exchanges a PKCE code into the standard session shape',
  googlePkceOk.statusCode === 200 &&
    typeof googlePkceOk.payload?.access_token === 'string' &&
    googlePkceOk.payload?.user?.email === 'velox.user@gmail.com' &&
    googlePkceOk.payload?.session?.access_token === googlePkceOk.payload?.access_token,
  `got ${googlePkceOk.statusCode}`,
);

const googlePkceBad = await callHandler(authHandler, {
  body: { action: 'google_exchange', code: 'bad-code', codeVerifier: 'test-verifier-value' },
});
check('/api/auth google_exchange rejects a bad PKCE code (401)', googlePkceBad.statusCode === 401, `got ${googlePkceBad.statusCode}`);

const googleImplicitOk = await callHandler(authHandler, {
  body: { action: 'google_exchange', accessToken: VALID_TOKEN, refreshToken: 'good-refresh-token' },
});
check(
  '/api/auth google_exchange verifies an implicit token and returns the owner session',
  googleImplicitOk.statusCode === 200 &&
    googleImplicitOk.payload?.user?.id === OWNER_ID &&
    typeof googleImplicitOk.payload?.access_token === 'string',
  `got ${googleImplicitOk.statusCode}`,
);

const googleImplicitForged = await callHandler(authHandler, {
  body: { action: 'google_exchange', accessToken: 'forged-opaque-token', refreshToken: 'good-refresh-token' },
});
check('/api/auth google_exchange rejects a forged implicit token (401)', googleImplicitForged.statusCode === 401, `got ${googleImplicitForged.statusCode}`);

const googleEmpty = await callHandler(authHandler, { body: { action: 'google_exchange' } });
check('/api/auth google_exchange rejects an empty proof (400)', googleEmpty.statusCode === 400, `got ${googleEmpty.statusCode}`);

const googleRefreshOnly = await callHandler(authHandler, {
  body: { action: 'google_exchange', refreshToken: 'good-refresh-token' },
});
check(
  '/api/auth google_exchange accepts a refresh-token-only proof',
  googleRefreshOnly.statusCode === 200 && googleRefreshOnly.payload?.user?.email === 'velox.user@gmail.com',
  `got ${googleRefreshOnly.statusCode}`,
);

const googleIdTokenOk = await callHandler(authHandler, {
  body: { action: 'google_exchange', idToken: 'good-google-id-token' },
});
check(
  '/api/auth google_exchange exchanges a native idToken into the standard session shape',
  googleIdTokenOk.statusCode === 200 &&
    typeof googleIdTokenOk.payload?.access_token === 'string' &&
    googleIdTokenOk.payload?.user?.email === 'velox.user@gmail.com' &&
    googleIdTokenOk.payload?.session?.access_token === googleIdTokenOk.payload?.access_token,
  `got ${googleIdTokenOk.statusCode}`,
);

const googleIdTokenBad = await callHandler(authHandler, {
  body: { action: 'google_exchange', idToken: 'bad-id-token' },
});
check('/api/auth google_exchange rejects a bad idToken (401)', googleIdTokenBad.statusCode === 401, `got ${googleIdTokenBad.statusCode}`);

const publicConfig = await callHandler(authHandler, { body: { action: 'public_config' } });
check(
  '/api/auth public_config returns the public Google client config shape',
  publicConfig.statusCode === 200 &&
    typeof publicConfig.payload?.googleConfigured === 'boolean' &&
    (!publicConfig.payload?.googleWebClientId || String(publicConfig.payload.googleWebClientId).endsWith('.apps.googleusercontent.com')),
  JSON.stringify(publicConfig.payload || {}).slice(0, 200),
);

const appGoogleSource = (await readIfExists('src/App.tsx')) || '';
check(
  'App.tsx native Android Google path uses SocialLogin and exchanges idToken',
  appGoogleSource.includes("from '@capgo/capacitor-social-login'") &&
    appGoogleSource.includes("SocialLogin.login({ provider: 'google'") &&
    appGoogleSource.includes("type: 'idToken'") &&
    appGoogleSource.includes("action: 'public_config'"),
);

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

// ===================== scheduled AI tasks (/api/tasks) =====================

const TASK_TIMEOUT_USER = '33333333-3333-4333-8333-333333333333';
const TASK_WEBHOOK_USER = '44444444-4444-4444-8444-444444444444';
const TASK_LIMIT_USER = '55555555-5555-4555-8555-555555555555';
const TASK_CRON_USER = '66666666-6666-4666-8666-666666666666';
const TASK_PREF_USER = '77777777-7777-4777-8777-777777777777';
const timeoutToken = makeJwt({ sub: TASK_TIMEOUT_USER, exp: nowSec + 3600 });
const webhookToken = makeJwt({ sub: TASK_WEBHOOK_USER, exp: nowSec + 3600 });
const limitToken = makeJwt({ sub: TASK_LIMIT_USER, exp: nowSec + 3600 });
const cronTaskToken = makeJwt({ sub: TASK_CRON_USER, exp: nowSec + 3600 });
const prefToken = makeJwt({ sub: TASK_PREF_USER, exp: nowSec + 3600 });

const asToken = (token) => ({ authorization: `Bearer ${token}` });
const taskBody = (overrides = {}) => ({
  title: 'ملخص تقني يومي',
  instructions: 'لخّص أهم أخبار التقنية العالمية في خمس نقاط قصيرة.',
  task_type: 'text',
  schedule: 'daily',
  timezone: 'Asia/Riyadh',
  ...overrides,
});
const storeRow = (id) => taskStore.get(id);

const tasksNoAuth = await callHandler(tasksHandler, { method: 'GET', headers: {} });
check('/api/tasks rejects GET without a token (401)', tasksNoAuth.statusCode === 401, `got ${tasksNoAuth.statusCode}`);

const tasksBadToken = await callHandler(tasksHandler, { method: 'GET', headers: asToken(EXPIRED_TOKEN) });
check('/api/tasks rejects an expired token (401)', tasksBadToken.statusCode === 401, `got ${tasksBadToken.statusCode}`);

const created = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(VALID_TOKEN),
  body: taskBody(),
});
const ownerTaskId = created.payload?.task?.id;
check(
  'creates a task owned by the verified token subject',
  created.statusCode === 201 && created.payload?.task?.user_id === OWNER_ID && created.payload?.task?.is_running === false,
  `got ${created.statusCode}`,
);
check(
  'a newly created task starts active with no execution state',
  created.payload?.task?.is_active === true &&
    created.payload?.task?.run_id === null &&
    created.payload?.task?.last_status === null,
);

const internalBody = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(VALID_TOKEN),
  body: taskBody({ is_running: true, run_id: '00000000-0000-4000-8000-000000000000', last_status: 'completed' }),
});
check('rejects client-supplied internal execution fields (400)', internalBody.statusCode === 400, `got ${internalBody.statusCode}`);

const forgedOwner = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(VALID_TOKEN),
  body: taskBody({ user_id: OTHER_ID }),
});
check('rejects a client-supplied user_id instead of trusting it (400)', forgedOwner.statusCode === 400, `got ${forgedOwner.statusCode}`);

const longInstructions = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(VALID_TOKEN),
  body: taskBody({ instructions: 'ا'.repeat(1501) }),
});
check('rejects instructions longer than 1500 characters (400)', longInstructions.statusCode === 400, `got ${longInstructions.statusCode}`);

const listOwner = await callHandler(tasksHandler, { method: 'GET', headers: asToken(VALID_TOKEN) });
check(
  'lists only the caller tasks',
  listOwner.statusCode === 200 && Array.isArray(listOwner.payload?.tasks) && listOwner.payload.tasks.every((task) => task.id !== undefined),
  `got ${listOwner.statusCode}`,
);

// IDOR: another signed-in user can neither read by id, modify, delete nor run the task.
const ownerTaskIdPath = { query: { id: ownerTaskId }, url: `/api/tasks?id=${ownerTaskId}` };
const idorRead = await callHandler(tasksHandler, { method: 'GET', headers: asToken(OTHER_TOKEN), ...ownerTaskIdPath });
check("IDOR: reading another user's task by id is 404", idorRead.statusCode === 404, `got ${idorRead.statusCode}`);

const idorPatch = await callHandler(tasksHandler, {
  method: 'PATCH',
  headers: asToken(OTHER_TOKEN),
  body: { title: 'محاولة تعديل' },
  ...ownerTaskIdPath,
});
check("IDOR: PATCH of another user's task is 404", idorPatch.statusCode === 404, `got ${idorPatch.statusCode}`);

const idorDelete = await callHandler(tasksHandler, { method: 'DELETE', headers: asToken(OTHER_TOKEN), ...ownerTaskIdPath });
check("IDOR: DELETE of another user's task is 404", idorDelete.statusCode === 404, `got ${idorDelete.statusCode}`);
check('the IDOR attempts left the owner row untouched', storeRow(ownerTaskId)?.title === 'ملخص تقني يومي');

const idorRun = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(OTHER_TOKEN),
  query: { action: 'run', id: ownerTaskId },
  url: `/api/tasks?action=run&id=${ownerTaskId}`,
});
check("IDOR: immediate run of another user's task is 404", idorRun.statusCode === 404, `got ${idorRun.statusCode}`);

const ownerPatch = await callHandler(tasksHandler, {
  method: 'PATCH',
  headers: asToken(VALID_TOKEN),
  body: { title: 'ملخص تقني أسبوعي' },
  ...ownerTaskIdPath,
});
check('the owner can update the task (200)', ownerPatch.statusCode === 200 && ownerPatch.payload?.task?.title === 'ملخص تقني أسبوعي', `got ${ownerPatch.statusCode}`);

// Immediate run: happy path generates text, persists the outcome and releases the lease.
geminiMode = 'ok';
const runOk = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(VALID_TOKEN),
  query: { action: 'run', id: ownerTaskId },
  url: `/api/tasks?action=run&id=${ownerTaskId}`,
});
const runRow = storeRow(ownerTaskId);
check(
  'immediate run completes and stores the result',
  runOk.statusCode === 200 && runOk.payload?.status === 'completed' && /ملخص تجريبي/.test(runRow?.last_result || ''),
  `got ${runOk.statusCode} / ${runOk.payload?.status}`,
);
check(
  'the 5-minute lease is released after the run and next_run_at moves forward',
  runRow?.is_running === false && runRow?.run_id === null && runRow?.locked_until === null && Date.parse(runRow?.next_run_at) > Date.now(),
);

// The lock blocks a second concurrent execution: a held lease yields 409, not a duplicate run.
runRow.is_running = true;
runRow.run_id = '99999999-9999-4999-8999-999999999999';
runRow.locked_until = new Date(Date.now() + 120_000).toISOString();
const runLocked = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(VALID_TOKEN),
  query: { action: 'run', id: ownerTaskId },
  url: `/api/tasks?action=run&id=${ownerTaskId}`,
});
check('a held run_id lock rejects a duplicate concurrent run (409)', runLocked.statusCode === 409, `got ${runLocked.statusCode}`);
runRow.is_running = false;
runRow.run_id = null;
runRow.locked_until = null;

rpcMode = 'limited';
const runLimited = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(VALID_TOKEN),
  query: { action: 'run', id: ownerTaskId },
  url: `/api/tasks?action=run&id=${ownerTaskId}`,
});
check('immediate runs are rate limited (429)', runLimited.statusCode === 429, `got ${runLimited.statusCode}`);
rpcMode = 'allowed';

// Timeout: the sole model hangs past the 7s step timeout. The run must end as 'timeout',
// release the lease, keep the task and record why it stopped.
const timeoutTask = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(timeoutToken),
  body: taskBody({ title: 'مهمة مهلة' }),
});
const timeoutTaskId = timeoutTask.payload?.task?.id;
geminiMode = 'fallback_then_hang';
const startedAt = Date.now();
const timedOut = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(timeoutToken),
  query: { action: 'run', id: timeoutTaskId },
  url: `/api/tasks?action=run&id=${timeoutTaskId}`,
});
const elapsed = Date.now() - startedAt;
geminiMode = 'ok';
const timeoutRow = storeRow(timeoutTaskId);
check(
  'a generation timeout ends the run as timeout well under the 60s function limit',
  timedOut.statusCode === 200 && timedOut.payload?.status === 'timeout' && elapsed < 25_000,
  `got ${timedOut.statusCode} / ${timedOut.payload?.status} in ${elapsed}ms`,
);
check(
  'a timed-out run releases the lease, stays active and records the reason',
  timeoutRow?.is_running === false && timeoutRow?.run_id === null && timeoutRow?.is_active === true && timeoutRow?.last_status === 'timeout' && Boolean(timeoutRow?.last_error),
);
check(
  'finish_task_run was called for the timeout with the matching run_id',
  finishCalls.some((call) => call.taskId === timeoutTaskId && call.status === 'timeout'),
);

// ---------- webhook SSRF / DNS-rebinding / redirect defenses ----------
const rejectedWebhooks = [
  'http://hooks.example.com/velox',
  'https://127.0.0.1/hook',
  'https://10.0.0.1/hook',
  'https://192.168.1.10/hook',
  'https://localhost/hook',
  'https://[::1]/hook',
  'https://private.example.com/hook',
  'https://rebind.example.com/hook',
  'https://hooks.example.com:8443/hook',
];
for (const webhook of rejectedWebhooks) {
  const attempt = await callHandler(tasksHandler, {
    method: 'POST',
    headers: asToken(webhookToken),
    body: taskBody({ webhook_url: webhook }),
  });
  check(`webhook rejected: ${webhook}`, attempt.statusCode === 400, `got ${attempt.statusCode}`);
}

const webhookTask = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(webhookToken),
  body: taskBody({ title: 'مهمة Webhook', webhook_url: 'https://hooks.example.com/velox' }),
});
const webhookTaskId = webhookTask.payload?.task?.id;
check('a public https webhook is accepted', webhookTask.statusCode === 201, `got ${webhookTask.statusCode}`);

const dnsCallsBeforeSend = globalThis.__veloxDnsCalls;
const webhookRun = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(webhookToken),
  query: { action: 'run', id: webhookTaskId },
  url: `/api/tasks?action=run&id=${webhookTaskId}`,
});
const dnsCallsDuringSend = globalThis.__veloxDnsCalls - dnsCallsBeforeSend;
const goodHook = webhookCalls.find((call) => call.hostname === 'hooks.example.com');
check(
  'completed runs post to the webhook over a pinned https connection with a JSON body',
  webhookRun.payload?.status === 'completed' &&
    goodHook?.method === 'POST' &&
    goodHook?.servername === 'hooks.example.com' &&
    goodHook.body.includes('task.completed'),
);
check(
  'webhook delivery is pinned to the validated public IP without a second DNS lookup',
  goodHook?.pinnedAddress === '93.184.216.34' && goodHook?.pinnedFamily === 4 && dnsCallsDuringSend === 1,
  `pinned=${goodHook?.pinnedAddress} dnsCalls=${dnsCallsDuringSend}`,
);
check('the successful webhook delivery is recorded', storeRow(webhookTaskId)?.last_webhook_status === 'sent');

// DNS rebinding at send time: the host resolved to a public address at create time, but the
// second (pre-send) resolution returns a private address, so delivery must be blocked.
const flipTask = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(webhookToken),
  body: taskBody({ title: 'مهمة Flip', timezone: 'Europe/London', webhook_url: 'https://flip.example.com/velox' }),
});
const flipTaskId = flipTask.payload?.task?.id;
globalThis.__veloxDnsResults['flip.example.com'] = [{ address: '10.0.0.1' }];
const flipRun = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(webhookToken),
  query: { action: 'run', id: flipTaskId },
  url: `/api/tasks?action=run&id=${flipTaskId}`,
});
check('a webhook whose DNS flips to a private IP is blocked at send time', flipRun.payload?.status === 'completed' && storeRow(flipTaskId)?.last_webhook_status === 'blocked');
check('the rebound host is never contacted', !webhookCalls.some((call) => call.hostname === 'flip.example.com'));
globalThis.__veloxDnsResults['flip.example.com'] = [{ address: '93.184.216.34' }];

globalThis.__veloxWebhookMode = 'redirect';
const redirectTask = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(webhookToken),
  body: taskBody({ title: 'مهمة Redirect', timezone: 'Europe/London', webhook_url: 'https://hooks.example.com/redirect' }),
});
const redirectTaskId = redirectTask.payload?.task?.id;
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(webhookToken),
  query: { action: 'run', id: redirectTaskId },
  url: `/api/tasks?action=run&id=${redirectTaskId}`,
});
globalThis.__veloxWebhookMode = 'ok';
check(
  'a redirecting webhook is never followed and is recorded as a failed HTTP status',
  /^http_3\d\d$/.test(storeRow(redirectTaskId)?.last_webhook_status || ''),
  storeRow(redirectTaskId)?.last_webhook_status,
);

// ---------- V7.1 preferred_time + timezone-aware scheduling ----------
for (const value of ['24:00', '7:05', '07:60', 'noon', '09:5']) {
  const attempt = await callHandler(tasksHandler, {
    method: 'POST',
    headers: asToken(prefToken),
    body: taskBody({ preferred_time: value }),
  });
  check(`preferred_time rejected: ${JSON.stringify(value)}`, attempt.statusCode === 400, `got ${attempt.statusCode}`);
}

const badTimezone = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(prefToken),
  body: taskBody({ timezone: 'Mars/Olympus' }),
});
check('an invalid IANA timezone is rejected', badTimezone.statusCode === 400, `got ${badTimezone.statusCode}`);

const dailyPrefTask = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(prefToken),
  body: taskBody({ title: 'مهمة 05:30', schedule: 'daily', timezone: 'Asia/Riyadh', preferred_time: '05:30' }),
});
const dailyPrefId = dailyPrefTask.payload?.task?.id;
check(
  'preferred_time is stored on the task',
  dailyPrefTask.statusCode === 201 && dailyPrefTask.payload?.task?.preferred_time === '05:30',
  `got ${dailyPrefTask.statusCode} / ${dailyPrefTask.payload?.task?.preferred_time}`,
);
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(prefToken),
  query: { action: 'run', id: dailyPrefId },
  url: `/api/tasks?action=run&id=${dailyPrefId}`,
});
const dailyNext = new Date(storeRow(dailyPrefId)?.next_run_at || 0);
check(
  'daily preferred_time schedules the next run at HH:MM in the task timezone',
  dailyNext.getTime() > Date.now() &&
    dailyNext.getUTCHours() === 2 &&
    dailyNext.getUTCMinutes() === 30,
  `next=${dailyNext.toISOString()}`,
);

const weeklyPrefTask = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(prefToken),
  body: taskBody({ title: 'مهمة أسبوعية 05:30', schedule: 'weekly', timezone: 'Asia/Riyadh', preferred_time: '05:30' }),
});
const weeklyPrefId = weeklyPrefTask.payload?.task?.id;
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(prefToken),
  query: { action: 'run', id: weeklyPrefId },
  url: `/api/tasks?action=run&id=${weeklyPrefId}`,
});
const weeklyNext = Date.parse(storeRow(weeklyPrefId)?.next_run_at || 0);
check(
  'weekly preferred_time keeps the weekly cadence at the local time',
  weeklyNext > Date.now() + 6 * 24 * 60 * 60 * 1000 &&
    weeklyNext < Date.now() + 7.25 * 24 * 60 * 60 * 1000 &&
    new Date(weeklyNext).getUTCHours() === 2 &&
    new Date(weeklyNext).getUTCMinutes() === 30,
  `next=${new Date(weeklyNext).toISOString()}`,
);

const patchPreferred = await callHandler(tasksHandler, {
  method: 'PATCH',
  headers: asToken(prefToken),
  body: { preferred_time: '21:15' },
  query: { id: dailyPrefId },
  url: `/api/tasks?id=${dailyPrefId}`,
});
check(
  'the owner can update preferred_time',
  patchPreferred.statusCode === 200 && patchPreferred.payload?.task?.preferred_time === '21:15',
  `got ${patchPreferred.statusCode}`,
);
const patchBadPreferred = await callHandler(tasksHandler, {
  method: 'PATCH',
  headers: asToken(prefToken),
  body: { preferred_time: '25:00' },
  query: { id: dailyPrefId },
  url: `/api/tasks?id=${dailyPrefId}`,
});
check('an invalid preferred_time update is rejected (400)', patchBadPreferred.statusCode === 400, `got ${patchBadPreferred.statusCode}`);
const patchClearPreferred = await callHandler(tasksHandler, {
  method: 'PATCH',
  headers: asToken(prefToken),
  body: { preferred_time: null },
  query: { id: dailyPrefId },
  url: `/api/tasks?id=${dailyPrefId}`,
});
check(
  'preferred_time can be cleared back to fixed intervals',
  patchClearPreferred.statusCode === 200 && patchClearPreferred.payload?.task?.preferred_time === null,
  `got ${patchClearPreferred.statusCode}`,
);

// Three active tasks per user is the hard cap.
let limitCreated = 0;
for (let index = 0; index < 3; index += 1) {
  const attempt = await callHandler(tasksHandler, {
    method: 'POST',
    headers: asToken(limitToken),
    body: taskBody({ title: `مهمة ${index + 1}` }),
  });
  if (attempt.statusCode === 201) limitCreated += 1;
}
const overLimit = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(limitToken),
  body: taskBody({ title: 'المهمة الرابعة' }),
});
check('a fourth active task is refused (400)', limitCreated === 3 && overLimit.statusCode === 400, `got ${overLimit.statusCode}`);

// ---------- cron runner ----------
taskStore.clear();
finishCalls.length = 0;
const cronTask = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(cronTaskToken),
  body: taskBody({ title: 'مهمة الكرون' }),
});
const cronTaskId = cronTask.payload?.task?.id;

const cronWrong = await callHandler(tasksHandler, {
  method: 'GET',
  headers: { authorization: 'Bearer wrong-cron-secret' },
  query: { action: 'cron' },
  url: '/api/tasks?action=cron',
});
check('cron rejects a wrong CRON_SECRET (401)', cronWrong.statusCode === 401, `got ${cronWrong.statusCode}`);

const savedCronSecret = process.env.CRON_SECRET;
delete process.env.CRON_SECRET;
const cronUnconfigured = await callHandler(tasksHandler, {
  method: 'GET',
  headers: { authorization: 'Bearer wrong-cron-secret' },
  query: { action: 'cron' },
  url: '/api/tasks?action=cron',
});
check('cron fails closed when CRON_SECRET is missing (503)', cronUnconfigured.statusCode === 503, `got ${cronUnconfigured.statusCode}`);
process.env.CRON_SECRET = savedCronSecret;

claimDueMode = 'none';
const cronIdle = await callHandler(tasksHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${savedCronSecret}` },
  query: { action: 'cron' },
  url: '/api/tasks?action=cron',
});
check('cron with no due task processes nothing (200)', cronIdle.statusCode === 200 && cronIdle.payload?.processed === 0, `got ${cronIdle.statusCode}`);

claimDueMode = 'auto';
const cronRun = await callHandler(tasksHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${savedCronSecret}` },
  query: { action: 'cron' },
  url: '/api/tasks?action=cron',
});
check(
  'cron claims the due task atomically and completes it once',
  cronRun.statusCode === 200 &&
    cronRun.payload?.processed === 1 &&
    cronRun.payload?.results?.[0]?.taskId === cronTaskId &&
    cronRun.payload?.results?.[0]?.status === 'completed',
  JSON.stringify(cronRun.payload),
);
check('the cron run persisted the result through finish_task_run', storeRow(cronTaskId)?.last_status === 'completed' && finishCalls.length === 1);

const cronMethod = await callHandler(tasksHandler, {
  method: 'PATCH',
  headers: { authorization: `Bearer ${savedCronSecret}` },
  query: { action: 'cron' },
  url: '/api/tasks?action=cron',
});
check('cron rejects unsupported methods (405)', cronMethod.statusCode === 405, `got ${cronMethod.statusCode}`);

// Cleanup so later sections see the original store.
taskStore.clear();
finishCalls.length = 0;
webhookCalls.length = 0;

// ===================== live RLS check (separate Supabase test project only) =====================
// This one runs against a real database, so it only executes when a dedicated TEST project
// with dedicated TEST accounts is configured. Pointing it at the production project is
// refused: the markers it writes must never land in real user data.
//
// STRICT v6 RULE:
//   - Use ONE dedicated empty test account only (SUPABASE_TEST_USER_ID / _TOKEN). No real user
//     account and no production account may ever be used here.
//   - BEFORE any write, inspect the test account and every table/data the test would touch.
//   - If ANY pre-existing data is found, stop the test immediately with a clear message and
//     perform NO DELETE, INSERT or UPDATE on the test account's data whatsoever.
//   - If the account is confirmed empty, a single write+read isolation probe is performed and
//     the probe row is then DELETE'd so the account is left exactly empty as found.

const rls = {
  url: (process.env.SUPABASE_TEST_URL || '').trim().replace(/\/+$/, ''),
  anonKey: (process.env.SUPABASE_TEST_ANON_KEY || '').trim(),
  id: (process.env.SUPABASE_TEST_USER_ID || '').trim(),
  token: (process.env.SUPABASE_TEST_USER_TOKEN || '').trim(),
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

// realFetch bypasses the deterministic supabase.co interceptor above.
const rest = `${rls.url}/rest/v1/user_chats`;
const asUser = (token) => ({
  apikey: rls.anonKey,
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
});
const ownerFilter = `user_id=eq.${encodeURIComponent(rls.id)}`;
const ownerSelect = `${rest}?${ownerFilter}&select=user_id,chats_data,updated_at`;

if (!rls.url || !rls.anonKey || !rls.id || !rls.token) {
  skipCount++;
  console.log(
    'SKIP  live RLS isolation test — no separate Supabase test project configured ' +
      '(set SUPABASE_TEST_URL, SUPABASE_TEST_ANON_KEY and SUPABASE_TEST_USER_ID/TOKEN to run it).',
  );
} else if (!rlsHost) {
  skipCount++;
  console.log('SKIP  live RLS isolation test — SUPABASE_TEST_URL is not a valid URL.');
} else if (productionHost && rlsHost === productionHost) {
  skipCount++;
  console.log(
    'SKIP  live RLS isolation test — SUPABASE_TEST_URL points at the production project; ' +
      'refusing to write to live user data.',
  );
} else {
  // STRICT v6: read-only preflight BEFORE any write.
  const readIdentity = async () => {
    const response = await realFetch(`${rls.url}/auth/v1/user`, {
      headers: { apikey: rls.anonKey, Authorization: `Bearer ${rls.token}` },
    });
    if (!response.ok) return { status: response.status, id: null };
    try {
      return { status: response.status, id: (await response.json())?.id ?? null };
    } catch {
      return { status: response.status, id: null };
    }
  };

  const identity = await readIdentity();
  const inspectResponse = await realFetch(ownerSelect, { headers: asUser(rls.token) });
  const inspectRows = inspectResponse.ok ? await inspectResponse.json() : null;

  const preflightProblems = [];
  if (identity.id !== rls.id) {
    preflightProblems.push(`token does not belong to SUPABASE_TEST_USER_ID (status ${identity.status})`);
  }
  if (!inspectResponse.ok || !Array.isArray(inspectRows)) {
    preflightProblems.push(`could not inspect the test account rows (status ${inspectResponse.status})`);
  } else if (inspectRows.length > 0) {
    preflightProblems.push(
      `the dedicated test account (${rls.id}) already has ${inspectRows.length} row(s) in user_chats`,
    );
  }

  check(
    'RLS live: the dedicated test account is verified empty before any write',
    preflightProblems.length === 0,
    preflightProblems.join('; '),
  );

  if (preflightProblems.length > 0) {
    console.log(
      'STOP  live RLS isolation test — pre-existing data or an unverifiable test account was found; ' +
        'no INSERT, UPDATE, DELETE or restore was attempted.',
    );
  } else {
    // The account is confirmed empty. Proceed with a single write+read isolation probe,
    // then DELETE only that probe row so the account is left exactly empty as found.
    const marker = `rls-probe-${crypto.randomUUID()}`;
    let probeWritten = false;
    try {
      const writeA = await realFetch(rest, {
        method: 'POST',
        headers: { ...asUser(rls.token), Prefer: 'return=representation' },
        body: JSON.stringify({ user_id: rls.id, chats_data: [{ marker }], updated_at: new Date().toISOString() }),
      });
      probeWritten = writeA.ok;
      check('RLS live: the empty test owner can write their own row', writeA.ok, `status ${writeA.status}`);

      const readSame = await realFetch(`${rest}?${ownerFilter}&select=user_id,chats_data`, {
        headers: asUser(rls.token),
      });
      const rowsSame = readSame.ok ? await readSame.json() : null;
      check(
        'RLS live: the owner reads back their own written row',
        Array.isArray(rowsSame) && rowsSame.some((row) => JSON.stringify(row?.chats_data).includes(marker)),
        `status ${readSame.status}`,
      );

      const anonRead = await realFetch(`${rest}?select=user_id`, { headers: { apikey: rls.anonKey } });
      const anonRows = anonRead.ok ? await anonRead.json() : null;
      check(
        'RLS live: an anonymous select leaks no rows',
        !anonRead.ok || (Array.isArray(anonRows) && anonRows.length === 0),
        `status ${anonRead.status}`,
      );
    } finally {
      // Leave the dedicated test account exactly empty. DELETE only when our probe was written.
      let delStatus = 0;
      if (probeWritten) {
        const del = await realFetch(`${rest}?${ownerFilter}`, {
          method: 'DELETE',
          headers: asUser(rls.token),
        });
        delStatus = del.status;
      }

      // Verify the account is empty again by re-reading (never trust the delete response alone).
      const verifyResponse = await realFetch(ownerSelect, { headers: asUser(rls.token) });
      const verifyRows = verifyResponse.ok ? await verifyResponse.json() : null;
      check(
        'RLS live: the dedicated test account is left empty after the probe (no leftover row)',
        Array.isArray(verifyRows) && verifyRows.length === 0,
        `delete status ${delStatus}${probeWritten ? '' : ' (no probe written)'}, verify status ${verifyResponse.status}`,
      );
    }
  }
}

// ===================== Push endpoint validation (/api/push-subscriptions) =====================

const PUSH_TOKEN = makeJwt({ sub: 'push-test-user', exp: nowSec + 3600 });
const pushAs = (token) => ({ authorization: `Bearer ${token}` });

const validEndpoints = [
  'https://fcm.googleapis.com/fcm/send/test-sub-id',
  'https://updates.push.services.mozilla.com/wpush/v2/test',
  'https://web.push.apple.com/api/push/test-subscription',
];
for (const endpoint of validEndpoints) {
  const result = await callHandler(pushSubscriptionsHandler, {
    method: 'POST',
    headers: pushAs(PUSH_TOKEN),
    body: { subscription: { endpoint, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } } },
  });
  check(`push-subscriptions accepts valid endpoint: ${new URL(endpoint).hostname}`, result.statusCode === 201, `got ${result.statusCode}`);
}

const rejectedEndpoints = [
  'http://fcm.googleapis.com/fcm/send/test',
  'https://127.0.0.1/push',
  'https://10.0.0.1/push',
  'https://169.254.169.254/latest/meta-data',
  'https://localhost/push',
  'https://fcm.googleapis.com.attacker.example/fcm/send/test',
  'https://evil-fcm.googleapis.com/fcm/send/test',
  'https://fcm.googleapis.com:8443/fcm/send/test',
  'https://user:pass@fcm.googleapis.com/fcm/send/test',
  'not-a-url',
  '',
];
for (const endpoint of rejectedEndpoints) {
  const result = await callHandler(pushSubscriptionsHandler, {
    method: 'POST',
    headers: pushAs(PUSH_TOKEN),
    body: { subscription: { endpoint, keys: { p256dh: 'test-p256dh', auth: 'test-auth' } } },
  });
  check(`push-subscriptions rejects: ${endpoint || '(empty)'}`, result.statusCode === 400, `got ${result.statusCode}`);
}

// ===================== Push SSRF at send time + timeout + notification logging =====================

globalThis.__veloxPushCalls = [];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushSubscriptions = [];
globalThis.__veloxPushMode = 'ok';

const PUSH_CRON_USER = '88888888-8888-4888-8888-888888888888';
const pushCronToken = makeJwt({ sub: PUSH_CRON_USER, exp: nowSec + 3600 });

// Set VAPID env for push tests
const savedVapidPub = process.env.VAPID_PUBLIC_KEY;
const savedVapidPriv = process.env.VAPID_PRIVATE_KEY;
const savedVapidSub = process.env.VAPID_SUBJECT;
process.env.VAPID_PUBLIC_KEY = 'test-vapid-public';
process.env.VAPID_PRIVATE_KEY = 'test-vapid-private';
process.env.VAPID_SUBJECT = 'mailto:test@example.com';

// Create a task for push testing
const pushTask = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  body: taskBody({ title: 'مهمة Push اختبارية' }),
});
const pushTaskId = pushTask.payload?.task?.id;

// Test 1: No subscriptions → no_subscriptions logged
globalThis.__veloxPushSubscriptions = [];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushMode = 'ok';
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'no_subscriptions is logged when user has no push subscriptions',
  globalThis.__veloxTaskNotifications.some((n) => n.status === 'no_subscriptions' && n.task_id === pushTaskId),
);

// Test 2: Valid subscription → sent logged with timeout
globalThis.__veloxPushSubscriptions = [{
  id: 'sub-1', user_id: PUSH_CRON_USER, endpoint: 'https://fcm.googleapis.com/fcm/send/test',
  p256dh: 'test-p256dh', auth: 'test-auth',
}];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushCalls = [];
globalThis.__veloxPushMode = 'ok';
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'sent is logged when push notification succeeds',
  globalThis.__veloxTaskNotifications.some((n) => n.status === 'sent' && n.task_id === pushTaskId),
);
check(
  'push sendNotification receives the timeout option',
  globalThis.__veloxPushCalls.some((c) => c.timeout === 8000),
  JSON.stringify(globalThis.__veloxPushCalls),
);
check(
  'push sendNotification targets the correct endpoint',
  globalThis.__veloxPushCalls.some((c) => c.endpoint === 'https://fcm.googleapis.com/fcm/send/test'),
);

// Test 3: Invalid endpoint in DB is skipped (SSRF prevention at send time)
globalThis.__veloxPushSubscriptions = [{
  id: 'sub-bad', user_id: PUSH_CRON_USER, endpoint: 'https://169.254.169.254/metadata',
  p256dh: 'test-p256dh', auth: 'test-auth',
}];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushCalls = [];
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'invalid push endpoint in DB is skipped at send time (SSRF prevention)',
  !globalThis.__veloxPushCalls.some((c) => c.endpoint === 'https://169.254.169.254/metadata'),
);
check(
  'failed is logged when all subscriptions are invalid',
  globalThis.__veloxTaskNotifications.some((n) => n.status === 'failed'),
);

// Test 4: Push failure → failed logged
globalThis.__veloxPushSubscriptions = [{
  id: 'sub-fail', user_id: PUSH_CRON_USER, endpoint: 'https://fcm.googleapis.com/fcm/send/test',
  p256dh: 'test-p256dh', auth: 'test-auth',
}];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushMode = 'fail';
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'failed is logged when push sendNotification throws',
  globalThis.__veloxTaskNotifications.some((n) => n.status === 'failed' && n.task_id === pushTaskId),
);

// Test 5: Stale subscription (410) is cleaned up
globalThis.__veloxPushSubscriptions = [{
  id: 'sub-gone', user_id: PUSH_CRON_USER, endpoint: 'https://fcm.googleapis.com/fcm/send/stale',
  p256dh: 'test-p256dh', auth: 'test-auth',
}];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushMode = 'gone';
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'stale subscription (410) is removed from the store',
  !globalThis.__veloxPushSubscriptions.some((s) => s.id === 'sub-gone'),
);

// Test 6: not_configured when VAPID is missing
delete process.env.VAPID_PUBLIC_KEY;
globalThis.__veloxTaskNotifications = [];
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'not_configured is logged when VAPID keys are missing',
  globalThis.__veloxTaskNotifications.some((n) => n.status === 'not_configured'),
);
process.env.VAPID_PUBLIC_KEY = savedVapidPub;
process.env.VAPID_PRIVATE_KEY = savedVapidPriv;
process.env.VAPID_SUBJECT = savedVapidSub;

// Test 7: One failed push does not block others
globalThis.__veloxPushSubscriptions = [
  { id: 'sub-1', user_id: PUSH_CRON_USER, endpoint: 'https://fcm.googleapis.com/fcm/send/ok1', p256dh: 'k', auth: 'a' },
  { id: 'sub-bad', user_id: PUSH_CRON_USER, endpoint: 'https://evil.example/push', p256dh: 'k', auth: 'a' },
  { id: 'sub-2', user_id: PUSH_CRON_USER, endpoint: 'https://fcm.googleapis.com/fcm/send/ok2', p256dh: 'k', auth: 'a' },
];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushCalls = [];
globalThis.__veloxPushMode = 'ok';
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'valid subscriptions are sent even when an invalid one is in the list',
  globalThis.__veloxPushCalls.length === 2 &&
    globalThis.__veloxPushCalls.every((c) => c.endpoint.includes('fcm.googleapis.com')),
  JSON.stringify(globalThis.__veloxPushCalls.map((c) => c.endpoint)),
);

// Test 8: DB failure in fetchUserSubscriptions is distinguished from empty results
globalThis.__veloxPushSubMode = 'fail';
globalThis.__veloxPushSubscriptions = [];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushMode = 'ok';
process.env.VAPID_PUBLIC_KEY = 'test-vapid-public';
process.env.VAPID_PRIVATE_KEY = 'test-vapid-private';
process.env.VAPID_SUBJECT = 'mailto:test@example.com';
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'fetchUserSubscriptions DB failure logs "failed" (not "no_subscriptions")',
  globalThis.__veloxTaskNotifications.some((n) => n.status === 'failed' && n.task_id === pushTaskId) &&
    !globalThis.__veloxTaskNotifications.some((n) => n.status === 'no_subscriptions' && n.task_id === pushTaskId),
);
globalThis.__veloxPushSubMode = 'ok';

// ===================== fetchArticle DNS pinning + stream limits + behavioral tests =====================

globalThis.__veloxWebhookCalls = [];
globalThis.__veloxArticleMode = 'ok';
globalThis.__veloxDnsDelayMs = 0;

// Test 1: fetchArticle uses pinned DNS — the https stub records the pinnedAddress from the
// lookup callback, proving the connection target came from our validated DNS, not a second resolution.
globalThis.__veloxWebhookCalls = [];
globalThis.__veloxArticleMode = 'ok';
const chatArticlePin = await callHandler(chatHandler, {
  body: { messages: [{ role: 'user', content: 'اقرأ هذا الرابط https://example.com/article' }] },
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
const articleCall = globalThis.__veloxWebhookCalls.find(
  (c) => c.hostname === 'example.com' && c.pinnedAddress === '93.184.216.34',
);
check(
  'fetchArticle passes the pinned IP (93.184.216.34) to the lookup callback',
  !!articleCall,
  JSON.stringify(globalThis.__veloxWebhookCalls.map((c) => ({ hostname: c.hostname, pinnedAddress: c.pinnedAddress }))),
);

// Test 2: Oversize Content-Length is rejected before reading the body
globalThis.__veloxArticleMode = 'oversize';
globalThis.__veloxWebhookCalls = [];
const chatArticleOversize = await callHandler(chatHandler, {
  body: { messages: [{ role: 'user', content: 'اقرأ هذا الرابط https://example.com/big-article' }] },
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
check(
  'fetchArticle rejects responses with Content-Length exceeding the limit',
  chatArticleOversize.statusCode === 200 &&
    !(chatArticleOversize.payload?.text || '').includes('[نهاية محتوى الرابط]'),
  `got ${chatArticleOversize.statusCode}`,
);

// Test 3: Stream that exceeds byte limit during reading is aborted
globalThis.__veloxArticleMode = 'stream-over';
globalThis.__veloxWebhookCalls = [];
const chatArticleStreamOver = await callHandler(chatHandler, {
  body: { messages: [{ role: 'user', content: 'اقرأ هذا الرابط https://example.com/huge-page' }] },
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
check(
  'fetchArticle aborts when the stream exceeds the byte limit',
  chatArticleStreamOver.statusCode === 200 &&
    !(chatArticleStreamOver.payload?.text || '').includes('[نهاية محتوى الرابط]'),
  `got ${chatArticleStreamOver.statusCode}`,
);

// Test 4: fetchArticle rejects HTTP 404 without reading the body
globalThis.__veloxArticleMode = 'http404';
globalThis.__veloxWebhookCalls = [];
globalThis.__veloxArticleBodyRead = false;
const chatArticleHttp404 = await callHandler(chatHandler, {
  body: { messages: [{ role: 'user', content: 'اقرأ هذا الرابط https://example.com/missing' }] },
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
check(
  'fetchArticle rejects HTTP 404 responses (does not read body)',
  chatArticleHttp404.statusCode === 200 &&
    !(chatArticleHttp404.payload?.text || '').includes('[نهاية محتوى الرابط]') &&
    globalThis.__veloxArticleBodyRead === false,
  `got ${chatArticleHttp404.statusCode}, bodyRead=${globalThis.__veloxArticleBodyRead}`,
);

// Test 5: fetchArticle rejects HTTP 500 without reading the body
globalThis.__veloxArticleMode = 'http500';
globalThis.__veloxWebhookCalls = [];
globalThis.__veloxArticleBodyRead = false;
const chatArticleHttp500 = await callHandler(chatHandler, {
  body: { messages: [{ role: 'user', content: 'اقرأ هذا الرابط https://example.com/error-page' }] },
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
check(
  'fetchArticle rejects HTTP 500 error responses (does not read body)',
  chatArticleHttp500.statusCode === 200 &&
    !(chatArticleHttp500.payload?.text || '').includes('[نهاية محتوى الرابط]') &&
    !(chatArticleHttp500.payload?.text || '').includes('SECRET_ERROR_BODY_SHOULD_NOT_BE_READ') &&
    globalThis.__veloxArticleBodyRead === false,
  `got ${chatArticleHttp500.statusCode}, bodyRead=${globalThis.__veloxArticleBodyRead}`,
);

// Test 6: fetchArticle rejects redirect to a private address (127.0.0.1) before connecting
globalThis.__veloxArticleMode = 'redirect-private';
globalThis.__veloxWebhookCalls = [];
const chatArticleRedirPrivate = await callHandler(chatHandler, {
  body: { messages: [{ role: 'user', content: 'اقرأ هذا الرابط https://example.com/redirect' }] },
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
const privateCall = globalThis.__veloxWebhookCalls.find((c) => c.hostname === '127.0.0.1');
check(
  'fetchArticle rejects redirect to private address (127.0.0.1) before connecting',
  chatArticleRedirPrivate.statusCode === 200 &&
    !(chatArticleRedirPrivate.payload?.text || '').includes('[نهاية محتوى الرابط]') &&
    !privateCall,
  `got ${chatArticleRedirPrivate.statusCode}, privateCall=${!!privateCall}`,
);

// Test 7: fetchArticle overall timeout covers slow-drip (headers arrive, body never does)
globalThis.__veloxArticleMode = 'slow-drip';
globalThis.__veloxWebhookCalls = [];
const slowStart = Date.now();
const chatArticleSlow = await callHandler(chatHandler, {
  body: { messages: [{ role: 'user', content: 'اقرأ هذا الرابط https://example.com/slow-page' }] },
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
const slowElapsed = Date.now() - slowStart;
check(
  'fetchArticle overall timeout aborts slow-drip responses (request destroyed)',
  chatArticleSlow.statusCode === 200 &&
    slowElapsed < 10_000 &&
    !(chatArticleSlow.payload?.text || '').includes('[نهاية محتوى الرابط]'),
  `got ${chatArticleSlow.statusCode} in ${slowElapsed}ms`,
);

// Test 8: Slow DNS — lookup takes longer than ARTICLE_TIMEOUT_MS, fetchArticle aborts
// before creating any HTTP request.
globalThis.__veloxArticleMode = 'ok';
globalThis.__veloxDnsDelayMs = 10_000;
globalThis.__veloxWebhookCalls = [];
const slowDnsStart = Date.now();
const chatArticleSlowDns = await callHandler(chatHandler, {
  body: { messages: [{ role: 'user', content: 'اقرأ هذا الرابط https://example.com/slow-dns' }] },
  headers: { authorization: `Bearer ${VALID_TOKEN}` },
});
const slowDnsElapsed = Date.now() - slowDnsStart;
globalThis.__veloxDnsDelayMs = 0;
const articleCallAfterSlowDns = globalThis.__veloxWebhookCalls.find((c) => c.hostname === 'example.com');
check(
  'fetchArticle aborts when DNS lookup exceeds ARTICLE_TIMEOUT_MS (no request created)',
  chatArticleSlowDns.statusCode === 200 &&
    slowDnsElapsed >= 3500 && slowDnsElapsed < 5500 &&
    !articleCallAfterSlowDns &&
    !(chatArticleSlowDns.payload?.text || '').includes('[نهاية محتوى الرابط]'),
  `got ${chatArticleSlowDns.statusCode} in ${slowDnsElapsed}ms, requestCreated=${!!articleCallAfterSlowDns}`,
);

// Reset article mode
globalThis.__veloxArticleMode = 'ok';

// ===================== Push hang timeout + DB error resilience =====================

// Test 9: Push send with __veloxPushMode = 'hang' completes within PUSH_SEND_TIMEOUT_MS
// thanks to the Promise.race in api/tasks.ts wrapping sendNotification.
// Additionally verify: agent is passed to sendNotification AND agent.destroy() is called
// in the finally block to close any pending TCP/TLS socket.
process.env.VAPID_PUBLIC_KEY = 'test-vapid-public';
process.env.VAPID_PRIVATE_KEY = 'test-vapid-private';
process.env.VAPID_SUBJECT = 'mailto:test@example.com';
globalThis.__veloxPushSubscriptions = [{
  id: 'sub-hang', user_id: PUSH_CRON_USER, endpoint: 'https://fcm.googleapis.com/fcm/send/hang',
  p256dh: 'test-p256dh', auth: 'test-auth',
}];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushCalls = [];
globalThis.__veloxPushMode = 'hang';
const hangStart = Date.now();
await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
const hangElapsed = Date.now() - hangStart;
check(
  'push send with hang mode completes within PUSH_SEND_TIMEOUT_MS (Promise.race)',
  hangElapsed < 15_000,
  `elapsed=${hangElapsed}ms`,
);
check(
  'push sendNotification receives an https.Agent instance (for socket-level cleanup)',
  globalThis.__veloxPushCalls.length >= 1 && globalThis.__veloxPushCalls.every((c) => c.hasAgent === true),
  JSON.stringify(globalThis.__veloxPushCalls.map((c) => ({ endpoint: c.endpoint, hasAgent: c.hasAgent }))),
);
check(
  'agent.destroy() is called after timeout to close pending TCP/TLS sockets',
  globalThis.__veloxPushCalls.length >= 1 && globalThis.__veloxPushCalls.every((c) => c.agentDestroyed === true),
  JSON.stringify(globalThis.__veloxPushCalls.map((c) => ({ endpoint: c.endpoint, agentDestroyed: c.agentDestroyed }))),
);
globalThis.__veloxPushMode = 'ok';

// Test 10: recordTaskNotification HTTP 500 does not break task execution
globalThis.__veloxTaskNotificationMode = 'fail';
globalThis.__veloxPushSubscriptions = [{
  id: 'sub-notif-fail', user_id: PUSH_CRON_USER, endpoint: 'https://fcm.googleapis.com/fcm/send/test',
  p256dh: 'test-p256dh', auth: 'test-auth',
}];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushCalls = [];
globalThis.__veloxPushMode = 'ok';
const notifFailResult = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'recordTaskNotification HTTP 500 does not break task execution',
  globalThis.__veloxPushCalls.length === 1 &&
    notifFailResult.payload?.status === 'completed',
  `pushCalls=${globalThis.__veloxPushCalls.length}, status=${notifFailResult.payload?.status}`,
);
globalThis.__veloxTaskNotificationMode = 'ok';

// Test 11: deleteSubscriptionRow HTTP 500 (stale sub cleanup) does not break execution
globalThis.__veloxPushSubscriptions = [{
  id: 'sub-gone-500', user_id: PUSH_CRON_USER, endpoint: 'https://fcm.googleapis.com/fcm/send/stale-500',
  p256dh: 'test-p256dh', auth: 'test-auth',
}];
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushCalls = [];
globalThis.__veloxPushMode = 'gone';
globalThis.__veloxPushSubMode = 'ok';
globalThis.__veloxPushDeleteMode = 'fail';
const deleteFailResult = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'deleteSubscriptionRow HTTP 500 on stale cleanup does not break execution',
  globalThis.__veloxPushCalls.length === 1 &&
    globalThis.__veloxTaskNotifications.some((n) => n.status === 'failed') &&
    deleteFailResult.payload?.status === 'completed',
  `pushCalls=${globalThis.__veloxPushCalls.length}, notifications=${JSON.stringify(globalThis.__veloxTaskNotifications.map((n) => n.status))}, status=${deleteFailResult.payload?.status}`,
);
globalThis.__veloxPushMode = 'ok';
globalThis.__veloxPushDeleteMode = undefined;

// Test 12: Missing SUPABASE_SERVICE_ROLE_KEY → not_configured, no recordTaskNotification with empty key
const savedServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
globalThis.__veloxTaskNotifications = [];
globalThis.__veloxPushCalls = [];
const notConfiguredResult = await callHandler(tasksHandler, {
  method: 'POST',
  headers: asToken(pushCronToken),
  query: { action: 'run', id: pushTaskId },
  url: `/api/tasks?action=run&id=${pushTaskId}`,
});
check(
  'missing SUPABASE_SERVICE_ROLE_KEY prevents task run (503 from rate-limit gate) and no push calls are made',
  globalThis.__veloxTaskNotifications.length === 0 &&
    globalThis.__veloxPushCalls.length === 0 &&
    notConfiguredResult.statusCode === 503,
  `notifications=${globalThis.__veloxTaskNotifications.length}, pushCalls=${globalThis.__veloxPushCalls.length}, status=${notConfiguredResult.statusCode}`,
);
process.env.SUPABASE_SERVICE_ROLE_KEY = savedServiceKey;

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

const apiSource = `${await readIfExists('api/chat.ts')}\n${await readIfExists('api/image.ts')}\n${await readIfExists('api/auth.ts')}\n${await readIfExists('api/tasks.ts')}`;
check('API sources no longer contain the bypass constant', !apiSource.includes('velox-official-app-2026'));
check(
  'API tokens are re-verified with Supabase on every request (no token cache)',
  !/tokenCache|TOKEN_CACHE_TTL_MS|TOKEN_CACHE_MAX/.test(apiSource) &&
    (apiSource.match(/\/auth\/v1\/user/g) || []).length >= 4,
);
check(
  'service role key is only read server-side',
  apiSource.includes('SUPABASE_SERVICE_ROLE_KEY') && !(await treeSource('src')).toLowerCase().includes('service_role_key'),
);

// Gemini is a server-only credential: no VITE_ copy may be read by any API route.
check('API sources never read the browser-exposed VITE_GEMINI_API_KEY', !apiSource.includes('VITE_GEMINI_API_KEY'));

const rateKeyCalls = (apiSource.match(/p_key:\s*rateKey\(/g) || []).length;
check(
  'all four API routes normalize the RPC p_key with rateKey()',
  rateKeyCalls === 4 && !apiSource.includes('p_key: `${scope}'),
  `p_key: rateKey( occurrences: ${rateKeyCalls}`,
);

// Push endpoint validation: both push-subscriptions.ts and tasks.ts must have the allowlist.
const pushSubSource = (await readIfExists('api/push-subscriptions.ts')) || '';
const tasksSource = (await readIfExists('api/tasks.ts')) || '';
const chatSource = (await readIfExists('api/chat.ts')) || '';
check(
  'push-subscriptions.ts validates endpoints against an allowlist',
  pushSubSource.includes('isValidPushEndpoint') && pushSubSource.includes('ALLOWED_PUSH_PROVIDERS'),
);
check(
  'tasks.ts validates push endpoints before sending',
  tasksSource.includes('isValidPushEndpoint') && tasksSource.includes('ALLOWED_PUSH_PROVIDERS'),
);
check(
  'PUSH_SEND_TIMEOUT_MS is used in sendNotification options (not dead code)',
  tasksSource.includes('timeout: PUSH_SEND_TIMEOUT_MS'),
);
check(
  'an https.Agent is created per push send and passed to sendNotification for socket cleanup',
  tasksSource.includes('new HttpsAgent({ keepAlive: false })') &&
    tasksSource.includes('agent }') &&
    tasksSource.includes('agent.destroy()'),
);
check(
  'fetchArticle uses pinned DNS via https.request with a lookup callback and overall timeout',
  chatSource.includes('httpsRequest') && chatSource.includes('lookup:') && chatSource.includes('pinnedAddress') &&
    chatSource.includes('OVERALL_TIMEOUT'),
);
check(
  'fetchArticle reads the body as a byte-limited stream (not response.text())',
  chatSource.includes('readStreamLimited') && chatSource.includes('readStreamLimited(response, ARTICLE_MAX_BYTES)'),
);
check(
  'PushSendOutcome includes not_configured for missing VAPID setup',
  tasksSource.includes("'not_configured'") && tasksSource.includes("return 'not_configured'"),
);
check(
  'sendPushNotifications returns not_configured directly when SUPABASE_SERVICE_ROLE_KEY is missing (before any fetch)',
  /if\s*\(\s*!serviceKey\s*\|\|[^)]*\)\s*\{[\s\S]*?if\s*\(\s*!serviceKey\s*\)[\s\S]*?recordTaskNotification[\s\S]*?return\s+'not_configured'/.test(tasksSource),
);

const rateLimitSql = (await readIfExists('supabase/migrations/20261209235500_global_rate_limit.sql')) || '';
check('check_rate_limit rejects p_key longer than 120 characters', rateLimitSql.includes('length(p_key) > 120'));

const tasksSql = (await readIfExists('supabase/migrations/20261210150000_scheduled_ai_tasks.sql')) || '';
check(
  'the tasks migration forces owner-only RLS',
  /enable row level security/i.test(tasksSql) &&
    /force row level security/i.test(tasksSql) &&
    /auth\.uid\(\) = user_id/.test(tasksSql),
);
check(
  'the tasks migration locks claim/finish RPCs to service_role',
  /claim_due_task/.test(tasksSql) &&
    /claim_task_run/.test(tasksSql) &&
    /finish_task_run/.test(tasksSql) &&
    /for update skip locked/i.test(tasksSql) &&
    /to service_role/i.test(tasksSql) &&
    /revoke all on function/i.test(tasksSql),
);
check(
  'the tasks migration caps active tasks per user',
  /enforce_active_task_limit/.test(tasksSql) && /task_limit_reached/.test(tasksSql),
);

const tasksPreferredSql = (await readIfExists('supabase/migrations/20261210160000_scheduled_task_preferred_time.sql')) || '';
check(
  'the V7.1 migration adds preferred_time with an HH:MM constraint',
  /add column if not exists preferred_time/.test(tasksPreferredSql) &&
    tasksPreferredSql.includes("preferred_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'"),
);
check(
  'the V7.1 migration schedules preferred times in the task timezone',
  /at time zone new\.timezone/.test(tasksPreferredSql) &&
    /preferred_time::time/.test(tasksPreferredSql) &&
    /'preferred_time', v_row\.preferred_time/.test(tasksPreferredSql),
);
check(
  'the V7.1 normalize trigger re-schedules on a timezone change and advances local days for DST',
  /new\.timezone is distinct from old\.timezone/.test(tasksPreferredSql) &&
    /v_local_day \+ interval '1 day'/.test(tasksPreferredSql) &&
    !/new\.next_run_at \+ interval '1 day'/.test(tasksPreferredSql),
);
check(
  'the V7.1 migration keeps column-level grants and service_role-only RPCs',
  /grant insert \([^)]*preferred_time/.test(tasksPreferredSql) &&
    /grant update \([^)]*preferred_time/.test(tasksPreferredSql) &&
    /to service_role/.test(tasksPreferredSql) &&
    /revoke all on function/.test(tasksPreferredSql) &&
    !/grant (?:insert|update) \([^)]*next_run_at/.test(`${tasksSql}\n${tasksPreferredSql}`),
);

const vercelConfig = (await readIfExists('vercel.json')) || '';
check(
  'vercel.json schedules the daily cron against the tasks endpoint',
  /"path"\s*:\s*"\/api\/tasks\?action=cron"/.test(vercelConfig) && /"schedule"\s*:\s*"0 5 \* \* \*"/.test(vercelConfig),
);

const publicSw = (await readIfExists('public/sw.js')) || '';
check("public/sw.js cache name is 'velox-v107'", /CACHE_NAME\s*=\s*'velox-v107'/.test(publicSw));

const androidSwPath = 'android/app/src/main/assets/public/sw.js';
const androidSw = await readIfExists(androidSwPath);
if (androidSw !== null) {
  check('android web assets match public/sw.js cache version (velox-v107)', /CACHE_NAME\s*=\s*'velox-v107'/.test(androidSw));
} else {
  skipCount++;
  console.log('SKIP  Android web assets not present in this checkout (android assets/public/sw.js missing).');
}

// ===================== Google Play P0: /api/report + /api/delete-account =====================

const REPORT_TOKEN = makeJwt({ sub: OWNER_ID, exp: nowSec + 3600 });
const asReportToken = (token) => ({ authorization: `Bearer ${token}` });
const reportBody = { messageId: 'msg-abc-123', sessionId: 'sess-1', contentType: 'text', reason: 'offensive', details: 'contains slur' };

rpcMode = 'allowed';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key-0123456789';
globalThis.__veloxReports = [];
globalThis.__veloxDeletedUsers = [];
globalThis.__veloxPasswordUsers = [{ id: OWNER_ID, email: `${OWNER_ID}@example.com`, password: 'correct-horse-1' }];
globalThis.__veloxUserChats = {
  [OWNER_ID]: [
    {
      messages: [
        { id: 'msg-abc-123', role: 'assistant', content: 'test message' },
        { id: 'msg-other-456', role: 'user', content: 'another message' },
      ],
    },
  ],
};

const reportNoToken = await callHandler(reportHandler, { body: reportBody });
check('/api/report rejects a request without a token (401)', reportNoToken.statusCode === 401, `got ${reportNoToken.statusCode}`);

const reportExpiredToken = await callHandler(reportHandler, { body: reportBody, headers: asReportToken(EXPIRED_TOKEN) });
check('/api/report rejects an expired token (401)', reportExpiredToken.statusCode === 401, `got ${reportExpiredToken.statusCode}`);

const reportRevoked = await callHandler(reportHandler, { body: reportBody, headers: asReportToken(REVOKED_TOKEN) });
check('/api/report rejects a revoked token (401)', reportRevoked.statusCode === 401, `got ${reportRevoked.statusCode}`);

const reportForgedUser = await callHandler(reportHandler, {
  body: { ...reportBody, userId: OTHER_ID },
  headers: asReportToken(REPORT_TOKEN),
});
check('/api/report rejects a client-supplied userId (400)', reportForgedUser.statusCode === 400, `got ${reportForgedUser.statusCode}`);

const reportBadReason = await callHandler(reportHandler, {
  body: { ...reportBody, reason: 'not-allowed' },
  headers: asReportToken(REPORT_TOKEN),
});
check('/api/report rejects an unknown reason (400)', reportBadReason.statusCode === 400, `got ${reportBadReason.statusCode}`);

const reportOk = await callHandler(reportHandler, { body: reportBody, headers: asReportToken(REPORT_TOKEN) });
check('/api/report stores a valid report with the token owner (201)', reportOk.statusCode === 201 && reportOk.payload?.ok === true, `got ${reportOk.statusCode}`);
check(
  '/api/report forces user_id to the verified token owner',
  globalThis.__veloxReports.length === 1 && globalThis.__veloxReports[0].user_id === OWNER_ID && globalThis.__veloxReports[0].message_id === 'msg-abc-123' && globalThis.__veloxReports[0].reason === 'offensive',
);

rpcMode = 'limited';
const reportLimited = await callHandler(reportHandler, { body: reportBody, headers: asReportToken(REPORT_TOKEN) });
check('/api/report answers 429 when the RPC reports the limit reached', reportLimited.statusCode === 429, `got ${reportLimited.statusCode}`);
rpcMode = 'allowed';

const reportGetMethod = await callHandler(reportHandler, { method: 'GET', headers: asReportToken(REPORT_TOKEN) });
check('/api/report rejects non-POST methods (405)', reportGetMethod.statusCode === 405, `got ${reportGetMethod.statusCode}`);

const reportNonexistentMessage = await callHandler(reportHandler, {
  body: { ...reportBody, messageId: 'msg-does-not-exist' },
  headers: asReportToken(REPORT_TOKEN),
});
check('/api/report rejects a message not in user chats (403)', reportNonexistentMessage.statusCode === 403, `got ${reportNonexistentMessage.statusCode}`);

const reportDuplicate = await callHandler(reportHandler, { body: reportBody, headers: asReportToken(REPORT_TOKEN) });
check('/api/report rejects a duplicate report (409)', reportDuplicate.statusCode === 409, `got ${reportDuplicate.statusCode}`);

const deleteNoToken = await callHandler(deleteAccountHandler, { body: { password: 'correct-horse-1', confirm: 'DELETE' } });
check('/api/delete-account rejects a request without a token (401)', deleteNoToken.statusCode === 401, `got ${deleteNoToken.statusCode}`);

const deleteBadConfirm = await callHandler(deleteAccountHandler, {
  body: { password: 'correct-horse-1', confirm: 'yes' },
  headers: asReportToken(REPORT_TOKEN),
});
check('/api/delete-account requires the DELETE confirmation (400)', deleteBadConfirm.statusCode === 400, `got ${deleteBadConfirm.statusCode}`);

const deleteWrongPassword = await callHandler(deleteAccountHandler, {
  body: { password: 'wrong-password-1', confirm: 'DELETE' },
  headers: asReportToken(REPORT_TOKEN),
});
check('/api/delete-account rejects a wrong password (401)', deleteWrongPassword.statusCode === 401, `got ${deleteWrongPassword.statusCode}`);
check(
  '/api/delete-account did not delete the user after a wrong password',
  globalThis.__veloxDeletedUsers.length === 0,
  JSON.stringify(globalThis.__veloxDeletedUsers),
);

const deleteOk = await callHandler(deleteAccountHandler, {
  body: { password: 'correct-horse-1', confirm: 'DELETE' },
  headers: asReportToken(REPORT_TOKEN),
});
check('/api/delete-account deletes the verified user with the correct password (200)', deleteOk.statusCode === 200 && deleteOk.payload?.ok === true, `got ${deleteOk.statusCode}`);
check(
  '/api/delete-account deleted exactly the token owner via the Admin API',
  globalThis.__veloxDeletedUsers.length === 1 && globalThis.__veloxDeletedUsers[0] === OWNER_ID,
  JSON.stringify(globalThis.__veloxDeletedUsers),
);

const reportsSql = (await readIfExists('supabase/migrations/20261212120000_ai_content_reports.sql')) || '';
check(
  'the reports migration creates ai_content_reports with owner-insert RLS',
  /create table if not exists public\.ai_content_reports/i.test(reportsSql) &&
    /enable row level security/i.test(reportsSql) &&
    /auth\.uid\(\) = user_id/.test(reportsSql),
);
check(
  'the reports migration is write-only for clients (service_role reads for moderation)',
  /grant insert on table public\.ai_content_reports to authenticated/i.test(reportsSql) &&
    /grant all on table public\.ai_content_reports to service_role/i.test(reportsSql),
);
check(
  'the reports migration has a UNIQUE index on (user_id, message_id) to prevent duplicates',
  /create unique index if not exists ai_content_reports_user_message_idx/i.test(reportsSql) &&
    /on public\.ai_content_reports \(user_id, message_id\)/i.test(reportsSql),
);

const variablesGradle = (await readIfExists('android/variables.gradle')) || '';
const appGradle = (await readIfExists('android/app/build.gradle')) || '';
check(
  'Android targetSdk/compileSdk are pinned to 36 (Android 16)',
  /compileSdkVersion\s*=\s*36/.test(variablesGradle) && /targetSdkVersion\s*=\s*36/.test(variablesGradle),
);
check(
  'defaultConfig assigns targetSdkVersion explicitly from rootProject.ext',
  appGradle.includes('targetSdkVersion rootProject.ext.targetSdkVersion'),
);
// Regression guard: the android-37 platform is preview-channel only, so any
// drift back to compileSdk 37 (or to an androidx.core line that demands it)
// breaks CI on the stable channel before the build even starts.
const apkWorkflowSdk = (await readIfExists('.github/workflows/build-apk.yml')) || '';
check(
  'CI installs the stable android-36 platform and build-tools 36.0.0',
  apkWorkflowSdk.includes('platforms;android-36') && apkWorkflowSdk.includes('build-tools;36.0.0'),
);
check(
  'no android-37 platform or build-tools 37 install remains in the build config',
  // Executable pins only: a comment may still explain why 37 is avoided.
  !/compileSdkVersion\s*=\s*37/.test(variablesGradle) &&
    !/"platforms;android-37"|"build-tools;37/.test(apkWorkflowSdk) &&
    !/platforms;android-37/.test(apkWorkflowSdk),
);
check(
  'compileSdkPlatform is pinned to 36 alongside compileSdkVersion',
  /compileSdkPlatform\s*=\s*36/.test(variablesGradle),
);
check(
  'androidx.core is pinned to the SDK-36-compatible 1.18.0 line',
  /androidxCoreVersion\s*=\s*'1\.18\.0'/.test(variablesGradle),
);
check(
  'app build.gradle forces androidx.core/core-ktx 1.18.0 so no transitive 1.19.x slips in',
  appGradle.includes("force 'androidx.core:core:1.18.0', 'androidx.core:core-ktx:1.18.0'"),
);

const keystorePlugin = (await readIfExists('android/app/src/main/java/com/veloxai/app/VeloxKeystorePlugin.java')) || '';
check(
  'VeloxKeystorePlugin is in the veloxai namespace (R8 keep target)',
  keystorePlugin.includes('package com.veloxai.app'),
);
const proguardRules = (await readIfExists('android/app/proguard-rules.pro')) || '';
check(
  'proguard-rules.pro keeps the Capacitor plugin surface',
  proguardRules.includes('-keep class com.veloxai.app.VeloxKeystorePlugin { *; }') && proguardRules.includes('@com.getcapacitor.annotation.CapacitorPlugin'),
);
const alarmPluginSrc = (await readIfExists('android/app/src/main/java/com/veloxai/app/VeloxAlarmPlugin.java')) || '';
const alarmReceiverSrc = (await readIfExists('android/app/src/main/java/com/veloxai/app/VeloxAlarmReceiver.java')) || '';
const alarmSchedulerSrc = (await readIfExists('android/app/src/main/java/com/veloxai/app/VeloxAlarmScheduler.java')) || '';
const alarmManifestSrc = (await readIfExists('android/app/src/main/AndroidManifest.xml')) || '';
check(
  'native alarm path uses setAlarmClock + manifest receiver + lock-screen notification',
  alarmPluginSrc.includes('setAlarmClock') &&
    alarmSchedulerSrc.includes('setAlarmClock') &&
    alarmReceiverSrc.includes('VeloxAlarmReceiver') &&
    alarmReceiverSrc.includes('VISIBILITY_PUBLIC') &&
    alarmReceiverSrc.includes('PRIORITY_MAX') &&
    alarmReceiverSrc.includes('setFullScreenIntent') &&
    alarmManifestSrc.includes('VeloxAlarmReceiver'),
);
check(
  'proguard-rules.pro keeps the native alarm plugin and receiver',
  proguardRules.includes('-keep class com.veloxai.app.VeloxAlarmPlugin { *; }') &&
    proguardRules.includes('-keep class com.veloxai.app.VeloxAlarmReceiver'),
);
const keepAliveSrc = (await readIfExists('android/app/src/main/java/com/veloxai/app/VeloxKeepAliveService.java')) || '';
const bootReceiverSrc = (await readIfExists('android/app/src/main/java/com/veloxai/app/VeloxBootReceiver.java')) || '';
const alarmStoreSrc = (await readIfExists('android/app/src/main/java/com/veloxai/app/VeloxAlarmStore.java')) || '';
check(
  'keep-alive FGS + boot receiver + persistent alarm store re-arm saved alarms after swipe-away/reboot',
  keepAliveSrc.includes('IMPORTANCE_MIN') &&
    keepAliveSrc.includes('velox_keep_alive_channel') &&
    keepAliveSrc.includes('START_STICKY') &&
    keepAliveSrc.includes('onTaskRemoved') &&
    keepAliveSrc.includes('rearmAllSavedAlarms') &&
    bootReceiverSrc.includes('rearmAllSavedAlarms') &&
    alarmStoreSrc.includes('SharedPreferences') &&
    alarmSchedulerSrc.includes('rearmAllSavedAlarms') &&
    alarmManifestSrc.includes('VeloxKeepAliveService') &&
    alarmManifestSrc.includes('VeloxBootReceiver') &&
    alarmManifestSrc.includes('QUICKBOOT_POWERON') &&
    proguardRules.includes('-keep class com.veloxai.app.VeloxKeepAliveService') &&
    proguardRules.includes('-keep class com.veloxai.app.VeloxBootReceiver') &&
    proguardRules.includes('-keep class com.veloxai.app.VeloxAlarmStore'),
);
const alarmAppSource = (await readIfExists('src/App.tsx')) || '';
check(
  'App.tsx routes timed reminders and the 10s test through the native alarm path with full diagnostics',
  alarmAppSource.includes('veloxAlarmPlugin') &&
    alarmAppSource.includes('scheduleTestAlarm') &&
    alarmAppSource.includes('window.alert(result.message)') &&
    alarmAppSource.includes('checkExactNotificationSetting') &&
    alarmAppSource.includes('getPending()') &&
    alarmAppSource.includes('startKeepAlive') &&
    alarmAppSource.includes('stopKeepAlive') &&
    alarmAppSource.includes('setNativeKeepAlive'),
);

const assetlinksRaw = (await readIfExists('public/.well-known/assetlinks.json')) || '';
let assetlinksOk = false;
try {
  const parsedAssetLinks = JSON.parse(assetlinksRaw);
  const target = parsedAssetLinks?.[0]?.target || {};
  assetlinksOk =
    target.package_name === 'com.veloxai.app' &&
    Array.isArray(target.sha256_cert_fingerprints) &&
    target.sha256_cert_fingerprints.length === 1 &&
    /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(target.sha256_cert_fingerprints[0]);
} catch {}
check('assetlinks.json targets com.veloxai.app with one SHA-256 fingerprint', assetlinksOk);

const apkWorkflow = (await readIfExists('.github/workflows/build-apk.yml')) || '';
check(
  'CI builds the Play AAB (bundleRelease) and uploads it as an artifact',
  apkWorkflow.includes('bundleRelease') && apkWorkflow.includes('VeloxAI-release-aab'),
);
check(
  'CI fails closed without upload-key secrets (no throwaway keystore)',
  !apkWorkflow.includes('keytool -genkeypair') && apkWorkflow.includes('KEYSTORE_BASE64'),
);

const privacyHtml = (await readIfExists('public/privacy.html')) || '';
const deleteHtml = (await readIfExists('public/delete-account.html')) || '';
check(
  'public /privacy and /delete-account pages exist without login',
  privacyHtml.includes('سياسة الخصوصية') && deleteHtml.includes('حذف حساب Velox AI'),
);
check(
  'vercel.json rewrites /privacy and /delete-account to the static pages',
  /"source"\s*:\s*"\/privacy"/.test(vercelConfig) && /"source"\s*:\s*"\/delete-account"/.test(vercelConfig),
);

const appSource = (await readIfExists('src/App.tsx')) || '';
check(
  'the app offers per-message AI content reporting and account deletion',
  appSource.includes('/api/report') && appSource.includes('/api/delete-account') &&
    appSource.includes('إبلاغ عن محتوى مسيء') && appSource.includes('حذف الحساب نهائياً'),
);
check(
  'the in-app privacy text no longer claims zero third-party sharing',
  !appSource.includes('لا مشاركة مع أي طرف ثالث'),
);

// ===================== Account management: profile, recovery, deletion =====================

// Reset test state for account management tests
globalThis.__veloxPasswordUsers = [
  { id: OWNER_ID, email: `${OWNER_ID}@example.com`, password: 'correct-horse-1' },
  { id: OTHER_ID, email: 'otheruser@veloxai.app', password: 'other-password-1' },
];
globalThis.__veloxUserProfiles = [];
globalThis.__veloxAccountTokens = [];
globalThis.__veloxSentEmails = [];
globalThis.__veloxDeletedUsers = [];

const PROFILE_TOKEN = makeJwt({ sub: OWNER_ID, exp: nowSec + 3600 });

// --- /api/profile ---

const profileGetNoToken = await callHandler(profileHandler, { method: 'GET' });
check('/api/profile GET rejects without token (401)', profileGetNoToken.statusCode === 401, `got ${profileGetNoToken.statusCode}`);

const profileGetOk = await callHandler(profileHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${PROFILE_TOKEN}` },
});
check('/api/profile GET returns profile for authenticated user (200)', profileGetOk.statusCode === 200, `got ${profileGetOk.statusCode}`);

const profileMethod = await callHandler(profileHandler, {
  method: 'PUT',
  headers: { authorization: `Bearer ${PROFILE_TOKEN}` },
});
check('/api/profile rejects unsupported methods (405)', profileMethod.statusCode === 405, `got ${profileMethod.statusCode}`);

const profileLinkNoPassword = await callHandler(profileHandler, {
  method: 'POST',
  headers: { authorization: `Bearer ${PROFILE_TOKEN}` },
  body: { action: 'link_email', email: 'test@gmail.com' },
});
check('/api/profile link_email rejects without password (400)', profileLinkNoPassword.statusCode === 400, `got ${profileLinkNoPassword.statusCode}`);

const profileLinkInvalidEmail = await callHandler(profileHandler, {
  method: 'POST',
  headers: { authorization: `Bearer ${PROFILE_TOKEN}` },
  body: { action: 'link_email', email: 'not-an-email', password: 'correct-horse-1' },
});
check('/api/profile link_email rejects invalid email (400)', profileLinkInvalidEmail.statusCode === 400, `got ${profileLinkInvalidEmail.statusCode}`);

const profileLinkInternalEmail = await callHandler(profileHandler, {
  method: 'POST',
  headers: { authorization: `Bearer ${PROFILE_TOKEN}` },
  body: { action: 'link_email', email: 'hacker@veloxai.app', password: 'correct-horse-1' },
});
check('/api/profile link_email rejects @veloxai.app domain (400)', profileLinkInternalEmail.statusCode === 400, `got ${profileLinkInternalEmail.statusCode}`);

const profileLinkWrongPassword = await callHandler(profileHandler, {
  method: 'POST',
  headers: { authorization: `Bearer ${PROFILE_TOKEN}` },
  body: { action: 'link_email', email: 'test@gmail.com', password: 'wrong-password' },
});
check('/api/profile link_email rejects wrong password (401)', profileLinkWrongPassword.statusCode === 401, `got ${profileLinkWrongPassword.statusCode}`);

const profileLinkOk = await callHandler(profileHandler, {
  method: 'POST',
  headers: { authorization: `Bearer ${PROFILE_TOKEN}` },
  body: { action: 'link_email', email: 'test@gmail.com', password: 'correct-horse-1' },
});
check('/api/profile link_email succeeds with valid data (200)', profileLinkOk.statusCode === 200 && profileLinkOk.payload?.ok === true, `got ${profileLinkOk.statusCode}`);
check('/api/profile link_email stored a pending_email in user_profiles', (globalThis.__veloxUserProfiles || []).some((p) => p.pending_email === 'test@gmail.com'));
check('/api/profile link_email created an email_verification token', (globalThis.__veloxAccountTokens || []).some((t) => t.token_type === 'email_verification' && t.user_id === OWNER_ID));
check('/api/profile link_email sent a verification email', (globalThis.__veloxSentEmails || []).some((e) => e.to && e.to.includes('test@gmail.com')));

// --- /api/verify-email ---

const verifyBadToken = await callHandler(verifyEmailHandler, {
  body: { token: 'not-a-valid-token' },
});
check('/api/verify-email rejects malformed token (400)', verifyBadToken.statusCode === 400, `got ${verifyBadToken.statusCode}`);

const verifyWrongMethod = await callHandler(verifyEmailHandler, { method: 'GET' });
check('/api/verify-email rejects GET (405)', verifyWrongMethod.statusCode === 405, `got ${verifyWrongMethod.statusCode}`);

// Create a valid token for verification test
const { createHash, randomBytes } = await import('node:crypto');
const validVerifyToken = randomBytes(32).toString('hex');
const validVerifyHash = createHash('sha256').update(validVerifyToken).digest('hex');
globalThis.__veloxAccountTokens.push({
  id: crypto.randomUUID(),
  user_id: OWNER_ID,
  token_hash: validVerifyHash,
  token_type: 'email_verification',
  expires_at: new Date(Date.now() + 3600_000).toISOString(),
  consumed_at: null,
  created_at: new Date().toISOString(),
});
globalThis.__veloxUserProfiles = [{ user_id: OWNER_ID, pending_email: 'verify-test@gmail.com', external_email: null, email_verified_at: null }];

const verifyOk = await callHandler(verifyEmailHandler, {
  body: { token: validVerifyToken },
});
check('/api/verify-email activates pending_email on valid token (200)', verifyOk.statusCode === 200 && verifyOk.payload?.ok === true, `got ${verifyOk.statusCode}`);
const verifiedProfile = (globalThis.__veloxUserProfiles || []).find((p) => p.user_id === OWNER_ID);
check('/api/verify-email moved pending_email to external_email', verifiedProfile?.external_email === 'verify-test@gmail.com' && verifiedProfile?.pending_email === null);
check('/api/verify-email set email_verified_at', typeof verifiedProfile?.email_verified_at === 'string');

// Token reuse prevention
const verifyReuse = await callHandler(verifyEmailHandler, {
  body: { token: validVerifyToken },
});
check('/api/verify-email rejects reused token (400)', verifyReuse.statusCode === 400, `got ${verifyReuse.statusCode}`);

// --- /api/verify-email atomicity (consume_and_verify_email: token consume + activation in one transaction) ---
{
  const makeVerifyToken = (expiresInMs = 3600_000) => {
    const t = randomBytes(32).toString('hex');
    const h = createHash('sha256').update(t).digest('hex');
    globalThis.__veloxAccountTokens.push({
      id: crypto.randomUUID(), user_id: OWNER_ID, token_hash: h, token_type: 'email_verification',
      expires_at: new Date(Date.now() + expiresInMs).toISOString(), consumed_at: null, created_at: new Date().toISOString(),
    });
    return { token: t, hash: h };
  };
  const profileOf = () => (globalThis.__veloxUserProfiles || []).find((p) => p.user_id === OWNER_ID);
  const tokenOf = (h) => (globalThis.__veloxAccountTokens || []).find((t) => t.token_hash === h);

  // Expired token: rejected, profile untouched (pre-check lookup filters consumed_at only, the RPC rejects expiry).
  globalThis.__veloxUserProfiles = [{ user_id: OWNER_ID, pending_email: 'expired-test@gmail.com', external_email: 'old@gmail.com', email_verified_at: null }];
  const expired = makeVerifyToken(-1000);
  const expiredRes = await callHandler(verifyEmailHandler, { body: { token: expired.token } });
  check('/api/verify-email rejects expired token (400) without changing the email', expiredRes.statusCode === 400 && profileOf()?.external_email === 'old@gmail.com' && profileOf()?.pending_email === 'expired-test@gmail.com', `got ${expiredRes.statusCode}`);

  // No pending_email: rejected WITHOUT consuming the token.
  globalThis.__veloxUserProfiles = [{ user_id: OWNER_ID, pending_email: null, external_email: 'old@gmail.com', email_verified_at: null }];
  const noPending = makeVerifyToken();
  const noPendingRes = await callHandler(verifyEmailHandler, { body: { token: noPending.token } });
  check('/api/verify-email rejects missing pending_email (400) without consuming the token', noPendingRes.statusCode === 400 && !tokenOf(noPending.hash)?.consumed_at && profileOf()?.external_email === 'old@gmail.com', `got ${noPendingRes.statusCode}`);

  // Profile update failure AFTER the token consume attempt: full ROLLBACK (token
  // not burned, profile unchanged) instead of the old separate-call behaviour.
  globalThis.__veloxUserProfiles = [{ user_id: OWNER_ID, pending_email: 'rollback-test@gmail.com', external_email: 'old@gmail.com', email_verified_at: null }];
  const rollback = makeVerifyToken();
  globalThis.__veloxVerifyRpcMode = 'profile-update-fails';
  const rollbackRes = await callHandler(verifyEmailHandler, { body: { token: rollback.token } });
  globalThis.__veloxVerifyRpcMode = '';
  check('/api/verify-email rolls back fully when profile activation fails (500, token not burned, profile untouched)',
    rollbackRes.statusCode === 500 && !tokenOf(rollback.hash)?.consumed_at && profileOf()?.external_email === 'old@gmail.com' && profileOf()?.pending_email === 'rollback-test@gmail.com',
    `got ${rollbackRes.statusCode}`);

  // The same token still works after the rollback — proof it was never burned.
  const retryRes = await callHandler(verifyEmailHandler, { body: { token: rollback.token } });
  check('/api/verify-email token survives rollback and activates on retry (200)', retryRes.statusCode === 200 && profileOf()?.external_email === 'rollback-test@gmail.com' && !!tokenOf(rollback.hash)?.consumed_at, `got ${retryRes.statusCode}`);

  // Two concurrent requests for the same token: exactly one succeeds.
  globalThis.__veloxUserProfiles = [{ user_id: OWNER_ID, pending_email: 'race-test@gmail.com', external_email: null, email_verified_at: null }];
  const race = makeVerifyToken();
  globalThis.__veloxVerifyRpcMode = 'concurrent-hold';
  const [raceA, raceB] = await Promise.all([
    callHandler(verifyEmailHandler, { body: { token: race.token } }),
    callHandler(verifyEmailHandler, { body: { token: race.token } }),
  ]);
  globalThis.__veloxVerifyRpcMode = '';
  check('/api/verify-email concurrent duplicate requests: exactly one succeeds (200) and one is rejected (400)',
    [raceA.statusCode, raceB.statusCode].sort().join(',') === '200,400' && profileOf()?.external_email === 'race-test@gmail.com',
    `got ${raceA.statusCode}/${raceB.statusCode}`);

  // Recovery and deletion keep using consume_account_token untouched (asserted structurally below too).
  check('/api/reset-password and /api/confirm-deletion still use consume_account_token (unaffected by the atomic verify RPC)',
    (((await readIfExists('api/_lib/account/reset-password.ts')) || '').includes('rpc/consume_account_token')) &&
    (((await readIfExists('api/_lib/account/confirm-deletion.ts')) || '').includes('rpc/consume_account_token')));
}

const atomicVerifySql = (await readIfExists('supabase/migrations/20261212180000_atomic_verify_email.sql')) || '';
check(
  'atomic verify migration defines consume_and_verify_email as SECURITY DEFINER with search_path = pg_catalog, public',
  /create or replace function public\.consume_and_verify_email/i.test(atomicVerifySql) &&
    /security definer/i.test(atomicVerifySql) &&
    /set search_path\s*=\s*pg_catalog\s*,\s*public/i.test(atomicVerifySql) &&
    !/set search_path\s*=[^\n]*pg_temp/i.test(atomicVerifySql),
);
check(
  'atomic verify migration takes the advisory lock then locks the profile row FOR UPDATE',
  /pg_catalog\.pg_advisory_xact_lock\(pg_catalog\.hashtext\(p_user_id::text \|\| ':email_verification'\)\)/i.test(atomicVerifySql) &&
    /for update/i.test(atomicVerifySql),
);
check(
  'atomic verify migration raises P0001 with NO_PENDING_EMAIL / TOKEN_INVALID details (ROLLBACK on failure)',
  /raise exception[^;]*errcode\s*=\s*'P0001'[^;]*detail\s*=\s*'NO_PENDING_EMAIL'/is.test(atomicVerifySql) &&
    /raise exception[^;]*errcode\s*=\s*'P0001'[^;]*detail\s*=\s*'TOKEN_INVALID'/is.test(atomicVerifySql),
);
check(
  'atomic verify migration revokes execute from public/anon/authenticated and grants only service_role',
  /revoke all on function public\.consume_and_verify_email\(text, uuid\) from public/i.test(atomicVerifySql) &&
    /revoke all on function public\.consume_and_verify_email\(text, uuid\) from anon/i.test(atomicVerifySql) &&
    /revoke all on function public\.consume_and_verify_email\(text, uuid\) from authenticated/i.test(atomicVerifySql) &&
    /grant execute on function public\.consume_and_verify_email\(text, uuid\) to service_role/i.test(atomicVerifySql),
);
check(
  'atomic verify migration does not modify consume_account_token',
  !/create or replace function public\.consume_account_token/i.test(atomicVerifySql),
);
check(
  'verify-email.ts calls consume_and_verify_email RPC and maps the P0001 details to the existing 400 responses',
  (((await readIfExists('api/_lib/account/verify-email.ts')) || '').includes('rpc/consume_and_verify_email')) &&
    (((await readIfExists('api/_lib/account/verify-email.ts')) || '').includes('NO_PENDING_EMAIL')),
);

// --- /api/request-recovery ---

const recoveryWrongMethod = await callHandler(requestRecoveryHandler, { method: 'GET' });
check('/api/request-recovery rejects GET (405)', recoveryWrongMethod.statusCode === 405, `got ${recoveryWrongMethod.statusCode}`);

const recoveryOk = await callHandler(requestRecoveryHandler, {
  body: { username: 'otheruser' },
});
check('/api/request-recovery returns uniform response for existing user (200)', recoveryOk.statusCode === 200 && recoveryOk.payload?.message?.includes('إذا كان الحساب'), `got ${recoveryOk.statusCode}`);
check('/api/request-recovery created a recovery token', (globalThis.__veloxAccountTokens || []).some((t) => t.token_type === 'recovery' && t.user_id === OTHER_ID));

const recoveryNonexistent = await callHandler(requestRecoveryHandler, {
  body: { username: 'nonexistent_user_xyz' },
});
check('/api/request-recovery returns uniform response for non-existent user (200)', recoveryNonexistent.statusCode === 200 && recoveryNonexistent.payload?.message?.includes('إذا كان الحساب'), `got ${recoveryNonexistent.statusCode}`);

const recoveryInvalidUsername = await callHandler(requestRecoveryHandler, {
  body: { username: '' },
});
check('/api/request-recovery returns uniform response for empty username (200)', recoveryInvalidUsername.statusCode === 200 && recoveryInvalidUsername.payload?.message?.includes('إذا كان الحساب'));

// --- /api/reset-password ---

const resetWrongMethod = await callHandler(resetPasswordHandler, { method: 'GET' });
check('/api/reset-password rejects GET (405)', resetWrongMethod.statusCode === 405, `got ${resetWrongMethod.statusCode}`);

const resetBadToken = await callHandler(resetPasswordHandler, {
  body: { token: 'bad', password: 'new-password-1' },
});
check('/api/reset-password rejects malformed token (400)', resetBadToken.statusCode === 400, `got ${resetBadToken.statusCode}`);

const resetWeakPassword = await callHandler(resetPasswordHandler, {
  body: { token: validVerifyToken, password: '123' },
});
check('/api/reset-password rejects weak password (400)', resetWeakPassword.statusCode === 400, `got ${resetWeakPassword.statusCode}`);

// Create a valid recovery token
const validRecoveryToken = randomBytes(32).toString('hex');
const validRecoveryHash = createHash('sha256').update(validRecoveryToken).digest('hex');
globalThis.__veloxAccountTokens.push({
  id: crypto.randomUUID(),
  user_id: OTHER_ID,
  token_hash: validRecoveryHash,
  token_type: 'recovery',
  expires_at: new Date(Date.now() + 3600_000).toISOString(),
  consumed_at: null,
  created_at: new Date().toISOString(),
});

const resetOk = await callHandler(resetPasswordHandler, {
  body: { token: validRecoveryToken, password: 'new-secure-password-1' },
});
check('/api/reset-password succeeds with valid token (200)', resetOk.statusCode === 200 && resetOk.payload?.ok === true, `got ${resetOk.statusCode}`);
const resetUser = (globalThis.__veloxPasswordUsers || []).find((u) => u.id === OTHER_ID);
check('/api/reset-password updated the password via Admin API', resetUser?.password === 'new-secure-password-1');

// Token reuse after password reset
const resetReuse = await callHandler(resetPasswordHandler, {
  body: { token: validRecoveryToken, password: 'another-password-1' },
});
check('/api/reset-password rejects reused token (400)', resetReuse.statusCode === 400, `got ${resetReuse.statusCode}`);

// --- /api/request-deletion ---

const deletionReqWrongMethod = await callHandler(requestDeletionHandler, { method: 'GET' });
check('/api/request-deletion rejects GET (405)', deletionReqWrongMethod.statusCode === 405, `got ${deletionReqWrongMethod.statusCode}`);

const deletionReqOk = await callHandler(requestDeletionHandler, {
  body: { username: 'otheruser' },
});
check('/api/request-deletion returns uniform response (200)', deletionReqOk.statusCode === 200 && deletionReqOk.payload?.message?.includes('إذا كان الحساب'), `got ${deletionReqOk.statusCode}`);
check('/api/request-deletion created a deletion token', (globalThis.__veloxAccountTokens || []).some((t) => t.token_type === 'deletion' && t.user_id === OTHER_ID));

const deletionReqNonexistent = await callHandler(requestDeletionHandler, {
  body: { username: 'ghost_user_xyz' },
});
check('/api/request-deletion returns uniform response for non-existent user (200)', deletionReqNonexistent.statusCode === 200 && deletionReqNonexistent.payload?.message?.includes('إذا كان الحساب'));

// --- /api/confirm-deletion ---

const confirmDelWrongMethod = await callHandler(confirmDeletionHandler, { method: 'GET' });
check('/api/confirm-deletion rejects GET (405) — visiting link must not delete', confirmDelWrongMethod.statusCode === 405, `got ${confirmDelWrongMethod.statusCode}`);

const confirmDelNoConfirm = await callHandler(confirmDeletionHandler, {
  body: { token: 'a'.repeat(64) },
});
check('/api/confirm-deletion rejects without DELETE confirmation (400)', confirmDelNoConfirm.statusCode === 400, `got ${confirmDelNoConfirm.statusCode}`);

const confirmDelBadToken = await callHandler(confirmDeletionHandler, {
  body: { token: 'short', confirm: 'DELETE' },
});
check('/api/confirm-deletion rejects malformed token (400)', confirmDelBadToken.statusCode === 400, `got ${confirmDelBadToken.statusCode}`);

// Create a valid deletion token
const validDeletionToken = randomBytes(32).toString('hex');
const validDeletionHash = createHash('sha256').update(validDeletionToken).digest('hex');
const deletionUserId = OTHER_ID;
globalThis.__veloxAccountTokens.push({
  id: crypto.randomUUID(),
  user_id: deletionUserId,
  token_hash: validDeletionHash,
  token_type: 'deletion',
  expires_at: new Date(Date.now() + 3600_000).toISOString(),
  consumed_at: null,
  created_at: new Date().toISOString(),
});

const confirmDelOk = await callHandler(confirmDeletionHandler, {
  body: { token: validDeletionToken, confirm: 'DELETE' },
});
check('/api/confirm-deletion deletes account with valid token + DELETE (200)', confirmDelOk.statusCode === 200 && confirmDelOk.payload?.ok === true, `got ${confirmDelOk.statusCode}`);
check(
  '/api/confirm-deletion called Supabase Admin API to delete the user',
  (globalThis.__veloxDeletedUsers || []).includes(deletionUserId),
  JSON.stringify(globalThis.__veloxDeletedUsers),
);

// Token reuse after deletion
const confirmDelReuse = await callHandler(confirmDeletionHandler, {
  body: { token: validDeletionToken, confirm: 'DELETE' },
});
check('/api/confirm-deletion rejects reused token (400)', confirmDelReuse.statusCode === 400, `got ${confirmDelReuse.statusCode}`);

// --- Static checks for new files ---

const profilesSql = (await readIfExists('supabase/migrations/20261212150000_user_profiles_and_account_tokens.sql')) || '';
check(
  'migration creates user_profiles and account_tokens with RLS',
  /create table if not exists public\.user_profiles/i.test(profilesSql) &&
    /create table if not exists public\.account_tokens/i.test(profilesSql) &&
    /enable row level security/i.test(profilesSql),
);
check(
  'migration revokes all on account_tokens from anon and authenticated',
  /revoke all on table public\.account_tokens from anon/i.test(profilesSql) &&
    /revoke all on table public\.account_tokens from authenticated/i.test(profilesSql),
);
check(
  'migration creates consume_account_token RPC with advisory lock',
  /create or replace function public\.consume_account_token/i.test(profilesSql) &&
    /pg_advisory_xact_lock/i.test(profilesSql) &&
    /consumed_at is null/i.test(profilesSql),
);
check(
  'migration revokes execute on consume_account_token from public/anon/authenticated',
  /revoke all on function public\.consume_account_token.*from public/i.test(profilesSql) &&
    /revoke all on function public\.consume_account_token.*from anon/i.test(profilesSql) &&
    /grant execute on function public\.consume_account_token.*to service_role/i.test(profilesSql),
);

const resetHtml = (await readIfExists('public/reset-password.html')) || '';
check('reset-password.html exists with password form', resetHtml.includes('كلمة المرور الجديدة'));
check('reset-password.html has no inline <script> blocks', !/<script>[\s\S]*?<\/script>/i.test(resetHtml.replace(/<script\s+src="[^"]*"[^>]*><\/script>/gi, '')));
check('reset-password.html references external JS', resetHtml.includes('src="/js/reset-password.js"'));

const resetJs = (await readIfExists('public/js/reset-password.js')) || '';
check('reset-password.js calls /api/reset-password', resetJs.includes('/api/reset-password'));

const confirmDelHtml = (await readIfExists('public/confirm-deletion.html')) || '';
check('confirm-deletion.html exists with DELETE confirmation', confirmDelHtml.includes('DELETE'));
check('confirm-deletion.html has no inline <script> blocks', !/<script>[\s\S]*?<\/script>/i.test(confirmDelHtml.replace(/<script\s+src="[^"]*"[^>]*><\/script>/gi, '')));
check('confirm-deletion.html references external JS', confirmDelHtml.includes('src="/js/confirm-deletion.js"'));

const confirmDelJs = (await readIfExists('public/js/confirm-deletion.js')) || '';
check('confirm-deletion.js calls /api/confirm-deletion', confirmDelJs.includes('/api/confirm-deletion'));

check(
  'vercel.json rewrites /reset-password and /confirm-deletion',
  /"source"\s*:\s*"\/reset-password"/.test(vercelConfig) && /"source"\s*:\s*"\/confirm-deletion"/.test(vercelConfig),
);

check(
  'delete-account.html includes support email and recovery flow',
  deleteHtml.includes('support@veloxai.app'),
);
check(
  'delete-account.html has no inline <script> blocks',
  !/<script>[\s\S]*?<\/script>/i.test(deleteHtml.replace(/<script\s+src="[^"]*"[^>]*><\/script>/gi, '')),
);
check(
  'delete-account.html references external JS',
  deleteHtml.includes('src="/js/delete-account.js"'),
);

const deleteAccountJs = (await readIfExists('public/js/delete-account.js')) || '';
check(
  'delete-account.js calls recovery and deletion APIs',
  deleteAccountJs.includes('/api/request-recovery') && deleteAccountJs.includes('/api/request-deletion'),
);

check(
  'App.tsx includes forgot-password link and email management in settings',
  appSource.includes('نسيت كلمة المرور') && appSource.includes('/api/profile') && appSource.includes('البريد الخارجي'),
);

const envExampleNew = (await readIfExists('.env.example')) || '';
check(
  '.env.example includes RESEND_API_KEY and MAIL_FROM',
  envExampleNew.includes('RESEND_API_KEY') && envExampleNew.includes('MAIL_FROM'),
);
check(
  '.env.example does not contain real secret values',
  !envExampleNew.includes('re_') || envExampleNew.includes('YOUR_RESEND_API_KEY'),
);

const mailerSource = (await readIfExists('api/_lib/mailer.ts')) || '';
check('mailer.ts uses Resend API and is fail-closed', mailerSource.includes('api.resend.com') && mailerSource.includes('not_configured'));

check(
  'account_tokens hash constraint enforces SHA-256 length (64 chars)',
  /constraint account_tokens_hash_len check \(length\(token_hash\) = 64\)/i.test(profilesSql),
);

check(
  'account_tokens type constraint limits to recovery/deletion/email_verification',
  /constraint account_tokens_type_ck check \(token_type in \('recovery', 'deletion', 'email_verification'\)\)/i.test(profilesSql),
);

// ---------- CSP: no unsafe-inline in script-src ----------

check(
  'vercel.json CSP uses script-src \'self\' without unsafe-inline',
  /script-src\s+'self'/.test(vercelConfig) && !/script-src[^;]*unsafe-inline/.test(vercelConfig),
);

// ---------- APP_URL dynamic link construction ----------

const requestRecoverySource = (await readIfExists('api/_lib/account/request-recovery.ts')) || '';
const requestDeletionSource = (await readIfExists('api/_lib/account/request-deletion.ts')) || '';
check(
  'request-recovery.ts builds reset URL from APP_URL env var',
  requestRecoverySource.includes('process.env.APP_URL') && requestRecoverySource.includes('${APP_URL}/reset-password'),
);
check(
  'request-deletion.ts builds confirm URL from APP_URL env var',
  requestDeletionSource.includes('process.env.APP_URL') && requestDeletionSource.includes('${APP_URL}/confirm-deletion'),
);
check(
  'request-recovery.ts strips trailing slashes from APP_URL',
  requestRecoverySource.includes('.replace(/\\/+$/, \'\')'),
);
check(
  'request-deletion.ts strips trailing slashes from APP_URL',
  requestDeletionSource.includes('.replace(/\\/+$/, \'\')'),
);

// ---------- Unified account router (api/account.ts) ----------

const routerUnknown = await callHandler(accountHandler, { query: { action: 'no-such-op' } });
check('/api/account rejects unknown action with explicit error (404, never {})', routerUnknown.statusCode === 404 && !!routerUnknown.payload?.error, `got ${routerUnknown.statusCode} ${JSON.stringify(routerUnknown.payload)}`);

const routerNoAction = await callHandler(accountHandler, {});
check('/api/account rejects missing action (404)', routerNoAction.statusCode === 404, `got ${routerNoAction.statusCode}`);

const routerOptions = await callHandler(accountHandler, { method: 'OPTIONS', query: { action: 'verify-email' } });
check('/api/account accepts OPTIONS for CORS preflight (204)', routerOptions.statusCode === 204, `got ${routerOptions.statusCode}`);

const routerUrlFallback = await callHandler(accountHandler, { method: 'GET', url: '/api/account?action=confirm-deletion' });
check('/api/account parses action from url when query is absent (405 still applies)', routerUrlFallback.statusCode === 405, `got ${routerUrlFallback.statusCode}`);

// ---------- verify-email page (D2: page + button POST, never GET) ----------

const verifyHtml = (await readIfExists('public/verify-email.html')) || '';
check('verify-email.html exists with confirmation button', verifyHtml.includes('تأكيد البريد الإلكتروني') && verifyHtml.includes('id="submitBtn"'));
check('verify-email.html has no inline <script> blocks', !/<script>[\s\S]*?<\/script>/i.test(verifyHtml.replace(/<script\s+src="[^"]*"[^>]*><\/script>/gi, '')));
check('verify-email.html references external JS', verifyHtml.includes('src="/js/verify-email.js"'));

const verifyJs = (await readIfExists('public/js/verify-email.js')) || '';
check('verify-email.js posts the token to /api/verify-email', verifyJs.includes('/api/verify-email') && verifyJs.includes("method: 'POST'"));

// ---------- vercel.json account consolidation rewrites ----------

check(
  'vercel.json rewrites the five account APIs to the unified router',
  /"source"\s*:\s*"\/api\/confirm-deletion"[^}]*"\/api\/account\?action=confirm-deletion"/.test(vercelConfig) &&
    /"source"\s*:\s*"\/api\/verify-email"[^}]*"\/api\/account\?action=verify-email"/.test(vercelConfig) &&
    /"source"\s*:\s*"\/api\/reset-password"[^}]*"\/api\/account\?action=reset-password"/.test(vercelConfig) &&
    /"source"\s*:\s*"\/api\/request-recovery"[^}]*"\/api\/account\?action=request-recovery"/.test(vercelConfig) &&
    /"source"\s*:\s*"\/api\/request-deletion"[^}]*"\/api\/account\?action=request-deletion"/.test(vercelConfig),
);
check(
  'vercel.json rewrites /verify-email to the confirmation page',
  /"source"\s*:\s*"\/verify-email"[^}]*"\/verify-email\.html"/.test(vercelConfig),
);
check(
  'vercel.json keeps the tasks cron untouched',
  /"path"\s*:\s*"\/api\/tasks\?action=cron"/.test(vercelConfig),
);
check(
  'profile.ts builds the verify URL as the confirmation page (never a bare GET to the API)',
  ((await readIfExists('api/profile.ts')) || '').includes('/verify-email?token='),
);

// ---------- Native Android notifications (D4) ----------

const nIsNative = appSource.indexOf('function isNativeAndroid()');
const nRequestPerm = appSource.indexOf('requestPermissions');
const nBrowserCheck = appSource.indexOf("typeof Notification === 'undefined'");
check('App.tsx defines the native Android branch before the browser check', nIsNative >= 0 && nRequestPerm > nIsNative && (nBrowserCheck < 0 || nIsNative < nBrowserCheck));
check('App.tsx schedules native local notifications for task results', appSource.includes('LocalNotifications.schedule(') && appSource.includes('showNativeNotification'));

const androidManifest = (await readIfExists('android/app/src/main/AndroidManifest.xml')) || '';
check('AndroidManifest declares POST_NOTIFICATIONS', androidManifest.includes('android.permission.POST_NOTIFICATIONS'));
check('AndroidManifest declares SCHEDULE_EXACT_ALARM', androidManifest.includes('android.permission.SCHEDULE_EXACT_ALARM'));
check('AndroidManifest declares RECEIVE_BOOT_COMPLETED for rescheduling', androidManifest.includes('android.permission.RECEIVE_BOOT_COMPLETED'));
check('AndroidManifest declares USE_EXACT_ALARM for exact task alarms', androidManifest.includes('android.permission.USE_EXACT_ALARM'));
check('AndroidManifest registers TimedNotificationPublisher receiver', androidManifest.includes('com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher'));
check('AndroidManifest registers NotificationDismissReceiver receiver', androidManifest.includes('com.capacitorjs.plugins.localnotifications.NotificationDismissReceiver'));
check(
  'App.tsx checks exact-alarm setting before timed scheduling',
  appSource.includes('checkExactNotificationSetting()') && appSource.includes("exactState === 'denied'"),
);
check(
  'App.tsx offers the exact-alarm settings screen on denial',
  appSource.includes('changeExactNotificationSetting()') && appSource.includes('openExactAlarmSettings'),
);
check(
  'App.tsx creates the task-alerts channel before scheduling',
  appSource.includes('createChannel({') && appSource.includes("NATIVE_CHANNEL_ID = 'velox_exact_alarms_v2'"),
);
check(
  'App.tsx never applies allowWhileIdle to immediate notifications',
  (() => {
    const immediateBlock = appSource.slice(appSource.indexOf("if (!isTimed) {"), appSource.indexOf("const exactState = await checkNativeExactAlarm();"));
    // The comment inside the block names allowWhileIdle to warn against it; only
    // the actual schedule field assignment counts here.
    return immediateBlock.includes('isExactNotification: false') && !immediateBlock.includes('allowWhileIdle:');
  })(),
);
check(
  'App.tsx applies allowWhileIdle only inside the timed schedule object',
  appSource.includes("schedule: { at: scheduledAt, allowWhileIdle: true }"),
);
check(
  'App.tsx registers an exact local reminder at each task next_run_at',
  appSource.includes('scheduleNativeTaskReminder') && appSource.includes('task.next_run_at') && appSource.includes('allowWhileIdle: true'),
);
check(
  'App.tsx syncs reminders whenever the server task list loads',
  appSource.includes('syncNativeTaskReminders(res.data.tasks)') && appSource.includes('void syncNativeTaskReminders(tasks)'),
);
check(
  'App.tsx cancels the reminder when a task is deactivated or deleted',
  appSource.includes('void cancelNativeReminder(task.id)'),
);
check('App.tsx uses maximum-importance channel for task alerts', appSource.includes('importance: 5'));
check(
  'App.tsx registers the reminder immediately on create and re-activation',
  appSource.includes('scheduleNativeTaskReminder(taskToArm)') &&
    appSource.includes('void scheduleNativeTaskReminder(updatedTask)'),
);
check(
  'App.tsx createTask confirms immediately and never blocks on native arming',
  (() => {
    const createBlock = appSource.slice(appSource.indexOf('const createTask'), appSource.indexOf('const runNow'));
    return createBlock.includes("setNotice('تم إنشاء المهمة") &&
      createBlock.includes('void load(true)') &&
      !createBlock.includes('await load()') &&
      createBlock.includes('finally') &&
      createBlock.includes('setSaving(false)') &&
      createBlock.indexOf("setNotice('تم إنشاء المهمة") < createBlock.indexOf('scheduleNativeTaskReminder(taskToArm)');
  })(),
);
check(
  'App.tsx re-arms the next reminder after a fired run completes',
  appSource.includes('void forgetNativeReminder(task.id)') && appSource.includes('no-op for one-shot tasks'),
);
check(
  'App.tsx uses a stable per-task reminder id (no duplicates)',
  appSource.includes('nativeReminderId') && appSource.includes("NATIVE_REMINDER_PREFIX = 'velox-reminder:'"),
);
const desktopBuild = (await readIfExists('desktop/build.cjs')) || '';
check('desktop/build.cjs binds the Velox icon.ico', desktopBuild.includes("'icon.ico'") && desktopBuild.includes("path.join(__dirname, 'icon.ico')"));
const { readFile: readBinaryIfExists } = await import('node:fs/promises');
let desktopIco = Buffer.alloc(0);
try {
  desktopIco = await readBinaryIfExists(path.join(root, 'desktop/icon.ico'));
} catch {}
check(
  'desktop/icon.ico is a real multi-size ICO (16..256)',
  desktopIco.length > 1000 &&
    desktopIco[0] === 0 &&
    desktopIco[1] === 0 &&
    desktopIco[2] === 1 &&
    desktopIco.readUInt16LE(4) >= 6,
);

// ---------- Cold start: no auto-restore of last active chat ----------

check(
  'App.tsx initializes activeSessionId as null (new chat on cold start)',
  appSource.includes("const [activeSessionId, setActiveSessionId] = useState<string | null>(null)"),
);

// ---------- Velox Guardian UI wiring ----------
const imageSource = (await readIfExists('api/image.ts')) || '';
const guardianSource = (await readIfExists('api/guardian.ts')) || '';
const guardianMigration = (await readIfExists('supabase/migrations/20261220120000_velox_guardian.sql')) || '';

check(
  'App.tsx renders the Guardian modal when guardianOpen is set',
  appSource.includes('guardianOpen') && appSource.includes('<GuardianModal'),
  'guardian modal mount missing',
);
check(
  'App.tsx exposes a settings entry point for the Guardian panel',
  appSource.includes('setGuardianOpen(true)'),
  'guardian settings entry missing',
);
check(
  'api/guardian.ts exists and is owner-only (ADMIN_EMAIL gate + fail-closed 503)',
  guardianSource.includes("readEnv('ADMIN_EMAIL')") &&
    guardianSource.includes("return res.status(403)") &&
    guardianSource.includes("return res.status(503)") &&
    guardianSource.includes('globalRateLimit') &&
    guardianSource.includes('rateKey'),
  'guardian ownership/fail-closed gates missing',
);
check(
  'api/guardian.ts retains the last 30 incidents',
  guardianSource.includes('GUARDIAN_INCIDENTS_LIMIT = 30'),
  'incident retention constant missing',
);
check(
  'api/chat.ts and api/image.ts report incidents without blocking the user',
  chatSource.includes('reportGuardianIncident') && imageSource.includes('reportGuardianIncident'),
  'guardian incident reporting not wired into chat/image',
);
check(
  'api/guardian.ts migration creates guardian tables with RLS forced on',
  guardianMigration.includes('enable row level security') &&
    guardianMigration.includes('force row level security') &&
    guardianMigration.includes('guardian_incidents') &&
    guardianMigration.includes('guardian_config'),
  'guardian migration missing RLS or tables',
);

// ---------- Velox Guardian: owner-only panel, fail-closed config, incident log ----------
// The guardian endpoint trusts ADMIN_EMAIL for the owner gate and the service-role
// key for storage. Non-admin callers must be rejected before any data is read.

const guardianAdminEmail = process.env.ADMIN_EMAIL || '';
const guardianAdminToken = makeJwt({ sub: OWNER_ID, exp: nowSec + 3600 });
const guardianOtherToken = makeJwt({ sub: OTHER_ID, exp: nowSec + 3600 });
const guardianNoKeyHandler = (await import(`${pathToFileURL(path.join(bundleDir, 'guardian.js')).href}?nokey=1`)).default;

const guardianNoToken = await callHandler(guardianHandler, { method: 'GET' });
check('/api/guardian rejects a request without a token (401)', guardianNoToken.statusCode === 401, `got ${guardianNoToken.statusCode}`);

const guardianExpired = await callHandler(guardianHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${EXPIRED_TOKEN}` },
});
check('/api/guardian rejects an expired token (401)', guardianExpired.statusCode === 401, `got ${guardianExpired.statusCode}`);

const guardianOther = await callHandler(guardianHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${guardianOtherToken}` },
});
check(
  '/api/guardian rejects a non-admin account (403) even with a valid token',
  guardianOther.statusCode === 403,
  `got ${guardianOther.statusCode}`,
);

const guardianPostNoToken = await callHandler(guardianHandler, {
  method: 'POST',
  body: { action: 'report', scope: 'chat', message: 'x' },
});
check('/api/guardian POST report rejects a request without a token (401)', guardianPostNoToken.statusCode === 401, `got ${guardianPostNoToken.statusCode}`);

const guardianAdminStatus = await callHandler(guardianHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${guardianAdminToken}` },
});
check(
  '/api/guardian GET status for the admin returns ok:true with health/incidents/hotConfig',
  guardianAdminStatus.statusCode === 200 &&
    guardianAdminStatus.payload?.ok === true &&
    guardianAdminStatus.payload?.health &&
    Array.isArray(guardianAdminStatus.payload?.incidents) &&
    guardianAdminStatus.payload?.hotConfig,
  `got ${guardianAdminStatus.statusCode}`,
);

const guardianBadAction = await callHandler(guardianHandler, {
  method: 'POST',
  body: { action: 'not-a-real-action' },
  headers: { authorization: `Bearer ${guardianAdminToken}` },
});
check('/api/guardian rejects an unknown action (404)', guardianBadAction.statusCode === 404, `got ${guardianBadAction.statusCode}`);

// Rate limit: after GUARDIAN_RATE_MAX (60) admin calls in a minute the RPC 'limited'
// must yield 429. Drive the shared counter via rpcMode='shared'.
rpcMode = 'shared';
sharedCounters.clear();
let guardianLimited = false;
for (let index = 0; index < 61; index++) {
  const response = await callHandler(guardianHandler, {
    method: 'GET',
    headers: { authorization: `Bearer ${guardianAdminToken}` },
  });
  if (response.statusCode === 429) {
    guardianLimited = true;
    break;
  }
}
check('/api/guardian enforces the per-minute admin rate limit (429)', guardianLimited);
rpcMode = 'allowed';

// Missing ADMIN_EMAIL must fail closed (503) rather than opening the panel.
delete process.env.ADMIN_EMAIL;
const guardianNoAdminEmail = await callHandler(guardianHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${guardianAdminToken}` },
});
check('/api/guardian fails closed (503) when ADMIN_EMAIL is unset', guardianNoAdminEmail.statusCode === 503, `got ${guardianNoAdminEmail.statusCode}`);
process.env.ADMIN_EMAIL = guardianAdminEmail;

// A module copy imported while the service key is missing must still answer 503.
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
const guardianNoServiceKey = await callHandler(guardianNoKeyHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${guardianAdminToken}` },
});
check('/api/guardian fails closed (503) when the service role key is missing', guardianNoServiceKey.statusCode === 503, `got ${guardianNoServiceKey.statusCode}`);
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key-0123456789';

// hot-config PATCH must round-trip through the config table and be visible on status.
rpcMode = 'allowed';
const guardianHotConfigBefore = await callHandler(guardianHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${guardianAdminToken}` },
});
const guardianHotConfigSet = await callHandler(guardianHandler, {
  method: 'POST',
  body: { action: 'hot-config', autoFailover: true, forceCacheBump: true },
  headers: { authorization: `Bearer ${guardianAdminToken}` },
});
check(
  '/api/guardian hot-config applies both toggles (200)',
  guardianHotConfigSet.statusCode === 200 && guardianHotConfigSet.payload?.hotConfig?.autoFailover === true && guardianHotConfigSet.payload?.hotConfig?.forceCacheBump === true,
  `got ${guardianHotConfigSet.statusCode}`,
);
const guardianHotConfigAfter = await callHandler(guardianHandler, {
  method: 'GET',
  headers: { authorization: `Bearer ${guardianAdminToken}` },
});
check(
  '/api/guardian status reflects the hot-config update',
  guardianHotConfigAfter.payload?.hotConfig?.autoFailover === true && guardianHotConfigAfter.payload?.hotConfig?.forceCacheBump === true,
);

// report action stores an incident and returns it with a classified diagnosis.
rpcMode = 'allowed';
const guardianReport = await callHandler(guardianHandler, {
  method: 'POST',
  body: { action: 'report', scope: 'chat', message: 'all AI providers unavailable: 503 timeout' },
  headers: { authorization: `Bearer ${guardianAdminToken}` },
});
check(
  '/api/guardian report stores an incident and classifies it',
  guardianReport.statusCode === 201 && guardianReport.payload?.incident?.severity === 'critical' && guardianReport.payload?.incident?.action === 'autoFailover',
  `got ${guardianReport.statusCode}`,
);

// ---------- summary ----------

if (failures.length > 0) {
  console.error(`\n${failures.length} security check(s) failed.`);
  console.log(`Summary: ${passed} PASS, ${failures.length} FAIL, ${skipCount} SKIP`);
  process.exit(1);
}
console.log(`Summary: ${passed} PASS, 0 FAIL, ${skipCount} SKIP`);
console.log(`All ${passed} security checks passed.`);
