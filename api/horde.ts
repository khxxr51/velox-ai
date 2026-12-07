const HORDE_BASE = 'https://aihorde.net/api/v2';
const HORDE_API_KEY = process.env.AI_HORDE_API_KEY || '0000000000';
const IMAGE_SIZE = 512;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 60;
const MAX_PROMPT_CHARS = 2000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

type HandlerRequest = {
  method?: string;
  body?: { action?: unknown; prompt?: unknown; id?: unknown } | string;
  headers?: Record<string, unknown>;
  ip?: string;
  socket?: { remoteAddress?: string };
};

type HandlerResponse = {
  status: (code: number) => HandlerResponse;
  json: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => unknown;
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

async function horde(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${HORDE_BASE}${path}`, {
    ...init,
    signal: AbortSignal.timeout(25_000),
    headers: {
      'Content-Type': 'application/json',
      apikey: HORDE_API_KEY,
      ...(init.headers || {}),
    },
  });
}

async function fetchImageAsDataUrl(url: string): Promise<string | null> {
  if (!/^https:\/\//i.test(url)) return null;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(25_000) });
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok || !contentType.startsWith('image/')) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) return null;
    return `data:${contentType.split(';')[0].trim()};base64,${buffer.toString('base64')}`;
  } catch {
    return null;
  }
}

function cleanPrompt(value: string): string {
  return value
    .replace(/\u0000/g, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_PROMPT_CHARS);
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
  const action = body.action === 'status' ? 'status' : 'generate';

  try {
    if (action === 'generate') {
      const prompt = typeof body.prompt === 'string' ? cleanPrompt(body.prompt) : '';
      if (!prompt) {
        return res.status(400).json({ error: 'يرجى إرسال وصف الصورة.' });
      }
      const response = await horde('/generate/async', {
        method: 'POST',
        body: JSON.stringify({
          prompt,
          params: {
            width: IMAGE_SIZE,
            height: IMAGE_SIZE,
            steps: 25,
            n: 1,
            cfg_scale: 7.5,
            sampler_name: 'k_euler_a',
          },
          models: ['AlbedoBase XL (SDXL)', 'DreamShaper XL', 'stable_diffusion'],
          nsfw: false,
          censor_nsfw: true,
          trusted_workers: false,
          slow_workers: true,
          r2: true,
        }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.id) {
        return res.status(response.status === 200 ? 502 : response.status).json({
          error: payload?.message || 'تعذّر إرسال طلب الرسم إلى AI Horde.',
        });
      }
      return res.status(200).json({ id: String(payload.id) });
    }

    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!/^[a-zA-Z0-9-]{8,64}$/.test(id)) {
      return res.status(400).json({ error: 'معرّف الطلب غير صالح.' });
    }

    const checkResponse = await horde(`/generate/check/${id}`);
    const check = await checkResponse.json().catch(() => null);
    if (!checkResponse.ok || !check) {
      return res.status(checkResponse.status === 200 ? 502 : checkResponse.status).json({
        error: 'تعذّر فحص حالة الطلب.',
      });
    }
    if (check.faulted) {
      return res.status(502).json({ error: 'فشل توليد الصورة على عمال AI Horde. جرّب مرة أخرى.' });
    }
    if (!check.done) {
      return res.status(200).json({
        done: false,
        wait: typeof check.wait_time === 'number' ? check.wait_time : undefined,
        queuePosition: typeof check.queue_position === 'number' ? check.queue_position : undefined,
      });
    }

    const statusResponse = await horde(`/generate/status/${id}`);
    const status = await statusResponse.json().catch(() => null);
    const generation = status?.generations?.[0];
    const rawImg = typeof generation?.img === 'string' ? generation.img : '';
    if (!statusResponse.ok || !rawImg) {
      return res.status(502).json({ error: 'لم يُرجع AI Horde رابط صورة صالح.' });
    }

    const dataUrl = await fetchImageAsDataUrl(rawImg);
    return res.status(200).json({ done: true, img: dataUrl || rawImg, persisted: Boolean(dataUrl) });
  } catch (error) {
    console.error('[api/horde] error:', error instanceof Error ? error.message : String(error));
    return res.status(502).json({ error: 'تعذّر الاتصال بخدمة AI Horde. حاول لاحقاً.' });
  }
}
