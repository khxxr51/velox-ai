import { InferenceClient } from '@huggingface/inference';

const HF_MODEL = 'black-forest-labs/FLUX.1-schnell';
const HF_PROVIDER = 'fal-ai';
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
    const hf = new InferenceClient(token);
    const imageBlob = await hf.textToImage(
      {
        model: HF_MODEL,
        inputs: prompt,
        provider: HF_PROVIDER,
      },
      { outputType: 'blob' },
    );

    const mimeType = imageBlob.type?.startsWith('image/') ? imageBlob.type : 'image/jpeg';
    const buffer = Buffer.from(await imageBlob.arrayBuffer());
    return res.status(200).json({ image: `data:${mimeType};base64,${buffer.toString('base64')}` });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[api/image] generation failed:', message);
    return res.status(502).json({ error: `فشل توليد الصورة عبر Hugging Face: ${message}` });
  }
}
