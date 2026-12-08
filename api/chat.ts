import { GoogleGenAI } from '@google/genai';

// Free-tier quotas are per model, so rotate across independent models on 429/503.
const MODELS = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.5-flash-lite'];
const ATTEMPT_TIMEOUT_MS = 5000;
const SEARCH_ATTEMPT_TIMEOUT_MS = 15000;

type GenerateParams = Omit<Parameters<GoogleGenAI['models']['generateContent']>[0], 'model'>;

class ModelTimeoutError extends Error {
  constructor(model: string, ms: number) {
    super(`timeout after ${ms}ms on ${model}`);
    this.name = 'ModelTimeoutError';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, model: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ModelTimeoutError(model, ms)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function errorCode(error: unknown): number | null {
  const err = error as { status?: unknown; code?: unknown; error?: { code?: unknown } } | null;
  const value = err?.status ?? err?.code ?? err?.error?.code;
  const code = typeof value === 'string' ? Number(value) : value;
  return typeof code === 'number' && Number.isFinite(code) ? code : null;
}

function shouldTryFallback(error: unknown): boolean {
  if (error instanceof ModelTimeoutError) return true;
  const code = errorCode(error);
  if (code !== null) return code === 404 || code === 408 || code === 429 || code >= 500;
  const raw = error instanceof Error ? error.message : String(error);
  return /NOT_FOUND|UNAVAILABLE|OVERLOADED|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|INTERNAL|fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|network|timeout/i.test(
    raw,
  );
}

function isToolUnsupportedError(error: unknown): boolean {
  const raw = error instanceof Error ? error.message : String(error);
  return errorCode(error) === 400 && /tool|grounding|google_?search/i.test(raw);
}

async function generateStable(ai: GoogleGenAI, params: GenerateParams, attemptTimeoutMs = ATTEMPT_TIMEOUT_MS) {
  let lastError: unknown = null;
  for (let index = 0; index < MODELS.length; index++) {
    const model = MODELS[index];
    const isLast = index === MODELS.length - 1;
    const call = ai.models.generateContent({ ...params, model });
    try {
      return await (isLast ? call : withTimeout(call, attemptTimeoutMs, model));
    } catch (error) {
      lastError = error;
      if (params.config?.tools && isToolUnsupportedError(error)) {
        const { tools: _unsupported, ...config } = params.config;
        console.warn(`[api/chat] ${model} rejected search tools, retrying without them`);
        try {
          return await ai.models.generateContent({ ...params, model, config });
        } catch (retryError) {
          lastError = retryError;
        }
      }
      if (!shouldTryFallback(lastError)) throw lastError;
      console.warn(`[api/chat] ${model} failed (${lastError instanceof ModelTimeoutError ? 'timeout' : errorCode(lastError) ?? 'network'}), trying next fallback model`);
    }
  }
  throw lastError;
}

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 20000;
const MAX_ATTACHMENT_CHARS = 21 * 1024 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 20;

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatAttachment {
  mimeType: string;
  data: string;
  name?: string;
}

type HandlerRequest = {
  method?: string;
  body?: { mode?: unknown; text?: unknown; messages?: unknown; attachment?: unknown; webSearch?: unknown; settings?: { tone?: unknown; customInstructions?: unknown; persona?: unknown } } | string;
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

function cleanText(value: string): string {
  return value
    .replace(/\u0000/g, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .trim();
}

function normalizeMessages(raw: unknown): ChatMessage[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) return null;
  const messages: ChatMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const { role, content } = item as { role?: unknown; content?: unknown };
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') return null;
    const text = cleanText(content).slice(0, MAX_MESSAGE_CHARS);
    if (!text) return null;
    messages.push({ role, content: text });
  }
  return messages;
}

function normalizeAttachment(raw: unknown): ChatAttachment | null | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') return null;
  const { mimeType, data } = raw as { mimeType?: unknown; data?: unknown; name?: unknown };
  if (typeof mimeType !== 'string' || typeof data !== 'string') return null;
  if (!/^(image\/(png|jpe?g|gif|webp|heic|heif)|application\/pdf)$/i.test(mimeType)) return null;
  if (!/^[a-zA-Z0-9+/=]+$/.test(data) || data.length > MAX_ATTACHMENT_CHARS) return null;
  const name = typeof (raw as { name?: unknown }).name === 'string' ? cleanText(String((raw as { name?: unknown }).name)).slice(0, 120) : undefined;
  return { mimeType, data, name };
}

function mapError(error: unknown): { status: number; message: string } {
  const raw = error instanceof Error ? error.message : String(error);
  const code = errorCode(error);
  console.error('[api/chat] upstream error:', raw);
  if (code === 401 || code === 403 || /API_KEY_INVALID|PERMISSION_DENIED|\b(401|403)\b/.test(raw)) {
    return { status: 403, message: 'تعذّر التحقق من مفتاح الخادم. راجع إعدادات المفتاح.' };
  }
  if (code === 429 || /RESOURCE_EXHAUSTED|\b429\b/.test(raw)) {
    return { status: 429, message: 'تم تجاوز حد الطلبات حالياً. انتظر قليلاً ثم أعد المحاولة.' };
  }
  if (code === 404 || /NOT_FOUND|\b404\b/.test(raw)) {
    return { status: 502, message: 'النموذج المطلوب غير متاح حالياً. أعد المحاولة بعد لحظات.' };
  }
  if ((code !== null && code >= 500) || /UNAVAILABLE|OVERLOADED|INTERNAL|\b50[0-9]\b/.test(raw)) {
    return { status: 500, message: 'الخدمة مشغولة حالياً بسبب الضغط. جرّب إعادة المحاولة بعد لحظات.' };
  }
  return { status: 500, message: 'فشل الاتصال بخادم الذكاء الاصطناعي. أعد المحاولة بعد لحظات.' };
}

const WEEKDAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

function currentDateLine(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}`;
  const time = `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}`;
  return `${WEEKDAYS[now.getUTCDay()]} ${date}، الساعة ${time} UTC`;
}

interface WebSource {
  title: string;
  uri: string;
}

type GroundingResponse = {
  candidates?: Array<{
    groundingMetadata?: {
      groundingChunks?: Array<{ web?: { title?: string; domain?: string; uri?: string } }>;
    };
  }>;
};

function extractSources(result: GroundingResponse): WebSource[] {
  const chunks = result.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const seen = new Set<string>();
  const sources: WebSource[] = [];
  for (const chunk of chunks) {
    const uri = chunk.web?.uri?.trim();
    if (!uri || !/^https?:\/\//i.test(uri) || /\s/.test(uri) || seen.has(uri)) continue;
    seen.add(uri);
    const title = (chunk.web?.title || chunk.web?.domain || 'مصدر')
      .replace(/[[\]\r\n]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    sources.push({ title: title || 'مصدر', uri });
    if (sources.length >= 6) break;
  }
  return sources;
}

function appendSources(text: string, sources: WebSource[]): string {
  if (sources.length === 0) return text;
  const list = sources.map((source) => `- [${source.title}](${source.uri})`).join('\n');
  return `${text.trimEnd()}\n\n---\n**🔎 المصادر:**\n\n${list}`;
}

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  const contentLength = Number(req.headers?.['content-length'] || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return res.status(413).json({ error: 'حجم البيانات كبير جداً. الحد الأقصى 25 ميجابايت.' });
  }

  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  if (isRateLimited(ip)) {
    return res.status(429).json({ error: 'طلبات كثيرة جداً. انتظر دقيقة ثم أعد المحاولة.' });
  }

  const body = typeof req.body === 'object' && req.body !== null ? req.body : {};

  if (body.mode === 'translate') {
    const source = typeof body.text === 'string' ? cleanText(body.text).slice(0, 4000) : '';
    if (!source) {
      return res.status(400).json({ error: 'يرجى إرسال النص المطلوب ترجمته.' });
    }
    const translateKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
    if (!translateKey) {
      return res.status(500).json({ error: 'مفتاح Gemini API غير مهيأ على الخادم.' });
    }
    try {
      const ai = new GoogleGenAI({ apiKey: translateKey });
      const result = await generateStable(ai, {
        contents: `Translate this image request into a clear, detailed English Stable Diffusion prompt ONLY (no Arabic, no explanation, no quotes): ${source}`,
        config: {
          systemInstruction:
            'You convert image requests into English Stable Diffusion prompts. Output ONLY the English prompt. Never output Arabic, explanations, quotes or code fences.',
        },
      });
      const raw = typeof result.text === 'string' ? result.text : '';
      const text = raw
        .replace(/```[a-z]*|```/gi, ' ')
        .replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g, ' ')
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!text) {
        return res.status(502).json({ error: 'تعذّرت ترجمة وصف الصورة إلى الإنجليزية. أعد صياغة الطلب.' });
      }
      return res.status(200).json({ text });
    } catch (error) {
      const mapped = mapError(error);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  }

  if (body.mode === 'enhance') {
    const source = typeof body.text === 'string' ? cleanText(body.text).slice(0, 4000) : '';
    if (!source) {
      return res.status(400).json({ error: 'يرجى إرسال النص المطلوب تحسينه.' });
    }
    const enhanceKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
    if (!enhanceKey) {
      return res.status(500).json({ error: 'مفتاح Gemini API غير مهيأ على الخادم.' });
    }
    try {
      const ai = new GoogleGenAI({ apiKey: enhanceKey });
      const result = await generateStable(ai, {
        contents: `Rewrite the following idea as ONE professional English image-generation prompt. Enrich it with vivid visual details: subject, environment, composition, camera and lens, color palette, mood, and cinematic lighting. End the prompt with the quality tags: 8k, sharp focus, masterpiece. Output ONLY the English prompt with no quotes, no Arabic, no explanations.\n\nIdea: ${source}`,
        config: {
          systemInstruction:
            'You are an expert prompt engineer. Convert the user idea into a single rich, detailed English image-generation prompt with cinematic lighting and quality tags "8k, sharp focus, masterpiece". Output ONLY the English prompt. Never output Arabic, explanations, quotes or code fences.',
        },
      });
      const raw = typeof result.text === 'string' ? result.text : '';
      let text = raw
        .replace(/```[a-z]*|```/gi, ' ')
        .replace(/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g, ' ')
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
        .replace(/\s+/g, ' ')
        .replace(/[\s,]+$/, '')
        .trim();
      if (!text) {
        return res.status(502).json({ error: 'تعذّر تحسين البرومبت. أعد صياغة الوصف.' });
      }
      const hasQualityTags = /8k/i.test(text) && /sharp focus/i.test(text) && /masterpiece/i.test(text);
      if (!hasQualityTags) text = `${text}, 8k, sharp focus, masterpiece`;
      return res.status(200).json({ text });
    } catch (error) {
      const mapped = mapError(error);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  }

  if (body.mode === 'intent') {
    const source = typeof body.text === 'string' ? cleanText(body.text).slice(0, 2000) : '';
    if (!source) {
      return res.status(400).json({ error: 'يرجى إرسال الرسالة المطلوب تصنيفها.' });
    }
    const intentKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
    if (!intentKey) {
      return res.status(500).json({ error: 'مفتاح Gemini API غير مهيأ على الخادم.' });
    }
    try {
      const ai = new GoogleGenAI({ apiKey: intentKey });
      const result = await generateStable(ai, {
        contents: `هل يطلب المستخدم في هذه الرسالة إنشاء/رسم صورة أم يريد محادثة نصية عادية؟ أجب بكلمة IMAGE أو CHAT فقط: ${source}`,
        config: {
          systemInstruction:
            'You classify the user message. Reply with exactly one word: IMAGE if the user is asking to create, draw, design or generate an image, otherwise CHAT. Never add explanations.',
        },
      });
      const raw = typeof result.text === 'string' ? result.text.toUpperCase() : '';
      const letters = raw.replace(/[^A-Z]/g, '');
      const intent = letters.startsWith('IMAGE')
        ? 'IMAGE'
        : letters.startsWith('CHAT')
          ? 'CHAT'
          : /\bIMAGE\b/.test(raw) && !/\bCHAT\b/.test(raw)
            ? 'IMAGE'
            : 'CHAT';
      return res.status(200).json({ intent });
    } catch (error) {
      const mapped = mapError(error);
      return res.status(mapped.status).json({ error: mapped.message });
    }
  }

  const messages = normalizeMessages(body.messages);
  if (!messages) {
    return res.status(400).json({ error: 'بيانات الرسائل غير صالحة (الحد الأقصى 20 رسالة و20,000 حرف لكل رسالة).' });
  }

  const attachment = normalizeAttachment(body.attachment);
  if (attachment === null) {
    return res.status(400).json({ error: 'المرفق غير صالح أو يتجاوز الحد المسموح.' });
  }

  const apiKey = process.env.GEMINI_API_KEY || process.env.VITE_GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'مفتاح Gemini API غير مهيأ على الخادم.' });
  }

  const webSearch = body.webSearch !== false;
  const tone = typeof body.settings?.tone === 'string' ? cleanText(body.settings.tone).slice(0, 80) : 'متوازن وودود';
  const custom = typeof body.settings?.customInstructions === 'string' ? cleanText(body.settings.customInstructions).slice(0, 2000) : '';
  const persona = typeof body.settings?.persona === 'string' ? cleanText(body.settings.persona).slice(0, 800) : '';
  const searchNote = webSearch
    ? ' لديك أداة بحث مباشر في Google: استخدمها تلقائياً عندما تحتاج معلومات حديثة أو متغيرة مثل الطقس والأخبار والأسعار والنتائج، واعتمد على نتائجها بدلاً من التخمين.'
    : '';
  const systemInstruction = `أنت Velox AI، مساعد ذكي عربي. أسلوبك: ${tone}.${persona ? ` ${persona}` : ''}${custom ? ` ${custom}` : ''} تاريخ اليوم الحالي هو ${currentDateLine()}. اعتمد هذا التاريخ والوقت الفعليين دائماً ولا تفترض تاريخاً آخر.${searchNote} أجب دائماً باللغة العربية. نسّق ردودك باستخدام Markdown عند الحاجة، وضع الأكواد داخل كتل محددة باللغة.`;

  type Part = { text: string } | { inlineData: { mimeType: string; data: string } };
  const contents: Array<{ role: 'user' | 'model'; parts: Part[] }> = messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  if (attachment) {
    const lastUser = [...contents].reverse().find((c) => c.role === 'user');
    if (lastUser) {
      lastUser.parts.push({ inlineData: { mimeType: attachment.mimeType, data: attachment.data } });
    }
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const result = await generateStable(
      ai,
      {
        contents,
        config: {
          systemInstruction,
          ...(webSearch ? { tools: [{ googleSearch: {} }] } : {}),
        },
      },
      webSearch ? SEARCH_ATTEMPT_TIMEOUT_MS : ATTEMPT_TIMEOUT_MS,
    );
    const raw = typeof result.text === 'string' ? result.text : '';
    if (!raw.trim()) {
      return res.status(502).json({ error: 'لم يصل رد من النموذج. أعد المحاولة.' });
    }
    const text = appendSources(raw, extractSources(result));
    return res.status(200).json({ text });
  } catch (error) {
    const mapped = mapError(error);
    return res.status(mapped.status).json({ error: mapped.message });
  }
}
