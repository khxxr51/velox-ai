import React, { useState, useEffect, useRef } from 'react';
import { GoogleGenAI } from '@google/genai';
import { UserAccount, ChatSession, Message, UserSettings } from './types';
import { Sidebar } from './components/Sidebar';
import { SettingsModal } from './components/SettingsModal';

const STORAGE_KEY = 'velox_ai_accounts_v1';
const ACTIVE_USER_KEY = 'velox_ai_active_user_v1';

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
  const [isLoading, setIsLoading] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => { localStorage.setItem(STORAGE_KEY, JSON.stringify(accounts)); }, [accounts]);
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
      if (accounts.some((a) => a.name.toLowerCase() === cleanName.toLowerCase())) {
        return setAuthError('هذا الاسم مستخدم مسبقاً، اختر اسماً آخر أو سجّل الدخول');
      }
      const newUser: UserAccount = {
        id: Date.now().toString(),
        name: cleanName,
        password: passInput,
        createdAt: Date.now(),
        settings: { customInstructions: '', assistantTone: 'متوازن وودود', theme: 'dark', pinCode: '' },
        sessions: [],
      };
      setAccounts((prev) => [...prev, newUser]);
      setActiveUserId(newUser.id);
      setIsUnlocked(true);
    } else {
      const found = accounts.find((a) => a.name.toLowerCase() === cleanName.toLowerCase() && a.password === passInput);
      if (!found) return setAuthError('الاسم أو كلمة المرور غير صحيحة');
      setActiveUserId(found.id);
      setIsUnlocked(true);
    }
    setNameInput('');
    setPassInput('');
  };

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || isLoading || !currentUser) return;

    const userMsg: Message = { id: Date.now().toString(), role: 'user', content: trimmed, timestamp: Date.now() };
    setInput('');
    setIsLoading(true);

    let sessionId = activeSessionId;
    let historyForAI = [...displayedMessages, userMsg];

    if (isTempChat) {
      setTempMessages(historyForAI);
    } else if (!sessionId) {
      sessionId = Date.now().toString();
      const newSession: ChatSession = {
        id: sessionId,
        title: trimmed.slice(0, 36),
        messages: historyForAI,
        updatedAt: Date.now(),
      };
      setActiveSessionId(sessionId);
      updateCurrentUser((u) => ({ ...u, sessions: [newSession, ...u.sessions] }));
    } else {
      updateCurrentUser((u) => ({
        ...u,
        sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: historyForAI, updatedAt: Date.now() } : s)),
      }));
    }

    try {
      const apiKey = import.meta.env.VITE_GEMINI_API_KEY || import.meta.env.VITE_API_KEY || '';
      const ai = new GoogleGenAI({ apiKey });
      const sysPrompt = `أنت Velox AI، مساعد ذكي ومتطور. أسلوبك: ${currentUser.settings.assistantTone}. ${currentUser.settings.customInstructions ? `تعليمات المستخدم المخصصة: ${currentUser.settings.customInstructions}` : ''}`;

      const conversationText = historyForAI.slice(-10).map((m) => `${m.role === 'user' ? 'المستخدم' : 'المساعد'}: ${m.content}`).join('\n');
      const res = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: `${sysPrompt}\n\nسياق المحادثة:\n${conversationText}\n\nالمساعد:`,
      });

      const botMsg: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: res.text || 'لم أتمكن من توليد رد.', timestamp: Date.now() };

      if (isTempChat) {
        setTempMessages((prev) => [...prev, botMsg]);
      } else {
        updateCurrentUser((u) => ({
          ...u,
          sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, botMsg], updatedAt: Date.now() } : s)),
        }));
      }
    } catch (err: any) {
      const errMsg: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: `⚠️ خطأ: ${err?.message || 'تأكد من مفتاح API في Vercel'}`, timestamp: Date.now() };
      if (isTempChat) setTempMessages((prev) => [...prev, errMsg]);
      else updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, errMsg] } : s)) }));
    } finally {
      setIsLoading(false);
    }
  };
   if (!currentUser) {
    return (
      <div dir="rtl" className="min-h-screen bg-[#131314] text-gray-100 flex items-center justify-center p-4">
        <div className="bg-[#1e1f20] border border-gray-800 rounded-2xl w-full max-w-md p-6 space-y-5">
          <div className="text-center space-y-1">
            <h1 className="text-2xl font-bold text-emerald-400">Velox AI</h1>
            <p className="text-xs text-gray-400">{authMode === 'login' ? 'سجّل الدخول للوصول إلى محادثاتك وإعداداتك' : 'أنشئ حساباً جديداً لحفظ سجل محادثاتك'}</p>
          </div>
          <form onSubmit={handleAuth} className="space-y-3">
            <input type="text" placeholder="اسم المستخدم" value={nameInput} onChange={(e) => setNameInput(e.target.value)} className="w-full px-4 py-2.5 rounded-xl bg-[#131314] border border-gray-700 text-sm focus:outline-none focus:border-emerald-500" />
            <input type="password" placeholder="كلمة المرور" value={passInput} onChange={(e) => setPassInput(e.target.value)} className="w-full px-4 py-2.5 rounded-xl bg-[#131314] border border-gray-700 text-sm focus:outline-none focus:border-emerald-500" />
            {authError && <p className="text-xs text-red-400">{authError}</p>}
            <button type="submit" className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-medium text-sm transition">{authMode === 'login' ? 'دخول' : 'إنشاء الحساب'}</button>
          </form>
          {accounts.length > 0 && authMode === 'login' && (
            <div className="pt-2 border-t border-gray-800 space-y-1.5">
              <p className="text-xs text-gray-400">الحسابات المحفوظة على هذا الجهاز:</p>
              <div className="flex flex-wrap gap-2">
                {accounts.map((acc) => (
                  <button key={acc.id} onClick={() => { setNameInput(acc.name); setAuthError(''); }} className="text-xs px-3 py-1 rounded-lg bg-[#2b2c2f] hover:bg-gray-700">{acc.name}</button>
                ))}
              </div>
            </div>
          )}
          <button onClick={() => { setAuthMode(authMode === 'login' ? 'register' : 'login'); setAuthError(''); }} className="w-full text-center text-xs text-emerald-400 hover:underline">
            {authMode === 'login' ? 'ليس لديك حساب؟ أنشئ حساباً جديداً' : 'لديك حساب بالفعل؟ سجّل الدخول'}
          </button>
        </div>
      </div>
    );
  }

  if (currentUser.settings.pinCode && !isUnlocked) {
    return (
      <div dir="rtl" className="min-h-screen bg-[#131314] text-gray-100 flex items-center justify-center p-4">
        <div className="bg-[#1e1f20] border border-gray-800 rounded-2xl w-full max-w-sm p-6 text-center space-y-4">
          <h2 className="text-lg font-bold">🔒 الحساب مقفل برمز PIN</h2>
          <p className="text-xs text-gray-400">مرحباً {currentUser.name}، أدخل رمز PIN للمتابعة</p>
          <input type="password" maxLength={6} value={pinInput} onChange={(e) => setPinInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && pinInput === currentUser.settings.pinCode) { setIsUnlocked(true); setPinInput(''); } }} placeholder="••••" className="w-full text-center tracking-widest px-4 py-2.5 rounded-xl bg-[#131314] border border-gray-700 text-lg focus:outline-none" />
          <div className="flex gap-2">
            <button onClick={() => { if (pinInput === currentUser.settings.pinCode) { setIsUnlocked(true); setPinInput(''); } else alert('رمز PIN غير صحيح'); }} className="flex-1 py-2 rounded-xl bg-emerald-600 text-white text-sm">فتح</button>
            <button onClick={() => { setActiveUserId(null); setIsUnlocked(false); }} className="px-4 py-2 rounded-xl bg-gray-800 text-xs">خروج</button>
          </div>
        </div>
      </div>
    );
  }

  const isDark = currentUser.settings.theme === 'dark';

  return (
    <div dir="rtl" className={`flex h-screen ${isDark ? 'bg-[#131314] text-gray-100' : 'bg-white text-gray-900'}`}>
      <Sidebar
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        sessions={currentUser.sessions}
        activeSessionId={activeSessionId}
        onSelectSession={(id) => { setIsTempChat(false); setActiveSessionId(id); }}
        onNewChat={() => { setIsTempChat(false); setActiveSessionId(null); }}
        onTempChat={() => { setIsTempChat(true); setTempMessages([]); setActiveSessionId(null); }}
        isTempChat={isTempChat}
        onDeleteSession={(id) => { if (activeSessionId === id) setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: u.sessions.filter((s) => s.id !== id) })); }}
        onRenameSession={(id, title) => updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === id ? { ...s, title } : s)) }))}
        onTogglePin={(id) => updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === id ? { ...s, pinned: !s.pinned } : s)) }))}
        userName={currentUser.name}
        onOpenSettings={() => setSettingsOpen(true)}
        onLogout={() => { setActiveUserId(null); setIsUnlocked(false); setActiveSessionId(null); }}
        theme={currentUser.settings.theme}
      />

      <div className="flex-1 flex flex-col min-w-0">
        <header className={`flex items-center justify-between px-4 py-3 border-b ${isDark ? 'border-gray-800 bg-[#1e1f20]' : 'border-gray-200 bg-gray-50'}`}>
          <div className="flex items-center gap-3">
            <button onClick={() => setSidebarOpen(true)} className="md:hidden px-2.5 py-1 rounded-lg bg-gray-800 text-white text-sm">☰</button>
            <h1 className="font-bold text-base">Velox AI {isTempChat && <span className="text-xs text-amber-400 mr-2">(محادثة مؤقتة)</span>}</h1>
          </div>
          {currentUser.settings.pinCode && (
            <button onClick={() => setIsUnlocked(false)} className="text-xs px-3 py-1 rounded-lg bg-gray-800 text-gray-300 hover:bg-gray-700">🔒 قفل سريع</button>
          )}
        </header>

        <main className="flex-1 overflow-y-auto px-4 py-6">
          <div className="max-w-3xl mx-auto space-y-4">
            {displayedMessages.length === 0 && (
              <div className="text-center mt-24 space-y-2">
                <h2 className="text-2xl font-bold">أهلاً {currentUser.name} 👋</h2>
                <p className="text-xs text-gray-400">كيف يمكنني مساعدتك اليوم؟ جميع محادثاتك محفوظة في القائمة الجانبية.</p>
              </div>
            )}
            {displayedMessages.map((msg) => (
              <div key={msg.id} className={`flex flex-col ${msg.role === 'user' ? 'items-start' : 'items-end'}`}>
                <div className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap ${msg.role === 'user' ? (isDark ? 'bg-[#2b2c2f] text-white' : 'bg-emerald-600 text-white') : (isDark ? 'bg-[#1e1f20] border border-gray-800' : 'bg-gray-100 border border-gray-200')}`}>
                  {msg.content}
                </div>
              </div>
            ))}
            {isLoading && <div className="text-xs text-gray-400 animate-pulse">Velox AI يكتب...</div>}
            <div ref={endRef} />
          </div>
        </main>

        <footer className="p-4">
          <div className={`max-w-3xl mx-auto flex gap-2 border rounded-2xl px-4 py-2 ${isDark ? 'bg-[#1e1f20] border-gray-700' : 'bg-gray-50 border-gray-300'}`}>
            <input type="text" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleSend()} placeholder="اكتب رسالتك هنا..." className="flex-1 bg-transparent text-sm focus:outline-none" />
            <button onClick={handleSend} disabled={isLoading || !input.trim()} className="px-4 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-sm">إرسال</button>
          </div>
        </footer>
      </div>

      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        account={currentUser}
        onUpdateSettings={(settings: UserSettings) => updateCurrentUser((u) => ({ ...u, settings }))}
        onClearAllChats={() => { setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: [] })); }}
        onImportBackup={(imported) => updateCurrentUser((u) => ({ ...u, sessions: imported.sessions, settings: imported.settings || u.settings }))}
      />
    </div>
  );
}
