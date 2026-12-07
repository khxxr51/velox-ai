import React, { useState, useEffect, useRef } from 'react';

interface Attachment {
  name: string;
  mimeType: string;
  data: string;
  previewUrl?: string;
}

interface Message {
  role: 'user' | 'assistant';
  content: string;
  image?: string;
  attachmentName?: string;
}

interface ChatSession {
  id: string;
  title: string;
  messages: Message[];
}

function FormattedText({ text }: { text: string }) {
  const parts = text.split(/(```[\s\(\S\)]*?```)/g);
  return (
    <div className="space-y-2 leading-relaxed">
      {parts.map((part, i) => {
        if (part.startsWith('```') && part.endsWith('```')) {
          const codeContent = part.replace(/^```[a-zA-Z]*\n?/, '').replace(/```$/, '');
          return (
            <div key={i} dir="ltr" className="my-2 rounded-xl bg-black/50 border border-gray-700 overflow-hidden text-left">
              <div className="flex justify-between items-center px-3 py-1.5 bg-gray-800/80 text-xs text-gray-300">
                <span>Code</span>
                <button onClick={() => navigator.clipboard.writeText(codeContent)} className="hover:text-white transition">
                  📋 نسخ الكود
                </button>
              </div>
              <pre className="p-3 text-xs overflow-x-auto text-emerald-300 font-mono">{codeContent}</pre>
            </div>
          );
        }
        const lines = part.split('\n');
        return (
          <div key={i} className="space-y-1">
            {lines.map((line, lineIdx) => {
              const isHeading = line.startsWith('### ') || line.startsWith('## ') || line.startsWith('# ');
              const cleanLine = line.replace(/^#{1,3}\s+/, '');
              const boldParts = cleanLine.split(/(\*\*.*?\*\*)/g);
              const renderedLine = boldParts.map((b, bIdx) => {
                if (b.startsWith('**') && b.endsWith('**')) {
                  return <strong key={bIdx} className="font-bold text-emerald-300">{b.slice(2, -2)}</strong>;
                }
                return <span key={bIdx}>{b}</span>;
              });
              if (isHeading) {
                return <h3 key={lineIdx} className="text-base font-bold text-white mt-2">{renderedLine}</h3>;
              }
              return <div key={lineIdx}>{renderedLine}</div>;
            })}
          </div>
        );
      })}
    </div>
  );
}

export function App() {
  const [savedPass, setSavedPass] = useState<string>(() => localStorage.getItem('velox_pass') || '');
  const [passInput, setPassInput] = useState('');
  const [passError, setPassError] = useState('');
  const [checkingAuth, setCheckingAuth] = useState(false);

  const [sessions, setSessions] = useState<ChatSession[]>(() => {
    try { const s = localStorage.getItem('velox_chats'); return s ? JSON.parse(s) : []; } catch { return []; }
  });
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [darkMode, setDarkMode] = useState(true);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);

  const [imageMode, setImageMode] = useState(false);
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState<string>(() =>
    localStorage.getItem('velox_sys') || 'أنت مساعد ذكي متكامل اسمك Velox AI، تتحدث بلباقة ووضوح وتساعد المستخدم في الكتابة والبرمجة والأفكار.'
  );

  const bottomRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { localStorage.setItem('velox_chats', JSON.stringify(sessions)); }, [sessions]);
  useEffect(() => { localStorage.setItem('velox_sys', systemPrompt); }, [systemPrompt]);

  const currentSession = sessions.find((s) => s.id === currentId) || null;
  const messages = currentSession ? currentSession.messages : [];
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, loading]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passInput.trim()) return;
    setCheckingAuth(true);
    setPassError('');
    try {
      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: passInput.trim(), mode: 'auth' }),
      });
      if (!res.ok) throw new Error('كلمة المرور غير صحيحة');
      localStorage.setItem('velox_pass', passInput.trim());
      setSavedPass(passInput.trim());
    } catch (err: any) {
      setPassError(err.message || 'كلمة المرور غير صحيحة');
    } finally {
      setCheckingAuth(false);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result as string;
      const base64Data = result.split(',')[1];
      setAttachment({
        name: file.name,
        mimeType: file.type || 'application/octet-stream',
        data: base64Data,
        previewUrl: file.type.startsWith('image/') ? result : undefined,
      });
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const stopGeneration = () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
      setLoading(false);
    }
  };
  const sendMessage = async (customText?: string) => {
    const textToSend = (customText ?? input).trim();
    if ((!textToSend && !attachment) || loading) return;

    let sessionId = currentId;
    let updatedSessions = [...sessions];
    if (!sessionId) {
      sessionId = Date.now().toString();
      const titleText = textToSend || attachment?.name || 'محادثة جديدة';
      updatedSessions = [{ id: sessionId, title: titleText.slice(0, 30), messages: [] }, ...updatedSessions];
      setCurrentId(sessionId);
    }

    const userMsg: Message = {
      role: 'user',
      content: textToSend || (attachment ? `تحليل الملف: ${attachment.name}` : ''),
      image: attachment?.previewUrl,
      attachmentName: attachment && !attachment.previewUrl ? attachment.name : undefined,
    };

    const nextMessages: Message[] = [...messages, userMsg];
    const currentAttachment = attachment;
    const isImgGen = imageMode;

    updatedSessions = updatedSessions.map((s) =>
      s.id === sessionId ? { ...s, messages: [...nextMessages, { role: 'assistant', content: '' }] } : s
    );
    setSessions(updatedSessions);
    setInput('');
    setAttachment(null);
    setLoading(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch('/api/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          password: savedPass,
          mode: isImgGen ? 'image' : 'chat',
          messages: nextMessages.map((m) => ({ role: m.role, content: m.content })),
          systemInstruction: systemPrompt,
          attachment: currentAttachment ? { mimeType: currentAttachment.mimeType, data: currentAttachment.data } : undefined,
        }),
      });

      if (res.status === 401) {
        localStorage.removeItem('velox_pass');
        setSavedPass('');
        return;
      }

      if (isImgGen) {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'فشل توليد الصورة');
        setSessions((prev) => prev.map((s) => {
          if (s.id !== sessionId) return s;
          const msgs = [...s.messages];
          msgs[msgs.length - 1] = { role: 'assistant', content: 'تم توليد الصورة بنجاح:', image: data.image };
          return { ...s, messages: msgs };
        }));
        setImageMode(false);
        return;
      }

      if (!res.ok || !res.body) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'تعذر الاتصال بالخادم');
      }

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
              if (parsed.error) throw new Error(parsed.error);
              if (parsed.text) {
                assistantReply += parsed.text;
                setSessions((prev) => prev.map((s) => {
                  if (s.id !== sessionId) return s;
                  const msgs = [...s.messages];
                  msgs[msgs.length - 1] = { role: 'assistant', content: assistantReply };
                  return { ...s, messages: msgs };
                }));
              }
            } catch (e: any) {
              if (e.message && e.message !== 'Unexpected end of JSON input') throw e;
            }
          }
        }
      }
    } catch (err: any) {
      if (err.name !== 'AbortError') {
        setSessions((prev) => prev.map((s) => {
          if (s.id !== sessionId) return s;
          const msgs = [...s.messages];
          msgs[msgs.length - 1] = { role: 'assistant', content: '⚠️ ' + err.message };
          return { ...s, messages: msgs };
        }));
      }
    } finally {
      setLoading(false);
      abortRef.current = null;
    }
  };
  if (!savedPass) {
    return (
      <div dir="rtl" className="flex h-screen items-center justify-center bg-[#171717] text-gray-100 px-4">
        <form onSubmit={handleLogin} className="w-full max-w-sm rounded-2xl bg-[#212121] border border-gray-800 p-6 space-y-4 shadow-xl">
          <div className="text-center space-y-1">
            <div className="text-3xl">🔒</div>
            <h2 className="text-xl font-bold">Velox AI محمي</h2>
            <p className="text-xs text-gray-400">أدخل كلمة المرور السرية لفتح التطبيق</p>
          </div>
          <input
            type="password"
            value={passInput}
            onChange={(e) => setPassInput(e.target.value)}
            placeholder="كلمة المرور..."
            className="w-full rounded-xl bg-[#2f2f2f] border border-gray-700 px-4 py-2.5 text-sm focus:outline-none focus:border-emerald-500 text-center"
            autoFocus
          />
          {passError && <p className="text-xs text-red-400 text-center">{passError}</p>}
          <button type="submit" disabled={checkingAuth} className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-sm font-medium transition">
            {checkingAuth ? 'جارٍ التحقق...' : 'دخول'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div dir="rtl" className={`flex h-screen ${darkMode ? 'bg-[#212121] text-gray-100' : 'bg-white text-gray-900'}`}>
      {sidebarOpen && (
        <aside className={`w-64 flex flex-col border-l ${darkMode ? 'bg-[#171717] border-gray-800' : 'bg-gray-50 border-gray-200'}`}>
          <div className="p-3">
            <button onClick={() => { setCurrentId(null); setInput(''); setAttachment(null); setImageMode(false); }} className="w-full px-3 py-2.5 rounded-lg border border-gray-700 hover:bg-gray-800 text-sm font-medium text-right">
              + محادثة جديدة
            </button>
          </div>
          <div className="flex-1 overflow-y-auto px-2 space-y-1">
            {sessions.map((s) => (
              <div key={s.id} onClick={() => setCurrentId(s.id)} className={`flex items-center justify-between px-3 py-2 rounded-lg text-sm cursor-pointer ${currentId === s.id ? 'bg-gray-800 text-white' : 'hover:bg-gray-800/50 text-gray-300'}`}>
                <span className="truncate">{s.title}</span>
                <button onClick={(e) => { e.stopPropagation(); setSessions((prev) => prev.filter((item) => item.id !== s.id)); if (currentId === s.id) setCurrentId(null); }} className="text-xs text-red-400 px-1">✕</button>
              </div>
            ))}
          </div>
          <div className="p-3 border-t border-gray-800 space-y-2">
            <button onClick={() => setShowSettings(true)} className="w-full py-2 px-3 rounded-lg text-xs bg-gray-800 hover:bg-gray-700 text-right">
              ⚙️ شخصية المساعد والإعدادات
            </button>
            <button onClick={() => setDarkMode(!darkMode)} className="w-full py-2 px-3 rounded-lg text-xs bg-gray-800 hover:bg-gray-700 text-right">
              {darkMode ? '☀️ الوضع النهاري' : '🌙 الوضع الليلي'}
            </button>
            <button onClick={() => { localStorage.removeItem('velox_pass'); setSavedPass(''); }} className="w-full py-1.5 px-3 rounded-lg text-xs text-red-400 hover:bg-red-500/10 text-right">
              🔒 قفل التطبيق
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
        </header>

        {showSettings && (
          <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
            <div className="w-full max-w-md rounded-2xl bg-[#212121] border border-gray-700 p-5 space-y-4">
              <h3 className="text-lg font-bold">⚙️ تخصيص شخصية المساعد</h3>
              <p className="text-xs text-gray-400">اكتب التعليمات الدائمة التي تريد أن يلتزم بها Velox AI في كل محادثاتك:</p>
              <textarea rows={4} value={systemPrompt} onChange={(e) => setSystemPrompt(e.target.value)} className="w-full rounded-xl bg-[#2f2f2f] border border-gray-700 p-3 text-sm focus:outline-none" />
              <div className="flex justify-end gap-2">
                <button onClick={() => setShowSettings(false)} className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-medium">
                  حفظ وإغلاق
                </button>
              </div>
            </div>
          </div>
        )}

        <div className="flex-1 overflow-y-auto px-4 py-6">
          <div className="max-w-3xl mx-auto space-y-6">
            {messages.length === 0 && (
              <div className="text-center mt-20 space-y-6">
                <h1 className="text-3xl font-bold">كيف يمكنني مساعدتك اليوم؟</h1>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-xl mx-auto">
                  {['لخّص لي نصاً طويلاً في نقاط واضحة', 'اكتب لي برومت احترافي لتوليد صورة سينمائية', 'ساعدني في صياغة رسالة عمل احترافية', 'أعطني أفكار مشاريع إبداعية جديدة'].map((item, i) => (
                    <button key={i} onClick={() => sendMessage(item)} className="p-3.5 rounded-xl border border-gray-700 hover:bg-gray-800 text-sm text-right">{item}</button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((m, idx) => (
              <div key={idx} className={`flex ${m.role === 'user' ? 'justify-start' : 'justify-end'}`}>
                <div className={`max-w-[85%] rounded-2xl px-4 py-3 ${m.role === 'user' ? 'bg-[#2f2f2f] text-white whitespace-pre-wrap' : 'border border-gray-800 text-gray-100'}`}>
                  <div className="text-xs font-semibold mb-1 opacity-60">{m.role === 'user' ? 'أنت' : 'Velox AI'}</div>
                  {m.attachmentName && <div className="mb-2 px-3 py-1.5 rounded-lg bg-black/30 text-xs inline-block">📄 {m.attachmentName}</div>}
                  {m.image && (
                    <div className="my-2 space-y-2">
                      <img src={m.image} alt="AI Media" className="max-h-80 rounded-xl border border-gray-700" />
                      {m.role === 'assistant' && (
                        <a href={m.image} download={`velox-ai-${Date.now()}.jpg`} className="inline-block text-xs px-3 py-1.5 rounded-lg bg-emerald-600/20 text-emerald-300 hover:bg-emerald-600/30">
                          ⬇️ تحميل الصورة
                        </a>
                      )}
                    </div>
                  )}
                  {m.role === 'user' ? <div>{m.content}</div> : (m.content ? <FormattedText text={m.content} /> : (loading && idx === messages.length - 1 ? (imageMode ? '🎨 جارٍ رسم الصورة...' : 'جارٍ الكتابة...') : ''))}
                  {m.role === 'assistant' && m.content && !m.image && (
                    <div className="mt-2 pt-2 border-t border-gray-700/30 flex justify-end">
                      <button onClick={() => { navigator.clipboard.writeText(m.content); setCopiedIdx(idx); setTimeout(() => setCopiedIdx(null), 1500); }} className="text-xs opacity-70 hover:opacity-100">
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
          <div className="max-w-3xl mx-auto space-y-2">
            {attachment && (
              <div className="flex items-center justify-between px-3 py-2 rounded-xl bg-[#2f2f2f] border border-gray-700 text-xs">
                <div className="flex items-center gap-2">
                  {attachment.previewUrl ? <img src={attachment.previewUrl} alt="preview" className="w-8 h-8 rounded object-cover" /> : <span>📄</span>}
                  <span className="truncate max-w-xs">{attachment.name}</span>
                </div>
                <button onClick={() => setAttachment(null)} className="text-red-400 hover:text-red-300 px-2">✕ إزالة</button>
              </div>
            )}

            <div className={`flex items-end gap-2 rounded-2xl border p-2 ${imageMode ? 'border-purple-500 bg-purple-950/20' : 'border-gray-700 bg-[#2f2f2f]'}`}>
              <input type="file" ref={fileInputRef} onChange={handleFileChange} accept="image/*,.pdf,.txt,.csv,.json" className="hidden" />
              <button type="button" onClick={() => fileInputRef.current?.click()} className="p-2 rounded-xl hover:bg-gray-700 text-gray-300 transition" title="إرفاق صورة أو ملف PDF">📎</button>
              <button type="button" onClick={() => setImageMode(!imageMode)} className={`p-2 rounded-xl transition ${imageMode ? 'bg-purple-600 text-white' : 'hover:bg-gray-700 text-gray-300'}`} title="وضع توليد الصور بالذكاء الاصطناعي">🎨</button>
              <textarea
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }}
                placeholder={imageMode ? 'اكتب وصف الصورة التي تريد رسمها...' : 'اكتب رسالتك هنا لـ Velox AI...'}
                className="flex-1 bg-transparent resize-none border-0 focus:outline-none px-2 py-1.5 text-sm"
              />
              {loading ? (
                <button onClick={stopGeneration} className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-medium">⏹ إيقاف</button>
            ) : (
             <button
               onClick={() => sendMessage()}
               disabled={!input.trim() && !attachment}
               className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-sm font-medium"
             >
               {imageMode ? 'رسم' : 'إرسال'}
             </button>
           )}
         </div>
       </div>
     </div>
   </main>
 </div>
  );
}

export default App;
       
