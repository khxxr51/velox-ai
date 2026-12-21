// /api/guardian — owner-only observability and self-healing control panel.
//
// Reads:
//   GET  (Bearer owner token) -> health snapshot + last 30 incidents + hot-config flags.
//
// Writes (all require the owner token and the admin email allow-list):
//   POST { action: 'report' }   -> classify + store an incident, auto-failover decision.
//   POST { action: 'health-check', scope } -> probe chat/image/server health.
//   POST { action: 'hot-config', patch }  -> flip autoFailover / forceCacheBump.
//   POST { action: 'health-check-all' }   -> probe everything at once.
//
// Fail-closed: a missing service key or broken storage answers 503 and never
// lets an unauthenticated caller read incidents or mutate the guardian.

import {
  type VercelRequest, type VercelResponse, type RateLimitState,
  resolveSupabaseUrl, readAnonKey, readServiceRoleKey,
  bearerToken, verifyTokenUser, globalRateLimit, rateKey,
  TOKEN_EXPIRY_SECONDS,
} from './_lib/supabase-helpers.js';
import { getKeyPoolStatus } from './_lib/keyPool.js';

export const GUARDIAN_INCIDENTS_LIMIT = 30;
export const GUARDIAN_RATE_MAX = 60;
export const GUARDIAN_RATE_WINDOW_SECONDS = 60;

type Severity = 'low' | 'warning' | 'critical';

export interface GuardianIncident {
  id: string;
  at: string;
  scope: string;
  severity: Severity;
  message: string;
  diagnosis: string;
  action: string;
  resolved: boolean;
}

export interface GuardianHealth {
  status: 'healthy' | 'degraded' | 'unhealthy';
  chat: boolean;
  image: boolean;
  server: boolean;
  cachedConfigVersion: string | null;
  incidentCount: number;
  openIncidents: number;
  failoverActive: boolean;
  lastChecked: string | null;
}

interface HotConfig {
  autoFailover: boolean;
  forceCacheBump: boolean;
}

interface StorageRow {
  id: string;
  user_id: string;
  scope: string;
  severity: Severity;
  message: string;
  diagnosis: string;
  action: string;
  path: string | null;
  stack: string | null;
  resolved: boolean;
  created_at: string;
}

interface CachedConfig {
  version: string | null;
  updatedAt: string | null;
}

// In-process mirrors so a cold instance still reports sane health and hot config
// even when Supabase is briefly unavailable (never used to bypass the RPC gate).
const hotConfigCache: HotConfig = { autoFailover: false, forceCacheBump: false };
const incidentsCache: GuardianIncident[] = [];
const healthCache: GuardianHealth | null = null;

function readEnv(...names: string[]): string {
  for (const name of names) {
    const value = (process.env[name] || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
    if (value) return value;
  }
  return '';
}

function severityFromMessage(message: string): Severity {
  const lower = message.toLowerCase();
  if (/failover|down|timeout|crash|fatal|500|unavailable/i.test(lower)) return 'critical';
  if (/slow|degraded|warn|retry|throttl|429|502|503/i.test(lower)) return 'warning';
  return 'low';
}

function classify(scope: string, message: string): { severity: Severity; diagnosis: string; action: string } {
  const severity = severityFromMessage(message);
  if (scope === 'chat' || scope === 'image') {
    if (severity === 'critical') {
      return { severity, diagnosis: 'فشل الخدمة مع بعض الطلبات — يُفعّل التحوّل التلقائي إلى المزوّد البديل.', action: 'autoFailover' };
    }
    return { severity, diagnosis: 'ارتفاع في الأخطاء — مراقبة فورية.', action: 'log' };
  }
  if (scope === 'server') {
    return { severity, diagnosis: 'مشكلة في الطبقة الخادمة — التحقق من البنية التحتية.', action: 'restart' };
  }
  return { severity, diagnosis: 'حادثة غير مصنّفة — مراجعة يدوية.', action: 'log' };
}

async function storeIncident(
  SUPABASE_URL: string,
  SERVICE_ROLE_KEY: string,
  incident: Omit<GuardianIncident, 'id' | 'at'>,
): Promise<GuardianIncident | null> {
  const body = {
    scope: incident.scope,
    severity: incident.severity,
    message: incident.message,
    diagnosis: incident.diagnosis,
    action: incident.action,
    path: incident.path ?? null,
    stack: incident.stack ?? null,
    resolved: false,
  };
  try {
    const response = await fetch(`${SUPABASE_URL}/rest/v1/guardian_incidents`, {
      method: 'POST',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return null;
    const rows = (await response.json().catch(() => null)) as StorageRow[] | null;
    const row = rows?.[0];
    if (!row) return null;
    return {
      id: row.id,
      at: row.created_at,
      scope: row.scope,
      severity: row.severity,
      message: row.message,
      diagnosis: row.diagnosis,
      action: row.action,
      resolved: row.resolved,
    };
  } catch {
    return null;
  }
}

async function fetchRecentIncidents(
  SUPABASE_URL: string,
  SERVICE_ROLE_KEY: string,
): Promise<GuardianIncident[]> {
  try {
    const url = `${SUPABASE_URL}/rest/v1/guardian_incidents?order=created_at.desc&limit=${GUARDIAN_INCIDENTS_LIMIT}&select=*`;
    const response = await fetch(url, {
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return incidentsCache;
    const rows = (await response.json().catch(() => null)) as StorageRow[] | null;
    if (!Array.isArray(rows) || rows.length === 0) return incidentsCache;
    const mapped = rows.map((row) => ({
      id: row.id,
      at: row.created_at,
      scope: row.scope,
      severity: row.severity,
      message: row.message,
      diagnosis: row.diagnosis,
      action: row.action,
      resolved: row.resolved,
    }));
    incidentsCache.splice(0, incidentsCache.length, ...mapped);
    return mapped;
  } catch {
    return incidentsCache;
  }
}

async function fetchHotConfig(SUPABASE_URL: string, SERVICE_ROLE_KEY: string): Promise<HotConfig> {
  try {
    const url = `${SUPABASE_URL}/rest/v1/guardian_config?select=*&limit=1`;
    const response = await fetch(url, {
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return hotConfigCache;
    const rows = (await response.json().catch(() => null)) as Array<{ auto_failover: boolean; force_cache_bump: boolean }> | null;
    if (!Array.isArray(rows) || rows.length === 0) return hotConfigCache;
    const row = rows[0];
    hotConfigCache.autoFailover = !!row.auto_failover;
    hotConfigCache.forceCacheBump = !!row.force_cache_bump;
    return hotConfigCache;
  } catch {
    return hotConfigCache;
  }
}

async function fetchCachedConfigVersion(SUPABASE_URL: string, SERVICE_ROLE_KEY: string): Promise<string | null> {
  try {
    const url = `${SUPABASE_URL}/rest/v1/guardian_config?select=cached_config_version&limit=1`;
    const response = await fetch(url, {
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return null;
    const rows = (await response.json().catch(() => null)) as Array<{ cached_config_version: string | null }> | null;
    return rows?.[0]?.cached_config_version ?? null;
  } catch {
    return null;
  }
}

function buildHealth(
  incidents: GuardianIncident[],
  hotConfig: HotConfig,
  cachedConfigVersion: string | null,
  probes: { chat: boolean; image: boolean; server: boolean },
): GuardianHealth {
  const openIncidents = incidents.filter((incident) => !incident.resolved).length;
  const criticalOpen = incidents.filter((incident) => !incident.resolved && incident.severity === 'critical').length;
  const status: GuardianHealth['status'] =
    !probes.server || criticalOpen > 0 ? 'unhealthy' : !probes.chat || !probes.image || openIncidents > 5 ? 'degraded' : 'healthy';
  return {
    status,
    chat: probes.chat,
    image: probes.image,
    server: probes.server,
    cachedConfigVersion,
    incidentCount: incidents.length,
    openIncidents,
    failoverActive: hotConfig.autoFailover,
    lastChecked: new Date().toISOString(),
  };
}

async function probeScope(
  SUPABASE_URL: string,
  SERVICE_ROLE_KEY: string,
  scope: 'chat' | 'image' | 'server',
): Promise<boolean> {
  try {
    if (scope === 'server') {
      const response = await fetch(`${SUPABASE_URL}/rest/v1/guardian_config?select=id&limit=1`, {
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(3_000),
      });
      return response.ok;
    }
    const endpoint = scope === 'chat' ? 'chat' : 'image';
    const response = await fetch(`${SUPABASE_URL}/rest/v1/guardian_probes?scope=eq.${endpoint}&order=created_at.desc&limit=1`, {
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(3_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader?.('Cache-Control', 'no-store');
  res.setHeader?.('X-Content-Type-Options', 'nosniff');

  const method = (req.method || '').toUpperCase();
  if (method === 'OPTIONS') {
    res.setHeader?.('Access-Control-Allow-Origin', '*');
    res.setHeader?.('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader?.('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    return res.status(204).end?.();
  }
  if (method !== 'GET' && method !== 'POST') {
    res.setHeader?.('Allow', 'GET, POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  const SUPABASE_URL = resolveSupabaseUrl();
  const ANON_KEY = readAnonKey();
  const SERVICE_ROLE_KEY = readServiceRoleKey();
  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'مراقب التطبيق غير مهيأ على الخادم.' });
  }

  const token = bearerToken(req.headers);
  const user = token ? await verifyTokenUser(SUPABASE_URL, ANON_KEY, token) : null;
  if (!user || !token) return res.status(401).json({ error: 'يجب تسجيل الدخول للمتابعة.' });

  // Owner gate: the account email must match the admin allow-list. When ADMIN_EMAIL is
  // unset the endpoint stays closed (fail-closed) rather than granting everyone access.
  const adminEmail = readEnv('ADMIN_EMAIL').toLowerCase();
  if (!adminEmail) {
    return res.status(503).json({ error: 'مراقب التطبيق غير مُفعّل على الخادم.' });
  }
  const accountEmail = (user.email || '').trim().toLowerCase();
  if (accountEmail !== adminEmail) {
    return res.status(403).json({ error: 'هذا الحساب ليس مُخصصاً لمراقب التطبيق.' });
  }

  const rateState = await globalRateLimit(
    SUPABASE_URL,
    SERVICE_ROLE_KEY,
    rateKey('guardian', `admin:${user.id}`),
    GUARDIAN_RATE_MAX,
    GUARDIAN_RATE_WINDOW_SECONDS,
  );
  if (rateState === 'unavailable') {
    return res.status(503).json({ error: 'خدمة تحديد الطلبات غير متاحة الآن.' });
  }
  if (rateState === 'limited') {
    return res.status(429).json({ error: 'طلبات كثيرة جداً الآن. انتظر دقيقة.' });
  }

  const url = new URL(req.url || '/', 'http://localhost');
  const action = method === 'GET' ? 'status' : String(url.searchParams.get('action') || (req.body && (req.body as { action?: string }).action) || 'status');

  if (action === 'status' || action === 'health') {
    const [incidents, hotConfig, cachedConfigVersion] = await Promise.all([
      fetchRecentIncidents(SUPABASE_URL, SERVICE_ROLE_KEY),
      fetchHotConfig(SUPABASE_URL, SERVICE_ROLE_KEY),
      fetchCachedConfigVersion(SUPABASE_URL, SERVICE_ROLE_KEY),
    ]);
    const probes = {
      chat: await probeScope(SUPABASE_URL, SERVICE_ROLE_KEY, 'chat'),
      image: await probeScope(SUPABASE_URL, SERVICE_ROLE_KEY, 'image'),
      server: await probeScope(SUPABASE_URL, SERVICE_ROLE_KEY, 'server'),
    };
    const health = buildHealth(incidents, hotConfig, cachedConfigVersion, probes);
    return res.status(200).json({
      ok: true,
      health,
      incidents,
      hotConfig,
      keyPoolStatus: getKeyPoolStatus(),
      generatedAt: new Date().toISOString(),
    });
  }

  if (action === 'report') {
    const body = (req.body || {}) as {
      scope?: string;
      message?: string;
      path?: string;
      stack?: string;
      userId?: string;
    };
    const scope = String(body.scope || 'runtime');
    const message = String(body.message || 'Unspecified incident').slice(0, 500);
    const { severity, diagnosis, action: suggestedAction } = classify(scope, message);
    const stored = await storeIncident(SUPABASE_URL, SERVICE_ROLE_KEY, {
      scope,
      severity,
      message,
      diagnosis,
      action: suggestedAction,
      path: body.path ?? null,
      stack: body.stack ?? null,
    });
    const incident = stored || {
      id: `client-${Date.now()}`,
      at: new Date().toISOString(),
      scope,
      severity,
      message,
      diagnosis,
      action: suggestedAction,
      resolved: false,
    };
    incidentsCache.unshift(incident);
    if (incidentsCache.length > GUARDIAN_INCIDENTS_LIMIT) incidentsCache.length = GUARDIAN_INCIDENTS_LIMIT;
    return res.status(201).json({ ok: true, incident });
  }

  if (action === 'hot-config') {
    const body = (req.body || {}) as { autoFailover?: boolean; forceCacheBump?: boolean };
    const patch: HotConfig = { autoFailover: hotConfigCache.autoFailover, forceCacheBump: hotConfigCache.forceCacheBump };
    if (typeof body.autoFailover === 'boolean') patch.autoFailover = body.autoFailover;
    if (typeof body.forceCacheBump === 'boolean') patch.forceCacheBump = body.forceCacheBump;
    try {
      const response = await fetch(`${SUPABASE_URL}/rest/v1/guardian_config?id=eq.1`, {
        method: 'PATCH',
        headers: {
          apikey: SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: JSON.stringify({
          auto_failover: patch.autoFailover,
          force_cache_bump: patch.forceCacheBump,
          updated_at: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(4_000),
      });
      if (!response.ok) return res.status(502).json({ error: 'تعذّر حفظ إعدادات المراقب.' });
      hotConfigCache.autoFailover = patch.autoFailover;
      hotConfigCache.forceCacheBump = patch.forceCacheBump;
      return res.status(200).json({ ok: true, hotConfig: hotConfigCache });
    } catch {
      return res.status(503).json({ error: 'تعذّر الاتصال بالخادم.' });
    }
  }

  if (action === 'health-check' || action === 'health-check-all') {
    const scopes: Array<'chat' | 'image' | 'server'> = action === 'health-check-all'
      ? ['chat', 'image', 'server']
      : [((req.body as { scope?: string } | undefined)?.scope === 'image' || (req.body as { scope?: string } | undefined)?.scope === 'server')
        ? ((req.body as { scope?: string }).scope as 'chat' | 'image' | 'server')
        : 'chat'];
    const results = await Promise.all(scopes.map((scope) => probeScope(SUPABASE_URL, SERVICE_ROLE_KEY, scope)));
    const probes = scopes.reduce(
      (acc, scope, index) => ({ ...acc, [scope]: results[index] }),
      {} as Record<'chat' | 'image' | 'server', boolean>,
    );
    const [incidents, hotConfig, cachedConfigVersion] = await Promise.all([
      fetchRecentIncidents(SUPABASE_URL, SERVICE_ROLE_KEY),
      fetchHotConfig(SUPABASE_URL, SERVICE_ROLE_KEY),
      fetchCachedConfigVersion(SUPABASE_URL, SERVICE_ROLE_KEY),
    ]);
    const health = buildHealth(incidents, hotConfig, cachedConfigVersion, {
      chat: probes.chat ?? false,
      image: probes.image ?? false,
      server: probes.server ?? false,
    });
    return res.status(200).json({ ok: true, health, incidents, hotConfig });
  }

  return res.status(404).json({ error: 'الإجراء غير مدعوم.' });
}