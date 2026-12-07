import React, { useState, useEffect, useRef } from 'react';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatSession {
  id: string;
  title: string;
  messages: Message[];
  updatedAt: number;
}

export default function App() {
  const [sessions, setSessions] = useState<ChatSession[]>(() => {
    try {
      const saved = localStorage.getItem('velox_chats');
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [darkMode, setDarkMode] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    localStorage.setItem('velox_chats', JSON.stringify(sessions));
  }, [sessions]);

  const currentSession = sessions.find((s) => s.id === currentId) || null;
  const messages = currentSession ? currentSession.messages : [];

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, loading]);

  const startNewChat = () => {
    setCurrentId(null);
    setInput('');
  };

  const deleteChat = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setSessions((prev) => prev.filter((s) => s.id !== id));
    if (currentId === id) setCurrentId(null);
  };

  const copyText = (text: string, idx: number) => {
    navigator.clipboard.writeText(text);
    setCopiedIdx(idx);
    setTimeout(() => setCopiedIdx(null), 1500);
  };

  const sendMessage = async (customText?: string) => {
    const textToSend = (customText ?? input).trim();
    if (!textToSend || loading) return;

    let sessionId = currentId;
    let updatedSessions = [...sessions];

    if (!sessionId) {
      sessionId = Date.now().toString();
      const newSession: ChatSession = {
        id: sessionId,
        title: textToSend.slice(0, 32) + (textToSend.length > 32 ? '...' : ''),
        messages: [],
        updatedAt: Date.now(),
      };
      updatedSessions = [newSession, ...updatedSessions];
      setCurrentId(sessionId);
    }

    const userMsg: Message = { role: 'user', content: textToSend };
    const nextMessages = [...messages, userMsg];

    updatedSessions = updatedSessions.map((s) =>
      s.id === sessionId ? { ...s, messages: [...nextMessages, { role: 'assistant', content: '' }], updatedAt: Date.now() } : s
    );
    setSessions(updatedSessions);
    setInput('');
    setLoading(true);

    try {
      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: nextMessages,
          systemInstruction: 'أنت مساعد ذكي اسمك Velox AI، تتحدث بلباقة ووضوح وتساعد المستخدم في الكتابة والبرمجة والأفكار.',
        }),
      });

      if (!res.ok || !res.body) throw new Error('تعذر الاتصال بالخادم');

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let assistantReply = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        const lines = chunk.split('\n');
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const dataStr = line.replace('data: ', '').trim();
            if (dataStr === '[DONE]') break;
            try {
              const parsed = JSON.parse(dataStr);
              if (parsed.text) {
                assistantReply += parsed.text;
                setSessions((prev) =>
                  prev.map((s) => {
                    if (s.id !== sessionId) return s;
                    const msgs = [...s.messages];
                    msgs[msgs.length - 1] = { role: 'assistant', content: assistantReply };
                    return { ...s, messages: msgs };
                  })
                );
              }
            } catch {}
          }
        }
      }
    } catch (err: any) {
      setSessions((prev) =>
        prev.map((s) => {
          if (s.id !== sessionId) return s;
          const msgs = [...s.messages];
          msgs[msgs.length - 1] = { role: 'assistant', content: `⚠️ حدث خطأ: ${err.message}` };
          return { ...s, messages: msgs };
        })
      );
    } finally {
      setLoading(false);
    }
  };

  return (
    <div dir="rtl" className={`flex h-screen ${darkMode ? 'bg-[#212121] text-gray-100' : 'bg-white text-gray-900'} font-sans`}>
      {/* القائمة الجانبية */}
      {sidebarOpen && (
        <aside className={`w-64 flex-shrink-0 flex flex-col border-l ${darkMode ? 'bg-[#171717] border-gray-800' : 'bg-gray-50 border-gray-200'}`}>
          <div className="p-3">
            <button
              onClick={startNewChat}
              className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg border text-sm font-medium transition ${
                darkMode ? 'border-gray-700 hover:bg-gray-800' : 'border-gray-300 hover:bg-gray-200'
              }`}
            >
              <span>+ محادثة جديدة</span>
              <span className="text-xs opacity-60">Velox</span>
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-2 space-y-1">
            {sessions.map((s) => (
              <div
                key={s.id}
                onClick={() => setCurrentId(s.id)}
                className={`group flex items-center justify-between px-3 py-2 rounded-lg text-sm cursor-pointer transition ${
                  currentId === s.id
                    ? darkMode ? 'bg-gray-800 text-white' : 'bg-gray-200 text-black'
                    : darkMode ? 'hover:bg-gray-800/50 text-gray-300' : 'hover:bg-gray-100 text-gray-700'
                }`}
              >
                <span className="truncate">{s.title}</span>
                <button
                  onClick={(e) => deleteChat(s.id, e)}
                  className="opacity-0 group-hover:opacity-100 text-xs text-red-400 hover:text-red-500 px-1"
                  title="حذف"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>

          <div className={`p-3 border-t ${darkMode ? 'border-gray-800' : 'border-gray-200'}`}>
            <button
              onClick={() => setDarkMode(!darkMode)}
              className={`w-full py-2 px-3 rounded-lg text-xs font-medium text-center transition ${
                darkMode ? 'bg-gray-800 hover:bg-gray-700' : 'bg-gray-200 hover:bg-gray-300'
              }`}
            >
              {darkMode ? '☀️ التبديل للوضع النهاري' : '🌙 التبديل للوضع الليلي'}
            </button>
          </div>
        </aside>
      )}

      {/* مساحة المحادثة الرئيسية */}
      <main className="flex-1 flex flex-col h-full overflow-hidden">
        {/* الشريط العلوي */}
        <header className={`h-14 flex items-center justify-between px-4 border-b ${darkMode ? 'border-gray-800' : 'border-gray-200'}`}>
          <div className="flex items-center gap-3">
            <button
              onClick={() => setSidebarOpen(!sidebarOpen)}
              className={`p-2 rounded-lg ${darkMode ? 'hover:bg-gray-800' : 'hover:bg-gray-100'}`}
              title="إظهار/إخفاء القائمة"
            >
              ☰
            </button>
            <span className="font-bold text-lg tracking-wide">Velox AI</span>
          </div>
          <span className="text-xs px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-400 font-medium">
            متصل • Gemini 3.5
          </span>
        </header>

        {/* الرسائل */}
        <div className="flex-1 overflow-y-auto px-4 py-6">
          <div className="max-w-3xl mx-auto space-y-6">
            {messages.length === 0 ? (
              <div className="text-center mt-20 space-y-6">
                <h1 className="text-3xl font-bold">كيف يمكنني مساعدتك اليوم؟</h1>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-xl mx-auto text-right">
                  {[
                    'لخّص لي نصاً طويلاً في نقاط واضحة',
                    'اكتب لي برومت احترافي لتوليد صورة سينمائية',
                    'ساعدني في صياغة رسالة عمل احترافية',
                    'أعطني أفكار مشاريع إبداعية جديدة',
                  ].map((suggestion, i) => (
                    <button
                      key={i}
                      onClick={() => sendMessage(suggestion)}
                      className={`p-3.5 rounded-xl border text-sm transition text-right ${
                        darkMode ? 'border-gray-700 hover:bg-gray-800' : 'border-gray-200 hover:bg-gray-50'
                      }`}
                    >
                      {suggestion}
                    </button>
                  ))}
                </div>
