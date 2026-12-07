import React, { useState, useEffect, useRef } from 'react';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatSession {
  id: string;
  title: string;
  messages: Message[];
}

export function App() {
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

  const sendMessage = async (customText?: string) => {
    const textToSend = (customText ?? input).trim();
    if (!textToSend || loading) return;

    let sessionId = currentId;
    let updatedSessions = [...sessions];

    if (!sessionId) {
      sessionId = Date.now().toString();
      updatedSessions = [{ id: sessionId, title: textToSend.slice(0, 30), messages: [] }, ...updatedSessions];
      setCurrentId(sessionId);
    }

    const nextMessages: Message[] = [...messages, { role: 'user', content: textToSend }];
    updatedSessions = updatedSessions.map((s) =>
      s.id === sessionId ? { ...s, messages: [...nextMessages, { role: 'assistant', content: '' }] } : s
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
        for (const line of chunk.split('\n')) {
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
    <div dir="rtl" className={`flex h-screen ${darkMode ? 'bg-[#212121] text-gray-100' : 'bg-white text-gray-900'}`}>
      {sidebarOpen && (
        <aside className={`w-64 flex flex-col border-l ${darkMode ? 'bg-[#171717] border-gray-800' : 'bg-gray-50 border-gray-200'}`}>
          <div className="p-3">
            <button
              onClick={() => { setCurrentId(null); setInput(''); }}
              className="w-full px-3 py-2.5 rounded-lg border border-gray-700 hover:bg-gray-800 text-sm font-medium text-right"
            >
              + محادثة جديدة
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-2 space-y-1">
            {sessions.map((s) => (
              <div
                key={s.id}
                onClick={() => setCurrentId(s.id)}
                className={`flex items-center justify-between px-3 py-2 rounded-lg text-sm cursor-pointer ${
                  currentId === s.id ? 'bg-gray-800 text-white' : 'hover:bg-gray-800/50 text-gray-300'
                }`}
              >
                <span className="truncate">{s.title}</span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setSessions((prev) => prev.filter((item) => item.id !== s.id));
                    if (currentId === s.id) setCurrentId(null);
                  }}
                  className="text-xs text-red-400 px-1"
                >
                  ✕
                </button>
              </div>
            ))}
          </div>

          <div className="p-3 border-t border-gray-800">
            <button
              onClick={() => setDarkMode(!darkMode)}
              className="w-full py-2 px-3 rounded-lg text-xs bg-gray-800 hover:bg-gray-700"
            >
              {darkMode ? '☀️ الوضع النهاري' : '🌙 الوضع الليلي'}
            </button>
          </div>
        </aside>
      )}

      <main className="flex-1 flex flex-col h-full">
        <header className="h-14 flex items-center justify-between px-4 border-b border-gray-800">
          <div className="flex items-center gap-3">
            <button onClick={() => setSidebarOpen(!sidebarOpen)} className="p-2 rounded-lg hover:bg-gray-800">☰</button>
            <span className="font-bold text-lg">Velox AI</span>
          </div>
          <span className="text-xs px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-400">متصل • Gemini 3.5</span>
        </header>

        <div className="flex-1 overflow-y-auto px-4 py-6">
          <div className="max-w-3xl mx-auto space-y-6">
            {messages.length === 0 && (
              <div className="text-center mt-20 space-y-6">
                <h1 className="text-3xl font-bold">كيف يمكنني مساعدتك اليوم؟</h1>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-xl mx-auto">
                  {[
                    'لخّص لي نصاً طويلاً في نقاط واضحة',
                    'اكتب لي برومت احترافي لتوليد صورة سينمائية',
                    'ساعدني في صياغة رسالة عمل احترافية',
                    'أعطني أفكار مشاريع إبداعية جديدة',
                  ].map((item, i) => (
                    <button
                      key={i}
                      onClick={() => sendMessage(item)}
                      className="p-3.5 rounded-xl border border-gray-700 hover:bg-gray-800 text-sm text-right"
                    >
                      {item}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((m, idx) => (
              <div key={idx} className={`flex ${m.role === 'user' ? 'justify-start' : 'justify-end'}`}>
                <div className={`max-w-[85%] rounded-2xl px-4 py-3 whitespace-pre-wrap ${
                  m.role === 'user' ? 'bg-[#2f2f2f] text-white' : 'border border-gray-800 text-gray-100'
                }`}>
                  <div className="text-xs font-semibold mb-1 opacity-60">{m.role === 'user' ? 'أنت' : 'Velox AI'}</div>
                  <div>{m.content || (loading && idx === messages.length - 1 ? 'جارٍ الكتابة...' : '')}</div>
                  {m.role === 'assistant' && m.content && (
                    <div className="mt-2 pt-2 border-t border-gray-700/30 flex justify-end">
                      <button
                        onClick={() => {
                          navigator.clipboard.writeText(m.content);
                          setCopiedIdx(idx);
                          setTimeout(() => setCopiedIdx(null), 1500);
                        }}
                        className="text-xs opacity-70 hover:opacity-100"
                      >
                        {copiedIdx === idx ? '✓ تم النسخ' : '📋 نسخ الرد'}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
            <div ref={bottomRef} />
          </div>
        </div>

        <div className="p-4">
          <div className="max-w-3xl mx-auto flex items-end gap-2 rounded-2xl border border-gray-700 bg-[#2f2f2f] p-2">
            <textarea
              rows={1}
              value={input}
