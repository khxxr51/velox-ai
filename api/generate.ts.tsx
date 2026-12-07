import { GoogleGenAI } from '@google/genai';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { password, mode, messages, systemInstruction, attachment } = body;

    const serverPass = (process.env.APP_PASSWORD || '2026').trim();
    if ((password || '').trim() !== serverPass) {
      return res.status(401).json({ error: 'كلمة المرور غير صحيحة' });
    }

    if (mode === 'auth') {
      return res.status(200).json({ ok: true });
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

    if (mode === 'image') {
      const lastMsg = messages?.[messages.length - 1]?.content || '';
      const imgResponse = await ai.models.generateImages({
        model: 'imagen-3.0-generate-002',
        prompt: lastMsg,
        config: { numberOfImages: 1, outputMimeType: 'image/jpeg' },
      });
      const base64Img = imgResponse.generatedImages?.[0]?.image?.imageBytes;
      if (!base64Img) throw new Error('لم يتمكن النموذج من توليد الصورة');
      return res.status(200).json({ image: `data:image/jpeg;base64,${base64Img}` });
    }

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
