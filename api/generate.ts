import type { VercelRequest, VercelResponse } from '@vercel/node';
import { GoogleGenAI } from '@google/genai';

const POLLINATIONS_PROMPT_URL = 'https://image.pollinations.ai/prompt';
const IMAGE_FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  Accept: 'image/jpeg,image/png,*/*',
};

async function fetchImageAsBase64(prompt: string, seed: number): Promise<string | null> {
  const url = `${POLLINATIONS_PROMPT_URL}/${encodeURIComponent(prompt)}?width=1024&height=1024&nologo=true&seed=${seed}`;
  const response = await fetch(url, { headers: IMAGE_FETCH_HEADERS });
  const contentType = response.headers.get('content-type') || '';

  if (!response.ok || !contentType.startsWith('image/')) {
    return null;
  }

  const mimeType = contentType.split(';')[0].trim() || 'image/jpeg';
  const buffer = Buffer.from(await response.arrayBuffer());
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
  if (!prompt) {
    return res.status(400).json({ error: 'يرجى كتابة وصف الصورة' });
  }

  try {
    // 1. ترجمة الوصف العربي إلى وصف إنجليزي بسيط وواضح
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const translation = await ai.models.generateContent({
      model: 'gemini-3.5-flash-lite',
      contents: `Translate this Arabic image description into a simple, clear English image prompt. Return ONLY the English prompt without quotes or extra text: "${prompt}"`,
    });

    const englishPrompt = translation.text?.trim().replace(/^["']+|["']+$/g, '') || '';
    if (!englishPrompt) {
      return res.status(502).json({ error: 'تعذّرت ترجمة الوصف إلى الإنجليزية.' });
    }

    // 2. جلب الصورة من pollinations عبر الخادم، مع محاولة ثانية بذرة مختلفة
    let image = await fetchImageAsBase64(englishPrompt, Date.now());
    if (!image) {
      image = await fetchImageAsBase64(englishPrompt, Date.now() + 7919);
    }

    if (!image) {
      return res.status(502).json({ error: 'لم يُرجع خادم الصور صورة صالحة بعد محاولتين.' });
    }

    return res.status(200).json({ image });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return res.status(502).json({ error: `خطأ: ${message}` });
  }
}
