import { GoogleGenAI } from '@google/genai';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { mode, messages, systemInstruction, attachment } = body;

    if (mode === 'auth') {
      return res.status(200).json({ ok: true });
    }

    // 1. توليد الصور وتحويلها إلى Base64 لكي تظهر وتتحمل فوراً
    if (mode === 'image') {
      const lastMsg = messages?.[messages.length - 1]?.content || 'beautiful sunset';
      const url = new URL('https://pollinations.ai');
      url.pathname = '/prompt/' + encodeURIComponent(lastMsg);
      url.searchParams.set('width', '1024');
      url.searchParams.set('height', '1024');
      url.searchParams.set('seed', String(Math.floor(Math.random() * 1000000)));
      url.searchParams.set('nologo', 'true');

      const imgRes = await fetch(url.toString());
      if (!imgRes.ok) throw new Error('تعذر توليد الصورة من الخادم، حاول مرة أخرى');
      const arrayBuffer = await imgRes.arrayBuffer();
      const base64 = Buffer.from(arrayBuffer).toString('base64');
      return res.status(200).json({ image: 'data:image/jpeg;base64,' + base64 });
    }

    // 2. الدردشة النصية السريعة وتحليل الصور والملفات عبر Gemini
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

    const finalContents = (messages || []).map((m: any, idx: number) => {
      const parts: any[] = [];
      if (m.content) parts.push({ text: m.content });
      if (idx === messages.length - 1 && attachment?.data && attachment?.mimeType) {
        parts.push({
          inlineData: {
            data: attachment.data,
            mimeType: attachment.mimeType,
          },
        });
      }
      return {
        role: m.role === 'assistant' ? 'model' : 'user',
        parts,
      };
    });

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

    const responseStream = await ai.models.generateContentStream({
      model: 'gemini-3.5-flash-lite',
      contents: finalContents,
      config: systemInstruction ? { systemInstruction } : undefined,
    });

    for await (const chunk of responseStream) {
      if (chunk.text) {
        res.write(`data: ${JSON.stringify({ text: chunk.text })}\n\n`);
      }
    }
    res.write('data: [DONE]\n\n');
    return res.end();
  } catch (error: any) {
    if (!res.headersSent) {
      return res.status(500).json({ error: error.message || 'حدث خطأ في الخادم' });
    }
    res.write(`data: ${JSON.stringify({ error: error.message || 'Stream error' })}\n\n`);
    return res.end();
  }
}
