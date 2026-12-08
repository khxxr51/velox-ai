const CF_MODEL = '@cf/black-forest-labs/flux-1-schnell';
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

type CloudflareResponse = {
  success?: boolean;
  errors?: Array<{ message?: string }>;
  result?: { image?: string };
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

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !apiToken) {
    return res.status(500).json({ error: 'مفاتيح Cloudflare غير مهيأة على الخادم.' });
  }

  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${CF_MODEL}`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prompt, steps: 4 }),
    });

    const payload = (await response.json().catch(() => null)) as CloudflareResponse | null;
    const base64 = typeof payload?.result?.image === 'string' ? payload.result.image : '';

    if (!response.ok || !payload?.success || !base64) {
      const detail =
        payload?.errors?.map((e) => e.message).filter(Boolean).join(' | ') ||
        `HTTP ${response.status}`;
      console.error('[api/image] Cloudflare error:', response.status, detail);
      return res.status(response.status === 429 ? 429 : 502).json({
        error: `فشل توليد الصورة عبر Cloudflare: ${detail}`,
      });
    }

    return res.status(200).json({ image: `data:image/jpeg;base64,${base64}` });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('[api/image] request failed:', message);
    return res.status(502).json({ error: `تعذّر الاتصال بخدمة Cloudflare: ${message}` });
  }
}
