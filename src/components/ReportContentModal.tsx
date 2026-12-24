import { useState } from 'react';
import { Icon } from './Icons';

export interface Message { id: string; role: 'user' | 'assistant'; content: string; image?: string; imagePrompt?: string; fileName?: string; docChars?: number; timestamp: number; }

interface ReportContentModalProps { message: Message; onClose: () => void; onSubmit: (reason: string, details: string) => Promise<void>; }

const REPORT_REASONS: Array<{ id: string; label: string }> = [
  { id: 'offensive', label: 'محتوى مسيء أو فظ' },
  { id: 'hateful', label: 'كراهية أو تمييز' },
  { id: 'sexual', label: 'محتوى جنسي غير لائق' },
  { id: 'violent', label: 'عنف أو محتوى صادم' },
  { id: 'misinformation', label: 'معلومات مضللة' },
  { id: 'spam', label: 'محتوى مزعج أو دعائي' },
  { id: 'privacy', label: 'ينتهك الخصوصية' },
  { id: 'copyright', label: 'حقوق نشر' },
  { id: 'other', label: 'سبب آخر' },
];

export function ReportContentModal({ message, onClose, onSubmit }: ReportContentModalProps) {
  const [reason, setReason] = useState('offensive');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit(reason, details.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'تعذّر إرسال البلاغ الآن. أعد المحاولة.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[65] flex items-center justify-center bg-black/60 p-4">
      <div className="max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)] p-5 text-sm text-[var(--text-main)]">
        <div className="flex items-center justify-between border-b border-[var(--border-color)] pb-2">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-[var(--text-strong)]">
            <Icon icon="flag" className="h-4 w-4 text-red-500" /> إبلاغ عن محتوى مسيء
          </h2>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon="x" className="h-4 w-4" />
          </button>
        </div>
        <p className="text-xs leading-relaxed text-[var(--text-muted)]">
          سيراجع فريقنا هذا المحتوى المولّد ويتخذ الإجراء المناسب. لا حاجة لذكر اسمك.
        </p>
        <div>
          <label className="mb-1 block text-xs text-[var(--text-muted)]">سبب البلاغ:</label>
          <div className="grid grid-cols-2 gap-1.5">
            {REPORT_REASONS.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => setReason(r.id)}
                aria-pressed={reason === r.id}
                className={`rounded-lg border px-2.5 py-1.5 text-right text-[11px] transition-colors ${
                  reason === r.id
                    ? 'border-red-500/50 bg-red-500/15 text-red-600 dark:text-red-300'
                    : 'border-[var(--border-color)] bg-[var(--bg-elev)] text-[var(--text-muted)] hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]'
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="mb-1 block text-xs text-[var(--text-muted)]">تفاصيل إضافية (اختياري):</label>
          <textarea
            rows={3}
            value={details}
            onChange={(e) => setDetails(e.target.value.slice(0, 1000))}
            placeholder="اشرح باختصار لماذا هذا المحتوى مسيء…"
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-xs text-[var(--text-main)] focus:outline-none"
          />
        </div>
        {error && <p className="text-xs text-red-500 dark:text-red-300">{error}</p>}
        <div className="flex justify-end gap-2 border-t border-[var(--border-color)] pt-2">
          <button onClick={onClose} className="rounded-lg bg-[var(--bg-elev)] px-3 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-main)]">إلغاء</button>
          <button
            onClick={() => void handleSubmit()}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
          >
            {busy && <Icon icon="closeCircle" className="h-3.5 w-3.5 animate-spin" />} إرسال البلاغ
          </button>
        </div>
      </div>
    </div>
  );
}
