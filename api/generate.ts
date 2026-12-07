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

    // 1. توليد الصور عبر Cloudflare Workers AI (نموذج FLUX.1 Schnell المجاني يومياً)
    if (mode === 'image') {
      const lastMsg = messages?.[messages.length - 1]?.content || 'beautiful sunset';
      const accountId = (process.env.CF_ACCOUNT_ID || '').trim();
      const apiToken = (process.env.CF_API_TOKEN || '').trim();

      if (!accountId || !apiToken) {
        throw new Error('مفاتيح Cloudflare غير مضافة في إعدادات Vercel');
      }

      const cfUrl = `https://cloudflare.com{accountId}/ai/run/@cf/black-forest-labs/flux-1-schnell`;
      const cfRes = await fetch(cfUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ prompt: lastMsg }),
      });

      const cfData = await cfRes.json();
      if (!cfRes.ok || !cfData?.result?.image) {
        throw new Error(cfData?.errors?.[0]?.message || 'فشل توليد الصورة من Cloudflare');
      }

      return res.status(200).json({ image: `data:image/jpeg;base64,${cfData.result.image}` });
    }

    // 2. الدردشة النصية وتحليل الملفات عبر Gemini مع تبديل تلقائي عند الضغط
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

    const modelsToTry = ['gemini-3.5-flash-lite', 'gemini-2.5-flash-lite', 'gemini-2.5-flash'];
    let responseStream: any = null;
    let lastErr: any = null;

    for (const modelName of modelsToTry) {
      try {
        responseStream = await ai.models.generateContentStream({
          model: modelName,
          contents: finalContents,
          config: systemInstruction ? { systemInstruction } : undefined,
        });
        break;
      } catch (e: any) {
        lastErr = e;
      }
    }

    if (!responseStream) throw lastErr || new Error('جميع النماذج مشغولة حالياً، حاول بعد قليل');

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');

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
