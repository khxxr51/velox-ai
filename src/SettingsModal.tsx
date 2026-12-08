import React, { useState } from 'react';
import { UserAccount, UserSettings } from './types';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  account: UserAccount;
  onUpdateSettings: (settings: UserSettings) => void;
  onClearAllChats: () => void;
  onImportBackup: (data: UserAccount) => void;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  isOpen, onClose, account, onUpdateSettings, onClearAllChats, onImportBackup,
}) => {
  const [customInstructions, setCustomInstructions] = useState(account.settings.customInstructions);
  const [assistantTone, setAssistantTone] = useState(account.settings.assistantTone);
  const [theme, setTheme] = useState<'dark' | 'midnight' | 'light'>(account.settings.theme);
  const [pinCode, setPinCode] = useState(account.settings.pinCode);

  if (!isOpen) return null;

  const handleSave = () => {
    onUpdateSettings({ customInstructions, assistantTone, theme, pinCode });
    onClose();
  };

  const handleExport = () => {
    const blob = new Blob([JSON.stringify(account, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `velox-backup-${account.name}.json`;
    a.click();
  };

  const handleFileImport = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(reader.result as string);
        if (parsed && parsed.sessions) {
          onImportBackup(parsed);
          alert('تم استيراد المحادثات والإعدادات بنجاح!');
          onClose();
        }
      } catch {
        alert('ملف النسخة الاحتياطية غير صالح.');
      }
    };
    reader.readAsText(file);
  };
   return (
    <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
      <div className="bg-[#1e1f20] border border-gray-700 text-gray-100 rounded-2xl w-full max-w-lg p-6 space-y-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between border-b border-gray-800 pb-3">
          <h2 className="text-lg font-bold">⚙️ إعدادات الحساب والأمان</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-white text-xl">✕</button>
        </div>

        <div className="space-y-3 text-sm">
          <div>
            <label className="block text-xs text-gray-400 mb-1">التعليمات المخصصة (كيف تريد أن يرد عليك الذكاء الاصطناعي دائماً؟)</label>
            <textarea rows={3} value={customInstructions} onChange={(e) => setCustomInstructions(e.target.value)} placeholder="مثال: أجب دائماً باختصار وباللغة العربية الفصحى، واشرح الأكواد ببساطة..." className="w-full p-2.5 rounded-xl bg-[#131314] border border-gray-700 text-xs focus:outline-none focus:border-emerald-500" />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-gray-400 mb-1">أسلوب المساعد</label>
              <select value={assistantTone} onChange={(e) => setAssistantTone(e.target.value)} className="w-full p-2 rounded-xl bg-[#131314] border border-gray-700 text-xs">
                <option value="متوازن وودود">متوازن وودود</option>
                <option value="احترافي ومباشر">احترافي ومباشر</option>
                <option value="إبداعي ومفصل">إبداعي ومفصل</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-gray-400 mb-1">مظهر التطبيق</label>
              <select value={theme} onChange={(e) => setTheme(e.target.value as 'dark' | 'midnight' | 'light')} className="w-full p-2 rounded-xl bg-[#131314] border border-gray-700 text-xs">
                <option value="dark">الوضع الداكن الكلاسيكي (ChatGPT Dark)</option>
                <option value="midnight">الأزرق الليلي العميق (Midnight Blue)</option>
                <option value="light">الوضع النهاري الفاتح (Clean Light)</option>
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs text-gray-400 mb-1">رمز قفل الحساب السريع (PIN - اتركه فارغاً لإلغائه)</label>
            <input type="password" maxLength={6} value={pinCode} onChange={(e) => setPinCode(e.target.value)} placeholder="أدخل 4 إلى 6 أرقام لحماية جلستك" className="w-full p-2 rounded-xl bg-[#131314] border border-gray-700 text-xs focus:outline-none" />
          </div>

          <div className="pt-2 border-t border-gray-800 space-y-2">
            <p className="text-xs text-gray-400">النسخ الاحتياطي والبيانات:</p>
            <div className="flex flex-wrap gap-2">
              <button onClick={handleExport} className="px-3 py-1.5 rounded-lg bg-blue-600/20 text-blue-400 border border-blue-500/40 text-xs hover:bg-blue-600/30">📥 تصدير نسخة احتياطية</button>
              <label className="px-3 py-1.5 rounded-lg bg-emerald-600/20 text-emerald-400 border border-emerald-500/40 text-xs hover:bg-emerald-600/30 cursor-pointer">
                📤 استيراد نسخة
                <input type="file" accept=".json" onChange={handleFileImport} className="hidden" />
              </label>
              <button onClick={() => { if (confirm('هل أنت متأكد من حذف جميع المحادثات؟')) onClearAllChats(); }} className="px-3 py-1.5 rounded-lg bg-red-600/20 text-red-400 border border-red-500/40 text-xs hover:bg-red-600/30">🗑️ حذف السجل بالكامل</button>
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-3 border-t border-gray-800">
          <button onClick={onClose} className="px-4 py-2 rounded-xl bg-gray-800 text-xs">إلغاء</button>
          <button onClick={handleSave} className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium">حفظ الإعدادات</button>
        </div>
      </div>
    </div>
  );
};
