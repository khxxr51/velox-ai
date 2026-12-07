import React, { useState, useRef, useEffect } from 'react';
import { GoogleGenAI } from '@google/genai';

interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  image?: string;
}

export default function App() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const isImageRequest = (text: string) => {
    const keywords = ['صورة', 'صوره', 'صمم', 'ارسم', 'رسم', 'image', 'draw', 'picture'];
    return keywords.some((kw) => text.toLowerCase().includes(kw));
  };

  const handleSend = async () => {
    const trimmed = input.trim();
    if (!trimmed || isLoading) return;

    setMessages((prev) => [...prev, { id: Date.now().toString(), role: 'user', content: trimmed }]);
    setInput('');
    setIsLoading(true);

    try {
      const apiKey = import.meta.env.VITE_GEMINI_API_KEY || import.meta.env.VITE_API_KEY || '';
      const ai = new GoogleGenAI({ apiKey });

      if (isImageRequest(trimmed)) {
        let englishPrompt = trimmed;
        if (apiKey) {
          try {
            const trans = await ai.models.generateContent({
              model: 'gemini-3.5-flash-lite',
              contents: `Translate to detailed English image prompt ONLY: "${trimmed}"`,
            });
            if (trans.text) englishPrompt = trans.text.trim();
          } catch {}
        }
        const seed = Math.floor(Math.random() * 1000000);
        const imageUrl = `https://pollinations.ai{encodeURIComponent(englishPrompt)}?width=1024&height=1024&model=flux&nologo=true&seed=${seed}`;
        setMessages((prev) => [...prev, { id: (Date.now() + 1).toString(), role: 'assistant', content: `تم التصميم: "${trimmed}"`, image: imageUrl }]);
      } else {
        const res = await ai.models.generateContent({ model: 'gemini-3.5-flash-lite', contents: trimmed });
        setMessages((prev) => [...prev, { id: (Date.now() + 1).toString(), role: 'assistant', content: res.text || 'لا يوجد رد.' }]);
      }
    } catch (e: any) {
      setMessages((prev) => [...prev, { id: (Date.now() + 1).toString(), role: 'assistant', content: `⚠️ خطأ: ${e?.message || 'تحقق من المفتاح'}` }]);
    } finally {
      setIsLoading(false);
    }
  };
 return (
    <div dir="rtl" className="flex flex-col h-screen bg-[#131314] text-gray-100">
      <header className="flex items-center justify-between px-6 py-4 border-b border-gray-800 bg-[#1e1f20]">
        <h1 className="text-lg font-bold">Velox AI</h1>
        <button onClick={() => setMessages([])} className="text-xs px-3 py-1.5 rounded-lg bg-gray-800 hover:bg-gray-700">محادثة جديدة +</button>
      </header>
      <main className="flex-1 overflow-y-auto px-4 py-6">
        <div className="max-w-3xl mx-auto space-y-4">
          {messages.map((msg) => (
            <div key={msg.id} className={`flex flex-col ${msg.role === 'user' ? 'items-start' : 'items-end'}`}>
              <div className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm ${msg.role === 'user' ? 'bg-[#2b2c2f]' : 'bg-[#1e1f20] border border-gray-800'}`}>
                <p className="whitespace-pre-wrap">{msg.content}</p>
                {msg.image && (
                  <div className="mt-3 space-y-2">
                    <img src={msg.image} alt="Generated" className="rounded-xl max-w-full border border-gray-700" />
                    <a href={msg.image} download="image.jpg" target="_blank" rel="noreferrer" className="inline-block text-xs px-3 py-1.5 rounded-lg bg-emerald-600 text-white">تحميل الصورة ⬇</a>
                  </div>
                )}
              </div>
            </div>
          ))}
          {isLoading && <div className="text-sm text-gray-400">جاري المعالجة...</div>}
          <div ref={messagesEndRef} />
        </div>
      </main>
      <footer className="p-4 bg-[#131314]">
        <div className="max-w-3xl mx-auto flex gap-2 bg-[#1e1f20] border border-gray-700 rounded-2xl px-4 py-2">
          <input type="text" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleSend()} placeholder="اكتب رسالتك أو اطلب صورة..." className="flex-1 bg-transparent text-sm text-white focus:outline-none" />
          <button onClick={handleSend} disabled={isLoading || !input.trim()} className="px-4 py-1.5 rounded-xl bg-emerald-600 text-white text-sm">إرسال</button>
        </div>
      </footer>
    </div>
  );
}
