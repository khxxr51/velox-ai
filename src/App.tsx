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
  const parts = text.split(/(```[\s\S]*?```)/g);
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
