import type { VercelRequest, VercelResponse } from '@vercel/node';
import { GoogleGenAI } from '@google/genai';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { prompt } = req.body;
    if (!prompt) {
      return res.status(400).json({ error: 'يرجى كتابة وصف الصورة' });
    }

    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

    // 1. ترجمة وصف المستخدم العربي إلى وصف إنجليزي دقيق
    const translation = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: `Translate this image request into a detailed, realistic English image generation prompt. Return ONLY the English prompt without any extra text: "${prompt}"`,
    });

    const englishPrompt = translation.text?.trim() || prompt;

    // 2. توليد الصورة باستخدام نموذج Gemini المجاني
    const imageResponse = await ai.models.generateContent({
      model: 'gemini-2.5-flash-image',
      contents: englishPrompt,
      config: {
        responseModalities: ['IMAGE'],
      },
    });

    const part = imageResponse.candidates?.[0]?.content?.parts?.[0];
    if (part?.inlineData) {
      const mimeType = part.inlineData.mimeType || 'image/png';
      const dataUrl = `data:${mimeType};base64,${part.inlineData.data}`;
      return res.status(200).json({ image: dataUrl });
    }

    // 3. خيار احتياطي تلقائي في حال تعذر التوليد
    const seed = Math.floor(Math.random() * 1000000);
    const fallbackUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(englishPrompt)}?width=1024&height=1024&model=flux&nologo=true&seed=${seed}`;
    return res.status(200).json({ image: fallbackUrl });

  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'حدث خطأ أثناء توليد الصورة' });
  }
}
