import type { VercelRequest, VercelResponse } from '@vercel/node';
import { GoogleGenAI } from '@google/genai';

const AIRFORCE_IMAGES_URL = 'https://api.airforce/v1/images/generations';
const AIRFORCE_API_KEY = process.env.AIRFORCE_API_KEY || 'sk-airforce';
const POLLINATIONS_PROMPT_URL = 'https://image.pollinations.ai/prompt';
const IMAGE_FETCH_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
  Accept: 'image/jpeg,image/png,*/*',
};

async function responseToDataUrl(response: Response): Promise<string | null> {
  const contentType = response.headers.get('content-type') || '';
  if (!response.ok || !contentType.startsWith('image/')) {
    return null;
  }
  const mimeType = contentType.split(';')[0].trim() || 'image/jpeg';
  const buffer = Buffer.from(await response.arrayBuffer());
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

async function fetchAirforceImage(prompt: string): Promise<{ image?: string; error?: string }> {
  try {
    const response = await fetch(AIRFORCE_IMAGES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AIRFORCE_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'flux',
        prompt,
        n: 1,
        size: '512x512',
        response_format: 'b64_json',
      }),
    });

    const contentType = response.headers.get('content-type') || '';

    if (contentType.startsWith('image/')) {
      const image = await responseToDataUrl(response);
      return image ? { image } : { error: `api.airforce: HTTP ${response.status}` };
    }

    const payload = await response.json().catch(() => null);

    if (!response.ok) {
      const message = payload?.error?.message || `HTTP ${response.status}`;
      return { error: `api.airforce: ${message}` };
    }

    const item = payload?.data?.[0];
    if (item?.b64_json) {
      return { image: `data:image/jpeg;base64,${item.b64_json}` };
    }
    if (typeof item?.url === 'string') {
      const imageResponse = await fetch(item.url, { headers: IMAGE_FETCH_HEADERS });
      const image = await responseToDataUrl(imageResponse);
      return image ? { image } : { error: 'api.airforce: رابط الصورة لم يُرجع صورة صالحة' };
    }

    return { error: 'api.airforce: استجابة غير معروفة' };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `api.airforce: ${message}` };
  }
}

async function fetchPollinationsImage(prompt: string, seed: number): Promise<{ image?: string; error?: string }> {
  try {
    const url = `${POLLINATIONS_PROMPT_URL}/${encodeURIComponent(prompt)}?width=512&height=512&nologo=true&seed=${seed}`;
    const response = await fetch(url, { headers: IMAGE_FETCH_HEADERS });
    const contentType = response.headers.get('content-type') || '';

    if (!response.ok || !contentType.startsWith('image/')) {
      return { error: `pollinations: HTTP ${response.status} (${contentType || 'بدون content-type'})` };
    }

    const mimeType = contentType.split(';')[0].trim() || 'image/jpeg';
    const buffer = Buffer.from(await response.arrayBuffer());
    return { image: `data:${mimeType};base64,${buffer.toString('base64')}` };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `pollinations: ${message}` };
  }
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

    const failures: string[] = [];

    // 2. المزوّد الأول: api.airforce
    const airforce = await fetchAirforceImage(englishPrompt);
    if (airforce.image) {
      return res.status(200).json({ image: airforce.image });
    }
    if (airforce.error) {
      failures.push(airforce.error);
    }

    // 3. المزوّد الاحتياطي: pollinations، مع محاولة ثانية بذرة مختلفة
    let pollinations = await fetchPollinationsImage(englishPrompt, Date.now());
    if (!pollinations.image) {
      pollinations = await fetchPollinationsImage(englishPrompt, Date.now() + 7919);
    }
    if (pollinations.image) {
      return res.status(200).json({ image: pollinations.image });
    }
    failures.push(pollinations.error || 'pollinations: لم تُرجع صورة صالحة');

    return res.status(502).json({ error: `تعذّر توليد الصورة — ${failures.join(' | ')}` });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return res.status(502).json({ error: `خطأ: ${message}` });
  }
}
