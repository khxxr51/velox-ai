tsx
import React, { useState, useEffect, useRef } from 'react';
import { GoogleGenAI } from '@google/genai';

interface Message { id: string; role: 'user' | 'assistant'; content: string; }
interface ChatSession { id: string; title: string; messages: Message[]; updatedAt: number; pinned?: boolean; }
interface UserSettings { customInstructions: string; assistantTone: string; theme: 'dark' | 'light'; pinCode: string; }
interface UserAccount { id: string; name: string; password: string; settings: UserSettings; sessions: ChatSession[]; }

const STORAGE_KEY = 'velox_ai_accounts_v3';
const ACTIVE_USER_KEY = 'velox_ai_active_user_v3';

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
  const [search, setSearch] = useState('');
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

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || isLoading || !currentUser) return;
    const userMsg: Message = { id: Date.now().toString(), role: 'user', content: trimmed };
    setInput(''); setIsLoading(true);
    let sessionId = activeSessionId;
    const historyForAI = [...displayedMessages, userMsg];

    if (isTempChat) setTempMessages(historyForAI);
    else if (!sessionId) {
      sessionId = Date.now().toString();
      setActiveSessionId(sessionId);
      updateCurrentUser((u) => ({ ...u, sessions: [{ id: sessionId!, title: trimmed.slice(0, 35), messages: historyForAI, updatedAt: Date.now() }, ...u.sessions] }));
    } else {
      updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: historyForAI, updatedAt: Date.now() } : s)) }));
    }

    try {
      const apiKey = import.meta.env.VITE_GEMINI_API_KEY || import.meta.env.VITE_API_KEY || '';
      const ai = new GoogleGenAI({ apiKey });
      const sys = `أنت Velox AI. أسلوبك: ${currentUser.settings.assistantTone}. ${currentUser.settings.customInstructions}`;
      const context = historyForAI.slice(-10).map((m) => `${m.role === 'user' ? 'المستخدم' : 'المساعد'}: ${m.content}`).join('\n');
      const res = await ai.models.generateContent({ model: 'gemini-3.5-flash-lite', contents: `${sys}\n\n${context}\n\nالمساعد:` });
      const botMsg: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: res.text || 'لا يوجد رد.' };
      if (isTempChat) setTempMessages((p) => [...p, botMsg]);
      else updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, botMsg], updatedAt: Date.now() } : s)) }));
    } catch (err: any) {
      const errMsg: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: `⚠️ خطأ: ${err?.message || 'تحقق من المفتاح'}` };
      if (isTempChat) setTempMessages((p) => [...p, errMsg]);
      else updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, errMsg] } : s)) }));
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
