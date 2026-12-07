import type { VercelRequest, VercelResponse } from '@vercel/node';
import { GoogleGenAI } from '@google/genai';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  if (!prompt) {
    return res.status(400).json({ error: 'يرجى كتابة وصف الصورة' });
  }

  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

    // 1. ترجمة الوصف العربي إلى وصف إنجليزي دقيق
    const translation = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: `Translate this image request into a detailed, realistic English image generation prompt. Return ONLY the English prompt without quotes or extra text: "${prompt}"`,
    });

    const englishPrompt = translation.text?.trim().replace(/^["']+|["']+$/g, '') || '';
    if (!englishPrompt) {
      return res.status(502).json({ error: 'تعذّرت ترجمة الوصف إلى الإنجليزية.' });
    }

    // 2. توليد الصورة بنموذج نانو بنانا
    const imageResponse = await ai.models.generateContent({
      model: 'gemini-2.5-flash-image',
      contents: englishPrompt,
      config: {
        responseModalities: ['IMAGE'],
      },
    });

    const parts = imageResponse.candidates?.[0]?.content?.parts || [];
    const imagePart = parts.find((part) => part.inlineData);

    if (!imagePart?.inlineData) {
      return res.status(502).json({ error: 'لم يُعد النموذج أي صورة.' });
    }

    const mimeType = imagePart.inlineData.mimeType || 'image/png';
    return res.status(200).json({
      image: `data:${mimeType};base64,${imagePart.inlineData.data}`,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return res.status(502).json({ error: `خطأ من Google: ${message}` });
  }
}
