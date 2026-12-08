const HF_MODEL = 'black-forest-labs/FLUX.1-schnell';
const HF_URL = `https://router.huggingface.co/hf-inference/models/${HF_MODEL}`;
const MAX_PROMPT_CHARS = 2000;

type HandlerRequest = {
  method?: string;
  body?: { prompt?: unknown } | string;
  headers?: Record<string, unknown>;
};

type HandlerResponse = {
  status: (code: number) => HandlerResponse;
  json: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => unknown;
};

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {};
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim().slice(0, MAX_PROMPT_CHARS) : '';
  if (!prompt) {
    return res.status(400).json({ error: 'يرجى إرسال وصف الصورة المطلوب.' });
  }

  const token = process.env.HF_TOKEN;
  if (!token) {
    return res.status(500).json({ error: 'مفتاح HF_TOKEN غير مهيأ على الخادم.' });
  }

  try {
    const response = await fetch(HF_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'image/png,image/jpeg,*/*',
      },
      body: JSON.stringify({ inputs: prompt }),
    });

    const contentType = response.headers.get('content-type') || '';
    if (!response.ok || !contentType.startsWith('image/')) {
      const detail = await response.text().catch(() => '');
      console.error('[api/image] upstream error:', response.status, detail.slice(0, 500));
      return res.status(response.status === 503 ? 503 : 502).json({
        error: `فشل توليد الصورة عبر Hugging Face (${response.status}): ${detail.slice(0, 300) || contentType || 'استجابة غير معروفة'}`,
      });
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const mimeType = contentType.split(';')[0].trim() || 'image/jpeg';
    return res.status(200).json({ image: `data:${mimeType};base64,${buffer.toString('base64')}` });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[api/image] request failed:', message);
    return res.status(502).json({ error: `تعذّر الاتصال بخدمة Hugging Face: ${message}` });
  }
}
