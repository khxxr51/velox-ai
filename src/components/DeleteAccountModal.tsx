import { useState } from 'react';
import { Icon } from './Icons';

interface DeleteAccountModalProps { onClose: () => void; onDelete: (password: string) => Promise<void>; }

export function DeleteAccountModal({ onClose, onDelete }: DeleteAccountModalProps) {
  const [password, setPassword] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleDelete = async () => {
    if (busy) return;
    if (confirmText.trim() !== 'DELETE') {
      setError('اكتب DELETE كما هي للتأكيد.');
      return;
    }
    if (!confirm('حذف الحساب نهائياً؟ لا يمكن التراجع وستُمحى كل محادثاتك وبياناتك.')) return;
    setBusy(true);
    setError('');
    try {
      await onDelete(password);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'تعذّر حذف الحساب الآن. أعد المحاولة.');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[65] flex items-center justify-center bg-black/60 p-4">
      <div className="max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto rounded-2xl border border-red-500/40 bg-[var(--bg-panel)] p-5 text-sm text-[var(--text-main)]">
        <div className="flex items-center justify-between border-b border-[var(--border-color)] pb-2">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-red-500">
            <Icon icon="trash" className="h-4 w-4" /> حذف الحساب نهائياً
          </h2>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon="x" className="h-4 w-4" />
          </button>
        </div>
        <p className="text-xs leading-relaxed text-[var(--text-muted)]">
          سيُحذف حسابك وجميع بياناته المرتبطة (المحادثات السحابية، المهام، الاشتراكات، البلاغات) نهائياً من الخادم ومن هذا الجهاز. لا يمكن استرجاع الحساب بعد الحذف.
        </p>
        <div>
          <label className="mb-1 block text-xs text-[var(--text-muted)]">أعد إدخال كلمة المرور للتأكيد:</label>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-xs text-[var(--text-main)] focus:outline-none"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs text-[var(--text-muted)]">اكتب DELETE للتأكيد:</label>
          <input
            type="text"
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder="DELETE"
            dir="ltr"
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-left text-xs text-[var(--text-main)] focus:outline-none"
          />
        </div>
        {error && <p className="text-xs text-red-500 dark:text-red-300">{error}</p>}
        <div className="flex justify-end gap-2 border-t border-[var(--border-color)] pt-2">
          <button onClick={onClose} disabled={busy} className="rounded-lg bg-[var(--bg-elev)] px-3 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-main)]">إلغاء</button>
          <button
            onClick={() => void handleDelete()}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
          >
            {busy && <Icon icon="closeCircle" className="h-3.5 w-3.5 animate-spin" />} حذف نهائي
          </button>
        </div>
      </div>
    </div>
  );
}
