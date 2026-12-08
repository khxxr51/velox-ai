const CF_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const MAX_PROMPT_CHARS = 2000;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 15;

type HandlerRequest = {
  method?: string;
  body?: { prompt?: unknown } | string;
  headers?: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string };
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

const hits = new Map<string, number[]>();

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= RATE_MAX_REQUESTS) {
    hits.set(ip, recent);
    return true;
  }
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    for (const [key, stamps] of hits) {
      if (!stamps.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(key);
    }
  }
  return false;
}

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'طلبات كثيرة جداً. انتظر دقيقة ثم أعد المحاولة.' });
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
        error: response.status === 429
          ? 'تم تجاوز حد الطلبات على خدمة الصور. انتظر قليلاً ثم أعد المحاولة.'
          : 'تعذّر توليد الصورة حالياً. أعد المحاولة بعد لحظات.',
      });
    }

    return res.status(200).json({ image: `data:image/jpeg;base64,${base64}` });
  } catch (error) {
    console.error('[api/image] request failed:', error instanceof Error ? error.message : String(error));
    return res.status(502).json({ error: 'تعذّر الاتصال بخدمة توليد الصور. أعد المحاولة بعد لحظات.' });
  }
}
