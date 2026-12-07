/// <reference types="vite/client" />
import React, { useState, useEffect, useRef } from 'react';
import { GoogleGenAI } from '@google/genai';

interface Message { id: string; role: 'user' | 'assistant'; content: string; image?: string; fileName?: string; timestamp: number; }
interface ChatSession { id: string; title: string; messages: Message[]; updatedAt: number; pinned?: boolean; }
interface UserSettings { customInstructions: string; assistantTone: string; theme: 'dark' | 'light'; pinCode: string; }
interface UserAccount { id: string; name: string; password: string; settings: UserSettings; sessions: ChatSession[]; }

const STORAGE_KEY = 'velox_ai_accounts_v2';
const ACTIVE_USER_KEY = 'velox_ai_active_user_v2';

export default function App() {
  const [accounts, setAccounts] = useState<UserAccount[]>(() => {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); } catch { return []; }
  });
  const [activeUserId, setActiveUserId] = useState<string | null>(() => localStorage.getItem(ACTIVE_USER_KEY));
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [nameInput, setNameInput] = useState('');
  const [passInput, setPassInput] = useState('');
  const [authError, setAuthError] = useState('');

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isTempChat, setIsTempChat] = useState(false);
  const [tempMessages, setTempMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [attachment, setAttachment] = useState<{ dataUrl: string; base64: string; mimeType: string; name: string; isPdf: boolean } | null>(null);
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(accounts)); } catch {} }, [accounts]);
  useEffect(() => {
    if (activeUserId) localStorage.setItem(ACTIVE_USER_KEY, activeUserId);
    else localStorage.removeItem(ACTIVE_USER_KEY);
  }, [activeUserId]);

  const currentUser = accounts.find((a) => a.id === activeUserId) || null;
  const activeSession = currentUser?.sessions.find((s) => s.id === activeSessionId) || null;
  const displayedMessages = isTempChat ? tempMessages : activeSession?.messages || [];

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [displayedMessages, isLoading]);

  const updateCurrentUser = (updater: (user: UserAccount) => UserAccount) => {
    if (!currentUser) return;
    setAccounts((prev) => prev.map((acc) => (acc.id === currentUser.id ? updater(acc) : acc)));
  };

  const handleAuth = (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    const cleanName = nameInput.trim();
    if (!cleanName || !passInput.trim()) return setAuthError('يرجى إدخال الاسم وكلمة المرور');
    if (authMode === 'register') {
      if (accounts.some((a) => a.name.toLowerCase() === cleanName.toLowerCase())) return setAuthError('الاسم مستخدم مسبقاً');
      const newUser: UserAccount = {
        id: Date.now().toString(), name: cleanName, password: passInput,
        settings: { customInstructions: '', assistantTone: 'متوازن وودود', theme: 'dark', pinCode: '' },
        sessions: [],
      };
      setAccounts((prev) => [...prev, newUser]);
      setActiveUserId(newUser.id);
      setIsUnlocked(true);
    } else {
      const found = accounts.find((a) => a.name.toLowerCase() === cleanName.toLowerCase() && a.password === passInput);
      if (!found) return setAuthError('بيانات الدخول غير صحيحة');
      setActiveUserId(found.id);
      setIsUnlocked(true);
    }
    setNameInput(''); setPassInput('');
  };

  const applyAttachmentFromFile = (file: File) => {
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    const isImage = file.type.startsWith('image/');
    if (!isPdf && !isImage) return;
    if (file.size > 15 * 1024 * 1024) {
      alert('حجم الملف كبير. الحد الأقصى 15 ميجابايت.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const base64 = dataUrl.split(',')[1] || '';
      if (!base64) return;
      setAttachment({ dataUrl, base64, mimeType: isPdf ? 'application/pdf' : file.type, name: file.name || 'screenshot.png', isPdf });
    };
    reader.readAsDataURL(file);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    applyAttachmentFromFile(file);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const item = Array.from(e.clipboardData.items).find((it) => it.kind === 'file' && it.type.startsWith('image/'));
    const pasted = item?.getAsFile();
    if (!pasted) return;
    e.preventDefault();
    const ext = (pasted.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const named = pasted.name ? pasted : new File([pasted], `screenshot-${Date.now()}.${ext}`, { type: pasted.type });
    applyAttachmentFromFile(named);
  };

  const handleSend = async () => {
    const trimmed = input.trim();
    const currentAttachment = attachment;
    if ((!trimmed && !currentAttachment) || isLoading || !currentUser) return;
    const question = trimmed || 'حلّل هذا الملف من فضلك.';
    const userMsg: Message = {
      id: Date.now().toString(),
      role: 'user',
      content: question,
      image: currentAttachment && !currentAttachment.isPdf ? currentAttachment.dataUrl : undefined,
      fileName: currentAttachment?.isPdf ? currentAttachment.name : undefined,
      timestamp: Date.now(),
    };
    setInput(''); setAttachment(null); setIsLoading(true);
    let sessionId = activeSessionId;
    const historyForAI = [...displayedMessages, userMsg];

    if (isTempChat) setTempMessages(historyForAI);
    else if (!sessionId) {
      sessionId = Date.now().toString();
      setActiveSessionId(sessionId);
      updateCurrentUser((u) => ({ ...u, sessions: [{ id: sessionId!, title: (trimmed || currentAttachment?.name || 'محادثة جديدة').slice(0, 35), messages: historyForAI, updatedAt: Date.now() }, ...u.sessions] }));
    } else {
      updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: historyForAI, updatedAt: Date.now() } : s)) }));
    }

    try {
      const apiKey = import.meta.env.VITE_GEMINI_API_KEY || import.meta.env.VITE_API_KEY || '';
      let botMsg: Message;
      const ai = new GoogleGenAI({ apiKey });
      const sys = `أنت Velox AI. أسلوبك: ${currentUser.settings.assistantTone}. ${currentUser.settings.customInstructions}. أجب دائماً باللغة العربية.`;
      const context = historyForAI.slice(-10).map((m) => `${m.role === 'user' ? 'المستخدم' : 'المساعد'}: ${m.content}`).join('\n');

      if (currentAttachment) {
        const res = await ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: [
            { text: `${sys}\n\nسياق المحادثة:\n${context}\n\nالمستخدم أرفق الملف «${currentAttachment.name}». اقرأ محتواه وحلّله وأجب عن سؤاله بالعربية. المساعد:` },
            { inlineData: { mimeType: currentAttachment.mimeType, data: currentAttachment.base64 } },
          ],
        });
        botMsg = { id: (Date.now() + 1).toString(), role: 'assistant', content: res.text || 'لا يوجد رد.', timestamp: Date.now() };
      } else {
        const res = await ai.models.generateContent({ model: 'gemini-3.5-flash-lite', contents: `${sys}\n\n${context}\n\nالمساعد:` });
        botMsg = { id: (Date.now() + 1).toString(), role: 'assistant', content: res.text || 'لا يوجد رد.', timestamp: Date.now() };
      }

      if (isTempChat) setTempMessages((p) => [...p, botMsg]);
      else updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, botMsg], updatedAt: Date.now() } : s)) }));
    } catch (err: any) {
      const errMsg: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: `⚠️ خطأ: ${err?.message || 'حاول مرة أخرى'}`, timestamp: Date.now() };
      if (isTempChat) setTempMessages((p) => [...p, errMsg]);
      else updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, errMsg], updatedAt: Date.now() } : s)) }));
    } finally { setIsLoading(false); }
  };
  if (!currentUser) {
    return (
      <div dir="rtl" className="min-h-screen bg-[#131314] text-gray-100 flex items-center justify-center p-4">
        <div className="bg-[#1e1f20] border border-gray-800 rounded-2xl w-full max-w-md p-6 space-y-4">
          <h1 className="text-2xl font-bold text-center text-emerald-400">Velox AI</h1>
          <form onSubmit={handleAuth} className="space-y-3">
            <input type="text" placeholder="اسم المستخدم" value={nameInput} onChange={(e) => setNameInput(e.target.value)} className="w-full px-4 py-2.5 rounded-xl bg-[#131314] border border-gray-700 text-sm" />
            <input type="password" placeholder="كلمة المرور" value={passInput} onChange={(e) => setPassInput(e.target.value)} className="w-full px-4 py-2.5 rounded-xl bg-[#131314] border border-gray-700 text-sm" />
            {authError && <p className="text-xs text-red-400">{authError}</p>}
            <button type="submit" className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-medium">{authMode === 'login' ? 'تسجيل الدخول' : 'إنشاء حساب جديد'}</button>
          </form>
          {accounts.length > 0 && authMode === 'login' && (
            <div className="flex flex-wrap gap-2 pt-2 border-t border-gray-800">
              {accounts.map((acc) => (<button key={acc.id} onClick={() => setNameInput(acc.name)} className="text-xs px-3 py-1 rounded-lg bg-[#2b2c2f]">{acc.name}</button>))}
            </div>
          )}
          <button onClick={() => { setAuthMode(authMode === 'login' ? 'register' : 'login'); setAuthError(''); }} className="w-full text-center text-xs text-emerald-400">
            {authMode === 'login' ? 'إنشاء حساب جديد' : 'العودة لتسجيل الدخول'}
          </button>
        </div>
      </div>
    );
  }

  if (currentUser.settings.pinCode && !isUnlocked) {
    return (
      <div dir="rtl" className="min-h-screen bg-[#131314] text-gray-100 flex items-center justify-center p-4">
        <div className="bg-[#1e1f20] border border-gray-800 rounded-2xl w-full max-w-sm p-6 text-center space-y-4">
          <h2 className="text-lg font-bold">🔒 أدخل رمز PIN</h2>
          <input type="password" maxLength={6} value={pinInput} onChange={(e) => setPinInput(e.target.value)} className="w-full text-center px-4 py-2 rounded-xl bg-[#131314] border border-gray-700" />
          <div className="flex gap-2">
            <button onClick={() => pinInput === currentUser.settings.pinCode ? setIsUnlocked(true) : alert('خطأ')} className="flex-1 py-2 rounded-xl bg-emerald-600 text-sm">فتح</button>
            <button onClick={() => setActiveUserId(null)} className="px-4 py-2 rounded-xl bg-gray-800 text-xs">خروج</button>
          </div>
        </div>
      </div>
    );
  }

  const isDark = currentUser.settings.theme === 'dark';
  const filteredSessions = currentUser.sessions.filter((s) => s.title.toLowerCase().includes(search.toLowerCase())).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt);

  return (
    <div dir="rtl" className={`flex h-screen ${isDark ? 'bg-[#131314] text-gray-100' : 'bg-white text-gray-900'}`}>
      <aside className={`fixed md:static inset-y-0 right-0 z-40 w-72 flex flex-col border-l transition-transform ${sidebarOpen ? 'translate-x-0' : 'translate-x-full md:translate-x-0'} ${isDark ? 'bg-[#171717] border-gray-800' : 'bg-gray-50 border-gray-200'}`}>
        <div className="p-3 space-y-2 border-b border-gray-800/40">
          <div className="flex gap-2">
            <button onClick={() => { setIsTempChat(false); setActiveSessionId(null); setSidebarOpen(false); }} className="flex-1 py-2 rounded-xl bg-emerald-600 text-white text-xs font-medium">+ محادثة جديدة</button>
            <button onClick={() => { setIsTempChat(true); setTempMessages([]); setSidebarOpen(false); }} className="px-3 py-2 rounded-xl border border-gray-700 text-xs">مؤقتة</button>
          </div>
          <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="بحث في السجل..." className={`w-full px-3 py-1.5 rounded-lg text-xs border ${isDark ? 'bg-[#212121] border-gray-700' : 'bg-white border-gray-300'}`} />
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {filteredSessions.map((s) => (
            <div key={s.id} onClick={() => { setIsTempChat(false); setActiveSessionId(s.id); setSidebarOpen(false); }} className={`flex items-center justify-between px-3 py-2 rounded-xl cursor-pointer text-xs ${activeSessionId === s.id && !isTempChat ? 'bg-emerald-600/20 text-emerald-400' : 'hover:bg-gray-800/50'}`}>
              <span className="truncate flex-1">{s.pinned ? '📌 ' : ''}{s.title}</span>
              <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
                <button onClick={() => updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((x) => (x.id === s.id ? { ...x, pinned: !x.pinned } : x)) }))}>📌</button>
                <button onClick={() => { if (activeSessionId === s.id) setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: u.sessions.filter((x) => x.id !== s.id) })); }}>🗑️</button>
              </div>
            </div>
          ))}
        </div>
        <div className="p-3 border-t border-gray-800/40 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-bold">👤 {currentUser.name}</span>
            <button onClick={() => setSettingsOpen(true)} className="px-2.5 py-1 rounded-lg bg-gray-800 text-white">⚙️ الإعدادات</button>
          </div>
          <button onClick={() => { setActiveUserId(null); setIsUnlocked(false); }} className="w-full py-1.5 rounded-lg text-red-400 hover:bg-red-500/10">تسجيل الخروج</button>
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        <header className={`flex items-center justify-between px-4 py-3 border-b ${isDark ? 'border-gray-800 bg-[#1e1f20]' : 'border-gray-200 bg-gray-50'}`}>
          <div className="flex items-center gap-2">
            <button onClick={() => setSidebarOpen(!sidebarOpen)} className="md:hidden px-2.5 py-1 rounded-lg bg-gray-800 text-white">☰</button>
            <h1 className="font-bold">Velox AI {isTempChat && <span className="text-xs text-amber-400">(مؤقتة)</span>}</h1>
          </div>
          {currentUser.settings.pinCode && <button onClick={() => setIsUnlocked(false)} className="text-xs px-3 py-1 rounded-lg bg-gray-800 text-white">🔒 قفل</button>}
        </header>
        <main className="flex-1 overflow-y-auto p-4">
          <div className="max-w-3xl mx-auto space-y-4">
            {displayedMessages.length === 0 && <div className="text-center mt-24 text-gray-400 text-sm">أهلاً {currentUser.name} 👋 ابدأ محادثتك أو أرفق صورة/PDF للتحليل</div>}
            {displayedMessages.map((m) => (
              <div key={m.id} className={`flex flex-col ${m.role === 'user' ? 'items-start' : 'items-end'}`}>
                <div className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm whitespace-pre-wrap ${m.role === 'user' ? 'bg-emerald-600 text-white' : isDark ? 'bg-[#1e1f20] border border-gray-800' : 'bg-gray-100'}`}>
                  <p>{m.content}</p>
                  {m.image && (
                    <img src={m.image} alt={m.fileName || 'مرفق'} className="mt-2 rounded-xl max-w-full max-h-72 object-contain border border-white/20" />
                  )}
                  {m.fileName && (
                    <div className={`mt-2 inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg ${m.role === 'user' ? 'bg-black/20' : 'bg-black/10'}`}>📄 {m.fileName}</div>
                  )}
                </div>
              </div>
            ))}
            {isLoading && <div className="text-xs text-gray-400">جاري المعالجة...</div>}
            <div ref={endRef} />
          </div>
        </main>
        <footer className="p-4">
          <div className="max-w-3xl mx-auto">
            {attachment && (
              <div className="flex items-center gap-2 mb-2">
                {attachment.isPdf ? (
                  <div className="flex items-center gap-1.5 text-xs px-3 py-2 rounded-xl bg-[#2b2c2f] text-gray-200 border border-gray-700">📄 {attachment.name}</div>
                ) : (
                  <img src={attachment.dataUrl} alt="معاينة المرفق" className="h-16 w-16 object-cover rounded-xl border border-gray-700" />
                )}
                <button onClick={() => setAttachment(null)} title="إلغاء المرفق" className="w-7 h-7 rounded-full bg-gray-800 hover:bg-gray-700 text-gray-300 text-xs">✕</button>
              </div>
            )}
            <div className={`flex items-center gap-2 border rounded-2xl px-3 py-2 ${isDark ? 'bg-[#1e1f20] border-gray-700' : 'bg-gray-50 border-gray-300'}`}>
              <button onClick={() => fileInputRef.current?.click()} title="إرفاق صورة أو PDF" className="text-lg leading-none px-1 text-gray-400 hover:text-emerald-400">📎</button>
              <input ref={fileInputRef} type="file" accept="image/*,application/pdf" onChange={handleFileSelect} className="hidden" />
              <input type="text" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleSend()} onPaste={handlePaste} placeholder="اكتب رسالتك أو أرفق صورة/PDF للتحليل..." className="flex-1 bg-transparent text-sm focus:outline-none px-1" />
              <button onClick={handleSend} disabled={isLoading || (!input.trim() && !attachment)} className="px-4 py-1.5 rounded-xl bg-emerald-600 text-white text-sm">إرسال</button>
            </div>
          </div>
        </footer>
      </div>

      {settingsOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="bg-[#1e1f20] border border-gray-700 text-gray-100 rounded-2xl w-full max-w-md p-5 space-y-3 text-xs">
            <div className="flex justify-between items-center border-b border-gray-800 pb-2">
              <h2 className="text-base font-bold">⚙️ الإعدادات والأمان</h2>
              <button onClick={() => setSettingsOpen(false)}>✕</button>
            </div>
            <div>
              <label className="block text-gray-400 mb-1">التعليمات المخصصة:</label>
              <textarea rows={2} value={currentUser.settings.customInstructions} onChange={(e) => updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, customInstructions: e.target.value } }))} className="w-full p-2 rounded-lg bg-[#131314] border border-gray-700" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-gray-400 mb-1">المظهر:</label>
                <select value={currentUser.settings.theme} onChange={(e) => updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, theme: e.target.value as 'dark' | 'light' } }))} className="w-full p-2 rounded-lg bg-[#131314] border border-gray-700">
  <option value="dark">داكن</option><option value="light">فاتح</option>
                </select>
              </div>
              <div>
                <label className="block text-gray-400 mb-1">رمز قفل PIN:</label>
                <input type="password" maxLength={6} value={currentUser.settings.pinCode} onChange={(e) => updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, pinCode: e.target.value } }))} placeholder="اختياري" className="w-full p-2 rounded-lg bg-[#131314] border border-gray-700" />
              </div>
            </div>
            <div className="flex gap-2 pt-2 border-t border-gray-800">
              <button onClick={() => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(currentUser)])); a.download = 'velox-backup.json'; a.click(); }} className="px-3 py-1.5 rounded-lg bg-blue-600/20 text-blue-400">تصدير نسخة</button>
              <button onClick={() => { if (confirm('حذف كل السجل؟')) { setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: [] })); } }} className="px-3 py-1.5 rounded-lg bg-red-600/20 text-red-400">حذف السجل</button>
              <button onClick={() => setSettingsOpen(false)} className="mr-auto px-4 py-1.5 rounded-lg bg-emerald-600 text-white">تم</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}