import React, { useCallback, useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { VeloxIcon } from './VeloxIcon';
import type { VeloxIconType } from './VeloxIcon';
import { fetchGuardian, type GuardianFetchResult, type GuardianHealth, type GuardianIncident, type GuardianSnapshot } from './VeloxGuardian';

const Icon = ({ icon, className }: { icon: VeloxIconType; className?: string }) => <VeloxIcon icon={icon} className={className} />;

interface GuardianModalProps {
  authAccessToken: string | null;
  onClose: () => void;
  reduceMotion: boolean;
}

const SEVERITY_STYLE: Record<GuardianIncident['severity'], { color: string; icon: VeloxIconType; label: string }> = {
  critical: { color: 'text-red-500 dark:text-red-300', icon: 'shieldAlert', label: 'حرج' },
  warning: { color: 'text-amber-500 dark:text-amber-300', icon: 'shieldAlert', label: 'تحذير' },
  low: { color: 'text-[#34d399] dark:text-[#6ee7b7]', icon: 'activity', label: 'منخفض' },
};

const STATUS_LABEL: Record<GuardianHealth['status'], string> = {
  healthy: 'سليم',
  degraded: 'مستقر جزئياً',
  unhealthy: 'غير سليم',
};

const STATUS_COLOR: Record<GuardianHealth['status'], string> = {
  healthy: 'text-emerald-600 dark:text-emerald-300',
  degraded: 'text-amber-500 dark:text-amber-300',
  unhealthy: 'text-red-500 dark:text-red-300',
};

function statusDot(status: GuardianHealth['status']): string {
  if (status === 'healthy') return 'bg-emerald-500';
  if (status === 'degraded') return 'bg-amber-500';
  return 'bg-red-500';
}

export function GuardianModal({ authAccessToken, onClose, reduceMotion }: GuardianModalProps) {
  const [snapshot, setSnapshot] = useState<GuardianSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const refresh = useCallback(async () => {
    setLoading(true);
    const result: GuardianFetchResult = await fetchGuardian(authAccessToken);
    if (result === 'unauthorized') {
      setError('هذا الحساب ليس مُخصصاً لمراقب التطبيق.');
      setLoading(false);
      return;
    }
    if (!result) {
      setError('تعذّر الاتصال بمراقب التطبيق.');
      setLoading(false);
      return;
    }
    setSnapshot(result);
    setError('');
    setLoading(false);
  }, [authAccessToken]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const runAction = async (action: string, extra?: Record<string, unknown>) => {
    setBusy(true);
    setNotice('');
    try {
      const res = await fetch('/api/guardian', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authAccessToken ? { Authorization: `Bearer ${authAccessToken}` } : {}),
        },
        body: JSON.stringify({ action, ...extra }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setNotice(data?.error || 'فشل تنفيذ الإجراء.');
        setBusy(false);
        return;
      }
      setNotice('تم تنفيذ الإجراء بنجاح.');
      await refresh();
      setBusy(false);
    } catch {
      setNotice('تعذّر الاتصال بالخادم.');
      setBusy(false);
    }
  };

  const health = snapshot?.health;
  const incidents = snapshot?.incidents || [];
  const hotConfig = snapshot?.hotConfig || { autoFailover: false, forceCacheBump: false };

  const toggleHotConfig = (key: 'autoFailover' | 'forceCacheBump') => {
    const next = { ...hotConfig, [key]: !hotConfig[key] };
    void runAction('hot-config', next);
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" onClick={onClose}>
      <motion.div
        initial={reduceMotion ? false : { opacity: 0, y: 12, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.22, ease: 'easeOut' }}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="مراقب التطبيق الذكي"
        className="glass-card flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-[24px] text-sm text-[var(--text-main)]"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-4 py-3">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-[var(--text-strong)]">
            <Icon icon="shieldAlert" className="h-4 w-4 text-[#10B981]" />
            🛡️ مراقب التطبيق الذكي (Velox Guardian)
          </h2>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon="x" className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {error && <p className="rounded-lg bg-red-600/10 px-3 py-2 text-xs text-red-500">{error}</p>}
          {notice && <p className="rounded-lg bg-emerald-600/10 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-300">{notice}</p>}

          {health && (
            <div className="space-y-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] p-3">
              <div className="flex items-center gap-2">
                <span className={`h-2 w-2 rounded-full ${statusDot(health.status)}`} />
                <span className={`text-sm font-semibold ${STATUS_COLOR[health.status]}`}>
                  {STATUS_LABEL[health.status]}
                </span>
                <span className="text-[10px] text-[var(--text-muted)]">
                  — {health.chat ? 'المحادثة' : 'المحادثة: انهيار'} · {health.image ? 'الصور' : 'الصور: انهيار'} · {health.server ? 'الخادم' : 'الخادم: انهيار'}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-1 text-[10px] text-[var(--text-muted)]">
                <span>عدد الحوادث: {health.incidentCount}</span>
                <span>حوادث مفتوحة: {health.openIncidents}</span>
                <span>إصدار الكاش: {health.cachedConfigVersion || '—'}</span>
                <span>التحوّل التلقائي: {health.failoverActive ? 'مفعّل' : 'معطّل'}</span>
                {health.keyPoolStatus && (
                  <>
                    <span>المفاتيح النشطة: {Object.values(health.keyPoolStatus).reduce((s, p) => s + p.active, 0)}</span>
                    <span>المجمّد: {Object.values(health.keyPoolStatus).reduce((s, p) => s + p.cooldown, 0)}</span>
                  </>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              disabled={busy}
              onClick={() => void runAction('health-check-all')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#059669] px-3 py-1.5 text-xs text-white hover:bg-[#064e3b] disabled:opacity-50"
            >
              <Icon icon="activity" className="h-3.5 w-3.5" /> فحص صحة شامل
            </button>
            <button
              disabled={busy}
              onClick={() => void refresh()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] px-3 py-1.5 text-xs text-[var(--text-main)] hover:bg-[var(--hover-tint)] disabled:opacity-50"
            >
              <Icon icon="gear" className="h-3.5 w-3.5" /> تحديث
            </button>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-[var(--text-strong)]">الإعدادات الساخنة:</label>
            <div className="grid grid-cols-1 gap-1">
              <button
                disabled={busy}
                onClick={() => toggleHotConfig('autoFailover')}
                className="flex items-center gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] px-3 py-2 text-right text-xs transition-colors hover:bg-[var(--hover-tint)] disabled:opacity-50"
              >
                <Icon icon="wrench" className="h-3.5 w-3.5 shrink-0 text-[#10B981]" />
                <span className="flex-1">
                  <span className="block font-medium">التحوّل التلقائي (autoFailover)</span>
                  <span className="block text-[10px] text-[var(--text-muted)]">
                    {hotConfig.autoFailover ? 'مفعّل: عند فشل المزوّد ينتقل تلقائياً إلى البديل' : 'معطّل: لن يتم التحوّل التلقائي'}
                  </span>
                </span>
                <span className={`h-3.5 w-3.5 rounded-full border ${hotConfig.autoFailover ? 'border-emerald-500 bg-emerald-500' : 'border-[var(--text-muted)]'}`} />
              </button>
              <button
                disabled={busy}
                onClick={() => toggleHotConfig('forceCacheBump')}
                className="flex items-center gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] px-3 py-2 text-right text-xs transition-colors hover:bg-[var(--hover-tint)] disabled:opacity-50"
              >
                <Icon icon="wrench" className="h-3.5 w-3.5 shrink-0 text-[#10B981]" />
                <span className="flex-1">
                  <span className="block font-medium">فرض رفع الكاش (forceCacheBump)</span>
                  <span className="block text-[10px] text-[var(--text-muted)]">
                    {hotConfig.forceCacheBump ? 'مفعّل: إصدار جديد للكاش الفوري' : 'معطّل'}
                  </span>
                </span>
                <span className={`h-3.5 w-3.5 rounded-full border ${hotConfig.forceCacheBump ? 'border-emerald-500 bg-emerald-500' : 'border-[var(--text-muted)]'}`} />
              </button>
            </div>
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className="text-xs font-semibold text-[var(--text-strong)]">سجل الحوادث (آخر 30):</label>
              <button
                disabled={busy}
                onClick={() => void runAction('report', { scope: 'manual', message: 'manual ping' })}
                className="text-[10px] text-[#10B981] hover:underline disabled:opacity-50"
              >
                أبلغ عن حادثة
              </button>
            </div>
            {loading && !snapshot && <p className="text-[10px] text-[var(--text-muted)]">جارٍ التحميل…</p>}
            {incidents.length === 0 && !loading && (
              <p className="text-[10px] text-[var(--text-muted)]">لا توجد حوادث مسجّلة.</p>
            )}
            <ul className="space-y-1">
              {incidents.slice(0, 10).map((incident) => {
                const style = SEVERITY_STYLE[incident.severity];
                return (
                  <li key={incident.id} className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] px-2 py-1.5">
                    <div className="flex items-center gap-1.5">
                      <span className={`h-1.5 w-1.5 rounded-full ${incident.severity === 'critical' ? 'bg-red-500' : incident.severity === 'warning' ? 'bg-amber-500' : 'bg-[#34d399]'}`} />
                      <span className={`text-[10px] font-semibold ${style.color}`}>{style.label}</span>
                      <span className="flex-1 truncate text-[10px] text-[var(--text-muted)]">{incident.scope}</span>
                      <span className="text-[9px] text-[var(--text-muted)]">
                        {new Date(incident.at).toLocaleString('ar-EG')}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[10px] leading-relaxed text-[var(--text-main)]">{incident.message}</p>
                    <p className="text-[9px] leading-relaxed text-[var(--text-muted)]">{incident.diagnosis}</p>
                  </li>
                );
              })}
            </ul>
          </div>
        </div>

        <div className="flex justify-end border-t border-[var(--border-color)] px-4 py-2">
          <button onClick={onClose} className="rounded-lg bg-[#059669] px-4 py-1.5 text-xs text-white hover:bg-[#064e3b]">
            تم
          </button>
        </div>
      </motion.div>
    </div>
  );
}