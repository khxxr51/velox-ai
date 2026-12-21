import React, { useEffect, useRef, useState } from 'react';

export interface GuardianIncident {
  id: string;
  at: string;
  scope: string;
  severity: 'low' | 'warning' | 'critical';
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
  keyPoolStatus?: Record<string, { total: number; active: number; cooldown: number }>;
}

export interface GuardianSnapshot {
  ok: boolean;
  health: GuardianHealth | null;
  incidents: GuardianIncident[];
  hotConfig: { autoFailover: boolean; forceCacheBump: boolean };
}

export interface GuardianReport {
  scope: string;
  message: string;
  userId?: string;
  path?: string;
  stack?: string;
}

// Thin client wrapper so the UI can call the endpoint without duplicating fetch logic.
export type GuardianFetchResult = GuardianSnapshot | 'unauthorized' | null;

async function fetchGuardian(useAuthToken: string | null): Promise<GuardianFetchResult> {
  try {
    const res = await fetch('/api/guardian', {
      method: 'GET',
      headers: useAuthToken ? { Authorization: `Bearer ${useAuthToken}` } : {},
    });
    if (res.status === 403) return 'unauthorized';
    if (!res.ok) return null;
    return (await res.json()) as GuardianSnapshot;
  } catch {
    return null;
  }
}

export function reportIncident(payload: GuardianReport, authAccessToken: string | null): void {
  void fetch('/api/guardian', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authAccessToken ? { Authorization: `Bearer ${authAccessToken}` } : {}),
    },
    body: JSON.stringify(payload),
  }).catch(() => {});
}

// File-level guard against duplicate listeners when React mounts/unmounts under StrictMode.
const GLOBAL_LISTENERS_INSTALLED = Symbol.for('velox.guardian.global-listeners');

type ListenerOptions = {
  userId: string | null;
  authAccessToken: string | null;
  enabled: boolean;
};

function installGlobalListeners(options: ListenerOptions) {
  if (typeof window === 'undefined') return;
  if (options.userId === null || !options.enabled) return;
  if ((window as unknown as Record<symbol, unknown>)[GLOBAL_LISTENERS_INSTALLED]) return;
  (window as unknown as Record<symbol, unknown>)[GLOBAL_LISTENERS_INSTALLED] = true;

  const seen = new Set<string>();
  const dedup = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    if (seen.size > 500) seen.clear();
  };

  const reportOnce = (scope: string, message: string, extra?: { path?: string; stack?: string }) => {
    dedup(`${scope}:${message}`);
    reportIncident({ scope, message, userId: options.userId, path: extra?.path, stack: extra?.stack }, options.authAccessToken);
  };

  window.addEventListener('error', (event) => {
    const target = event.target;
    if (target && target !== window) return;
    const message = event.message || 'Unknown error';
    reportOnce('runtime:window.onerror', message, { path: event.filename, stack: event.error?.stack });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const message = reason instanceof Error ? reason.message : String(reason ?? 'Unknown rejection');
    reportOnce('runtime:unhandledrejection', message, { stack: reason instanceof Error ? reason.stack : undefined });
  });
}

export interface VeloxGuardianProps {
  userId: string | null;
  authAccessToken: string | null;
  enabled: boolean;
  healthOverride?: GuardianHealth | null;
  onHealthChange?: (health: GuardianHealth | null) => void;
}

export function VeloxGuardian({
  userId,
  authAccessToken,
  enabled,
  healthOverride,
  onHealthChange,
}: VeloxGuardianProps) {
  const [health, setHealth] = useState<GuardianHealth | null>(null);
  const [incidents, setIncidents] = useState<GuardianIncident[]>([]);
  const [hotConfig, setHotConfig] = useState<{ autoFailover: boolean; forceCacheBump: boolean }>({
    autoFailover: false,
    forceCacheBump: false,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const timerRef = useRef<number | null>(null);

  const applySnapshot = (snapshot: GuardianSnapshot) => {
    if (!mountedRef.current) return;
    setHealth(snapshot.health);
    setIncidents(snapshot.incidents || []);
    setHotConfig(snapshot.hotConfig || { autoFailover: false, forceCacheBump: false });
    setLoading(false);
    setError('');
    if (snapshot.health) onHealthChange?.(snapshot.health);
  };

  const refresh = async () => {
    const snapshot = await fetchGuardian(authAccessToken);
    if (!snapshot || snapshot === 'unauthorized') {
      if (mountedRef.current) {
        setLoading(false);
        setError('تعذّر الاتصال بمراقب التطبيق أو أن الحساب غير مصرّح.');
      }
      return;
    }
    applySnapshot(snapshot);
    setLastUpdated(new Date().toISOString());
  };

  useEffect(() => {
    mountedRef.current = true;
    if (!userId || !enabled) return;
    void refresh();
    timerRef.current = window.setInterval(() => void refresh(), 30_000);
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      timerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, enabled, authAccessToken]);

  useEffect(() => {
    installGlobalListeners({ userId, authAccessToken, enabled });
    return () => {
      (window as unknown as Record<symbol, unknown>)[GLOBAL_LISTENERS_INSTALLED] = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, enabled, authAccessToken]);

  useEffect(() => {
    if (healthOverride !== undefined && healthOverride !== null) setHealth(healthOverride);
  }, [healthOverride]);

  return null;
}

export function useVeloxGuardianHealth(
  userId: string | null,
  authAccessToken: string | null,
  enabled: boolean,
): GuardianHealth | null {
  const [health, setHealth] = useState<GuardianHealth | null>(null);
  useEffect(() => {
    if (!userId || !enabled) {
      setHealth(null);
      return;
    }
    let alive = true;
    const tick = async () => {
      const snapshot = await fetchGuardian(authAccessToken);
      if (alive && snapshot && snapshot !== 'unauthorized' && snapshot.health) setHealth(snapshot.health);
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 60_000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [userId, authAccessToken, enabled]);
  return health;
}

export { fetchGuardian, installGlobalListeners };