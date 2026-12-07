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

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

    // توليد الصور عبر نموذج Gemini 2.5 Flash Image المدعوم في Google AI Studio
    if (mode === 'image') {
      const lastMsg = messages?.[messages.length - 1]?.content || '';
      const imgResponse = await ai.models.generateContent({
        model: 'gemini-2.5-flash-image',
        contents: lastMsg,
      });
      const parts = imgResponse.candidates?.[0]?.content?.parts || [];
      const imgPart = parts.find((p: any) => p.inlineData?.data);
      if (!imgPart?.inlineData?.data) {
        throw new Error('لم يتم إرجاع صورة من النموذج، جرّب وصفاً آخر');
      }
      const mime = imgPart.inlineData.mimeType || 'image/png';
      return res.status(200).json({ image: `data:${mime};base64,${imgPart.inlineData.data}` });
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
