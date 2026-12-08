/// <reference types="vite/client" />
import React, { useState, useEffect, useRef } from 'react';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import { LiveVoiceModal } from './LiveVoiceModal';
import { getSpeechRecognition, isSpeechSynthesisSupported, speakText, stopSpeaking } from './lib/speech';

interface Message { id: string; role: 'user' | 'assistant'; content: string; image?: string; imagePrompt?: string; fileName?: string; timestamp: number; }
interface ChatSession { id: string; title: string; messages: Message[]; updatedAt: number; pinned?: boolean; }
interface UserSettings { customInstructions: string; assistantTone: string; theme: 'dark' | 'light'; pinCode: string; }
interface UserAccount { id: string; name: string; password: string; settings: UserSettings; sessions: ChatSession[]; }
interface Attachment { dataUrl: string; base64: string; mimeType: string; name: string; isPdf: boolean; }
interface LoginGuardEntry { count: number; lockUntil: number; }

const STORAGE_KEY = 'velox_ai_accounts_v2';
const ACTIVE_USER_KEY = 'velox_ai_active_user_v2';
const LOGIN_GUARD_KEY = 'velox_ai_login_guard_v1';
const HASH_PREFIX = 'sha256';
const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_MS = 30_000;

const AR_IMAGE_STRONG = [
  'صوره', 'صور', 'صمم', 'تصميم', 'ارسم', 'رسم', 'تخيل', 'رسمه', 'لوحه', 'خلفيه',
  'شعار', 'لوجو', 'بوستر', 'كرتون', 'انمي',
];
// Ambiguous words (e.g. "الولد", "حول الموضوع") are confirmed with the AI intent check first.
const AR_IMAGE_WEAK = ['انشي', 'ولد', 'اعمل', 'سوي', 'حول'];
const EN_IMAGE_STRONG = [
  '3d', '4k', 'illustration', 'render', 'lighting', 'masterpiece', 'draw', 'paint',
  'sketch', 'portrait', 'realistic',
];
const EN_IMAGE_WEAK = ['generate'];

interface ImageStyle { id: string; label: string; prompt: string; }
const IMAGE_STYLES: ImageStyle[] = [
  { id: 'graphic-novel', label: 'رواية مصورة درامية', prompt: 'dramatic graphic novel illustration, bold inked linework, moody high-contrast shading, cinematic framing' },
  { id: 'realistic', label: 'واقعي 8K', prompt: 'photorealistic 8k photography, natural lighting, ultra-detailed textures, sharp focus, shallow depth of field' },
  { id: 'anime', label: 'أنمي سينمائي', prompt: 'cinematic anime art, lush detailed background, dramatic lighting, vibrant colors, dynamic composition' },
  { id: 'logo', label: 'تصميم شعار', prompt: 'minimalist logo design, clean vector style, centered emblem, balanced negative space, professional branding' },
];

function arabicKeywordRegex(words: string[]): RegExp {
  return new RegExp(
    `(?:^|[\\s،,.;:!؟?"'()\\[\\]{}\\-])(?:ال|وال|بال|كال|فال|لل|و|ب|ل|ف|ك)?(?:${words.join('|')})(?=$|[\\s،,.;:!؟?"'()\\[\\]{}\\-])`
  );
}

const AR_STRONG_RE = arabicKeywordRegex(AR_IMAGE_STRONG);
const AR_WEAK_RE = arabicKeywordRegex(AR_IMAGE_WEAK);
const EN_STRONG_RE = new RegExp(`\\b(?:${EN_IMAGE_STRONG.join('|')})\\b`, 'i');
const EN_WEAK_RE = new RegExp(`\\b(?:${EN_IMAGE_WEAK.join('|')})\\b`, 'i');

function normalizeArabic(value: string): string {
  return value
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase();
}

function hasStrongImageKeyword(text: string): boolean {
  const normalized = normalizeArabic(text);
  return AR_STRONG_RE.test(normalized) || EN_STRONG_RE.test(normalized);
}

function hasWeakImageKeyword(text: string): boolean {
  const normalized = normalizeArabic(text);
  return AR_WEAK_RE.test(normalized) || EN_WEAK_RE.test(normalized);
}

function hasArabic(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

function timeGroup(timestamp: number): 'today' | 'yesterday' | 'older' {
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  if (timestamp >= startOfToday) return 'today';
  if (timestamp >= startOfYesterday) return 'yesterday';
  return 'older';
}

async function downloadImage(src: string, baseName: string): Promise<void> {
  const pickExt = (): string => {
    const dataMatch = /^data:image\/([a-z0-9.+-]+)/i.exec(src);
    if (dataMatch) {
      const ext = dataMatch[1].toLowerCase();
      return ext === 'jpeg' ? 'jpg' : ext.split('+')[0];
    }
    const urlMatch = /\.(png|jpe?g|webp|gif)(?:[?#]|$)/i.exec(src);
    return urlMatch ? urlMatch[1].toLowerCase() : 'png';
  };
  const name = `${baseName}.${pickExt()}`;
  try {
    const res = await fetch(src);
    if (!res.ok) throw new Error('fetch failed');
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch {
    window.open(src, '_blank', 'noopener');
  }
}

function randomSalt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashSecret(secret: string, salt?: string): Promise<string> {
  const useSalt = salt || randomSalt();
  return `${HASH_PREFIX}:${useSalt}:${await sha256Hex(`${useSalt}:${secret}`)}`;
}

async function verifySecret(secret: string, stored: string): Promise<boolean> {
  if (!stored) return false;
  const parts = stored.split(':');
  if (parts.length === 3 && parts[0] === HASH_PREFIX) {
    return (await sha256Hex(`${parts[1]}:${secret}`)) === parts[2];
  }
  return secret === stored;
}

function isHashed(value: string): boolean {
  return /^sha256:[a-f0-9]{32}:[a-f0-9]{64}$/i.test(value);
}

function sanitizeText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/javascript:/gi, '');
}

function readLoginGuard(): Record<string, LoginGuardEntry> {
  try { return JSON.parse(localStorage.getItem(LOGIN_GUARD_KEY) || '{}'); } catch { return {}; }
}

function writeLoginGuard(guard: Record<string, LoginGuardEntry>) {
  try { localStorage.setItem(LOGIN_GUARD_KEY, JSON.stringify(guard)); } catch {}
}

function VeloxLogo({ size = 28 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-emerald-400 to-teal-600 font-bold text-white shadow-md shadow-emerald-500/20"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.46) }}
    >
      V
    </span>
  );
}

function MsgAction({ onClick, title, children }: { onClick: () => void; title?: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="rounded-lg px-2 py-1 text-[11px] text-gray-400 transition-colors hover:bg-white/5 hover:text-gray-200"
    >
      {children}
    </button>
  );
}

export default function App() {
  const [accounts, setAccounts] = useState<UserAccount[]>(() => {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]'); } catch { return []; }
  });
  const [activeUserId, setActiveUserId] = useState<string | null>(() => localStorage.getItem(ACTIVE_USER_KEY));
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinFails, setPinFails] = useState(0);
  const [pinLockUntil, setPinLockUntil] = useState(0);
  const [pinDraft, setPinDraft] = useState('');
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [nameInput, setNameInput] = useState('');
  const [passInput, setPassInput] = useState('');
  const [authError, setAuthError] = useState('');
  const [tick, setTick] = useState(Date.now());

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isTempChat, setIsTempChat] = useState(false);
  const [tempMessages, setTempMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [imageMode, setImageMode] = useState(false);
  const [imageStyle, setImageStyle] = useState<string | null>(null);
  const [enhancing, setEnhancing] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [dictating, setDictating] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [revealCounts, setRevealCounts] = useState<Record<string, number>>({});

  const endRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dictationRef = useRef<SpeechRecognition | null>(null);
  const typerRef = useRef<Record<string, number>>({});

  useEffect(() => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(accounts)); } catch {} }, [accounts]);
  useEffect(() => {
    if (activeUserId) localStorage.setItem(ACTIVE_USER_KEY, activeUserId);
    else localStorage.removeItem(ACTIVE_USER_KEY);
  }, [activeUserId]);
  useEffect(() => {
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => () => {
    Object.values(typerRef.current).forEach((timer) => window.clearInterval(timer));
    typerRef.current = {};
  }, []);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [input]);

  const currentUser = accounts.find((a) => a.id === activeUserId) || null;
  const activeSession = currentUser?.sessions.find((s) => s.id === activeSessionId) || null;
  const displayedMessages = isTempChat ? tempMessages : activeSession?.messages || [];

  const guard = readLoginGuard();
  const pendingGuard = guard[sanitizeText(nameInput).trim().toLowerCase()];
  const loginLockRemaining = pendingGuard && pendingGuard.lockUntil > tick ? Math.ceil((pendingGuard.lockUntil - tick) / 1000) : 0;
  const pinLockRemaining = pinLockUntil > tick ? Math.ceil((pinLockUntil - tick) / 1000) : 0;

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [displayedMessages, isLoading, revealCounts]);

  const updateCurrentUser = (updater: (user: UserAccount) => UserAccount) => {
    if (!currentUser) return;
    setAccounts((prev) => prev.map((acc) => (acc.id === currentUser.id ? updater(acc) : acc)));
  };

  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    const cleanName = sanitizeText(nameInput).trim();
    if (!cleanName || !passInput.trim()) return setAuthError('يرجى إدخال الاسم وكلمة المرور');
    const key = cleanName.toLowerCase();

    const currentGuard = readLoginGuard();
    const entry = currentGuard[key];
    const now = Date.now();
    if (entry && entry.lockUntil > now) {
      return setAuthError(`تم قفل الدخول مؤقتاً. أعد المحاولة بعد ${Math.ceil((entry.lockUntil - now) / 1000)} ثانية.`);
    }

    if (authMode === 'register') {
      if (accounts.some((a) => a.name.toLowerCase() === key)) return setAuthError('الاسم مستخدم مسبقاً');
      const newUser: UserAccount = {
        id: Date.now().toString(), name: cleanName,
        password: await hashSecret(passInput),
        settings: { customInstructions: '', assistantTone: 'متوازن وودود', theme: 'dark', pinCode: '' },
        sessions: [],
      };
      delete currentGuard[key];
      writeLoginGuard(currentGuard);
      setAccounts((prev) => [...prev, newUser]);
      setActiveUserId(newUser.id);
      setIsUnlocked(true);
    } else {
      const found = accounts.find((a) => a.name.toLowerCase() === key);
      const ok = found ? await verifySecret(passInput, found.password) : false;
      if (!found || !ok) {
        const count = entry && entry.lockUntil && entry.lockUntil <= now ? 0 : entry?.count || 0;
        const next = count + 1;
        if (next >= MAX_LOGIN_ATTEMPTS) {
          currentGuard[key] = { count: 0, lockUntil: now + LOCK_MS };
          setAuthError('تم قفل الدخول لمدة 30 ثانية بعد 5 محاولات خاطئة.');
        } else {
          currentGuard[key] = { count: next, lockUntil: 0 };
          setAuthError(`بيانات الدخول غير صحيحة. المحاولات المتبقية: ${MAX_LOGIN_ATTEMPTS - next}`);
        }
        writeLoginGuard(currentGuard);
        setTick(now);
        return;
      }
      delete currentGuard[key];
      writeLoginGuard(currentGuard);
      let updatedPassword = found.password;
      if (!isHashed(updatedPassword)) updatedPassword = await hashSecret(passInput);
      let updatedPin = found.settings.pinCode;
      if (updatedPin && !isHashed(updatedPin)) updatedPin = await hashSecret(updatedPin);
      setAccounts((prev) => prev.map((a) => (a.id === found.id ? { ...a, password: updatedPassword, settings: { ...a.settings, pinCode: updatedPin } } : a)));
      setActiveUserId(found.id);
      setIsUnlocked(true);
    }
    setNameInput(''); setPassInput('');
  };

  const handlePinSubmit = async () => {
    if (!currentUser || pinLockRemaining > 0) return;
    const ok = await verifySecret(pinInput, currentUser.settings.pinCode);
    if (!ok) {
      const next = pinFails + 1;
      if (next >= MAX_LOGIN_ATTEMPTS) {
        setPinFails(0);
        setPinLockUntil(Date.now() + LOCK_MS);
        alert('تم قفل الإدخال لمدة 30 ثانية بعد 5 محاولات خاطئة.');
      } else {
        setPinFails(next);
        alert(`رمز خاطئ. المحاولات المتبقية: ${MAX_LOGIN_ATTEMPTS - next}`);
      }
      setPinInput('');
      setTick(Date.now());
      return;
    }
    if (!isHashed(currentUser.settings.pinCode)) {
      const hashed = await hashSecret(pinInput);
      updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, pinCode: hashed } }));
    }
    setPinFails(0);
    setPinLockUntil(0);
    setPinInput('');
    setIsUnlocked(true);
  };

  const applyAttachmentFromFile = (file: File) => {
    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    const isImage = file.type.startsWith('image/');
    if (!isPdf && !isImage) return;
    if (file.size > 15 * 1024 * 1024) {
      alert('حجم الملف كبير. الحد الأقصى 15 ميجابايت.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const base64 = dataUrl.split(',')[1] || '';
      if (!base64) return;
      setAttachment({ dataUrl, base64, mimeType: isPdf ? 'application/pdf' : file.type, name: file.name || 'screenshot.png', isPdf });
    };
    reader.readAsDataURL(file);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    applyAttachmentFromFile(file);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const item = Array.from(e.clipboardData.items).find((it) => it.kind === 'file' && it.type.startsWith('image/'));
    const pasted = item?.getAsFile();
    if (!pasted) return;
    e.preventDefault();
    const ext = (pasted.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const named = pasted.name ? pasted : new File([pasted], `screenshot-${Date.now()}.${ext}`, { type: pasted.type });
    applyAttachmentFromFile(named);
  };

  // ---------- Typewriter ----------
  const stopTyper = (id: string) => {
    const timer = typerRef.current[id];
    if (timer) {
      window.clearInterval(timer);
      delete typerRef.current[id];
    }
  };

  const startTypewriter = (id: string, text: string) => {
    stopTyper(id);
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length === 0) return;
    let shown = 0;
    setRevealCounts((p) => ({ ...p, [id]: 0 }));
    const chunk = Math.max(1, Math.ceil(words.length / 140));
    const timer = window.setInterval(() => {
      shown += chunk;
      if (shown >= words.length) {
        stopTyper(id);
        setRevealCounts((p) => {
          const next = { ...p };
          delete next[id];
          return next;
        });
      } else {
        setRevealCounts((p) => ({ ...p, [id]: shown }));
      }
    }, 24);
    typerRef.current[id] = timer;
  };

  const displayedContent = (m: Message): string => {
    const count = revealCounts[m.id];
    if (m.role !== 'assistant' || typeof count !== 'number') return m.content;
    const words = m.content.split(/\s+/).filter(Boolean);
    return words.slice(0, Math.max(1, count)).join(' ');
  };

  // ---------- Chat + image pipeline ----------
  const postChat = async (body: unknown) => {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && typeof data.error === 'string' && data.error) || `فشل الطلب (${res.status})`);
    return data as { text?: string; intent?: string; error?: string } | null;
  };

  const detectIntent = async (text: string, forceImage = false): Promise<'IMAGE' | 'CHAT'> => {
    if (forceImage || imageMode) return 'IMAGE';
    if (hasStrongImageKeyword(text)) return 'IMAGE';
    try {
      const data = await postChat({ mode: 'intent', text });
      return data?.intent === 'IMAGE' ? 'IMAGE' : 'CHAT';
    } catch {
      // If the classifier is unreachable, fall back to the keyword hint.
      return hasWeakImageKeyword(text) ? 'IMAGE' : 'CHAT';
    }
  };

  const translatePrompt = async (text: string): Promise<string> => {
    try {
      const data = await postChat({ mode: 'translate', text });
      const english = typeof data?.text === 'string' ? data.text.trim() : '';
      return english || text;
    } catch {
      return text;
    }
  };

  const enhanceInputPrompt = async () => {
    const text = input.trim();
    if (!text || enhancing) return;
    setEnhancing(true);
    try {
      const data = await postChat({ mode: 'enhance', text });
      const enhanced = typeof data?.text === 'string' ? data.text.trim() : '';
      if (!enhanced) throw new Error('لم يتم استلام برومبت محسّن.');
      setInput(enhanced);
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (err) {
      alert(err instanceof Error ? err.message : 'تعذّر تحسين البرومبت.');
    } finally {
      setEnhancing(false);
    }
  };

  const generateImageMessage = async (userText: string): Promise<Message> => {
    const style = imageMode ? IMAGE_STYLES.find((s) => s.id === imageStyle) : undefined;
    const base = style ? `${userText} — style: ${style.prompt}` : userText;
    let prompt = base;
    if (hasArabic(base)) prompt = await translatePrompt(base);

    const res = await fetch('/api/image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error((data && typeof data.error === 'string' && data.error) || `فشل توليد الصورة (${res.status})`);
    }
    const src = data && typeof data.image === 'string' ? data.image : '';
    if (!src) throw new Error('لم تُرجع خدمة الصور صورة صالحة.');

    return {
      id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role: 'assistant',
      content: 'تم إنشاء الصورة بناءً على وصفك 🎨',
      image: src,
      imagePrompt: prompt,
      timestamp: Date.now(),
    };
  };

  const requestChat = async (history: Message[], att: Attachment | null): Promise<string> => {
    const data = await postChat({
      messages: history.slice(-10).map((m) => ({ role: m.role, content: m.content })),
      attachment: att ? { mimeType: att.mimeType, data: att.base64, name: att.name } : undefined,
      settings: currentUser ? { tone: currentUser.settings.assistantTone, customInstructions: currentUser.settings.customInstructions } : undefined,
    });
    const reply = data && typeof data.text === 'string' ? data.text.trim() : '';
    if (!reply) throw new Error('لم يصل رد من الخادم. أعد المحاولة.');
    return reply;
  };

  const appendMsg = (sessionId: string | null, msg: Message) => {
    if (isTempChat) {
      setTempMessages((p) => [...p, msg]);
    } else if (sessionId) {
      updateCurrentUser((u) => ({
        ...u,
        sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, msg], updatedAt: Date.now() } : s)),
      }));
    }
  };

  const runAssistantReply = async (
    sessionId: string | null,
    history: Message[],
    att: Attachment | null,
    forceImage = false,
  ): Promise<string> => {
    const question = [...history].reverse().find((m) => m.role === 'user')?.content || '';
    setIsLoading(true);
    setStatusText('جارٍ التفكير...');
    try {
      const intent = att ? 'CHAT' : await detectIntent(question, forceImage);
      if (intent === 'IMAGE') {
        setStatusText('جارٍ إنشاء الصورة... قد يستغرق الأمر لحظات');
        const botMsg = await generateImageMessage(question);
        appendMsg(sessionId, botMsg);
        return botMsg.content;
      }
      const reply = await requestChat(history, att);
      const botMsg: Message = {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'assistant',
        content: reply,
        timestamp: Date.now(),
      };
      appendMsg(sessionId, botMsg);
      startTypewriter(botMsg.id, reply);
      return reply;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'حاول مرة أخرى';
      const errMsg: Message = {
        id: `err-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'assistant',
        content: `⚠️ خطأ: ${sanitizeText(message)}`,
        timestamp: Date.now(),
      };
      appendMsg(sessionId, errMsg);
      return '';
    } finally {
      setIsLoading(false);
      setStatusText('');
    }
  };

  const sendMessage = async (rawText: string, att: Attachment | null): Promise<string> => {
    if (!currentUser) return '';
    const question = sanitizeText(rawText).trim() || 'حلّل هذا الملف من فضلك.';
    const userMsg: Message = {
      id: `usr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role: 'user',
      content: question,
      image: att && !att.isPdf ? att.dataUrl : undefined,
      fileName: att?.isPdf ? att.name : undefined,
      timestamp: Date.now(),
    };
    const history = [...displayedMessages, userMsg];
    let sessionId = activeSessionId;

    if (isTempChat) {
      setTempMessages(history);
    } else if (!sessionId) {
      sessionId = `s-${Date.now()}`;
      const sid = sessionId;
      setActiveSessionId(sid);
      updateCurrentUser((u) => ({
        ...u,
        sessions: [{ id: sid, title: question.slice(0, 40), messages: history, updatedAt: Date.now() }, ...u.sessions],
      }));
    } else {
      const sid = sessionId;
      updateCurrentUser((u) => ({
        ...u,
        sessions: u.sessions.map((s) => (s.id === sid ? { ...s, messages: history, updatedAt: Date.now() } : s)),
      }));
    }

    return runAssistantReply(sessionId, history, att);
  };

  const handleSend = async () => {
    if (isLoading || !currentUser) return;
    const trimmed = input.trim();
    if (!trimmed && !attachment) return;
    const att = attachment;
    setInput('');
    setAttachment(null);
    await sendMessage(trimmed, att);
  };

  const regenerate = async (assistantId: string) => {
    if (isLoading || !currentUser) return;
    const list = displayedMessages;
    const idx = list.findIndex((m) => m.id === assistantId);
    if (idx < 1) return;
    const history = list.slice(0, idx);
    if (history.length === 0 || history[history.length - 1].role !== 'user') return;
    const wasImage = Boolean(list[idx].image);

    stopTyper(assistantId);
    setRevealCounts((p) => {
      const next = { ...p };
      delete next[assistantId];
      return next;
    });

    if (isTempChat) {
      setTempMessages(history);
    } else if (activeSessionId) {
      const sid = activeSessionId;
      updateCurrentUser((u) => ({
        ...u,
        sessions: u.sessions.map((s) => (s.id === sid ? { ...s, messages: history, updatedAt: Date.now() } : s)),
      }));
    }

    await runAssistantReply(activeSessionId, history, null, wasImage);
  };

  const copyMessage = async (m: Message) => {
    try {
      await navigator.clipboard.writeText(m.image ? m.imagePrompt || m.content : m.content);
      setCopiedId(m.id);
      setTimeout(() => setCopiedId((cur) => (cur === m.id ? null : cur)), 1600);
    } catch {
      alert('تعذّر النسخ إلى الحافظة.');
    }
  };

  const toggleDictation = () => {
    if (dictating) {
      try { dictationRef.current?.stop(); } catch {}
      return;
    }
    const Recognition = getSpeechRecognition();
    if (!Recognition) {
      alert('متصفحك لا يدعم الإملاء الصوتي. جرّب Chrome أو Edge.');
      return;
    }
    const recognition = new Recognition();
    dictationRef.current = recognition;
    recognition.lang = 'ar-SA';
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;
    recognition.onresult = (event) => {
      let transcript = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) transcript += event.results[i][0].transcript;
      }
      const clean = sanitizeText(transcript).trim();
      if (clean) setInput((prev) => (prev.trim() ? `${prev.trim()} ${clean}` : clean));
    };
    recognition.onend = () => setDictating(false);
    recognition.onerror = () => setDictating(false);
    try {
      recognition.start();
      setDictating(true);
    } catch {
      setDictating(false);
    }
  };

  const toggleSpeak = (message: Message) => {
    if (!isSpeechSynthesisSupported()) {
      alert('متصفحك لا يدعم قراءة النصوص صوتياً.');
      return;
    }
    if (speakingId === message.id) {
      stopSpeaking();
      setSpeakingId(null);
      return;
    }
    stopSpeaking();
    setSpeakingId(message.id);
    const ok = speakText(message.content, { onEnd: () => setSpeakingId(null), onError: () => setSpeakingId(null) });
    if (!ok) setSpeakingId(null);
  };

  const commitRename = (id: string) => {
    const title = sanitizeText(renameValue).trim().slice(0, 60);
    if (title) updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === id ? { ...s, title } : s)) }));
    setRenamingId(null);
  };

  const savePinDraft = async () => {
    const value = pinDraft.trim();
    if (!/^\d{4,6}$/.test(value)) {
      alert('رمز PIN يجب أن يتكوّن من 4 إلى 6 أرقام.');
      return;
    }
    const hashed = await hashSecret(value);
    updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, pinCode: hashed } }));
    setPinDraft('');
    alert('تم حفظ رمز القفل بشكل مشفّر.');
  };

  const startNewChat = () => {
    setIsTempChat(false);
    setActiveSessionId(null);
    setSidebarOpen(false);
  };

  const startTempChat = () => {
    setIsTempChat(true);
    setTempMessages([]);
    setSidebarOpen(false);
  };

  if (!currentUser) {
    return (
      <div dir="rtl" className="flex min-h-screen items-center justify-center bg-[#212121] p-4 text-[#ececec]">
        <div className="w-full max-w-sm space-y-5">
          <div className="space-y-2 text-center">
            <div className="flex justify-center"><VeloxLogo size={52} /></div>
            <h1 className="font-display text-2xl font-bold text-white">Velox AI</h1>
            <p className="text-xs text-gray-400">مساعدك الذكي للمحادثة وتوليد الصور</p>
          </div>
          <form onSubmit={handleAuth} className="space-y-3 rounded-2xl border border-white/10 bg-[#171717] p-5">
            <input
              type="text"
              placeholder="اسم المستخدم"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-[#2f2f2f] px-4 py-2.5 text-sm text-[#ececec] placeholder:text-gray-500 focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
            />
            <input
              type="password"
              placeholder="كلمة المرور"
              value={passInput}
              onChange={(e) => setPassInput(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-[#2f2f2f] px-4 py-2.5 text-sm text-[#ececec] placeholder:text-gray-500 focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
            />
            {authError && <p className="text-xs text-red-400">{authError}</p>}
            {loginLockRemaining > 0 && <p className="text-xs text-amber-400">🔒 الدخول مقفل — انتظر {loginLockRemaining} ثانية.</p>}
            <button
              type="submit"
              disabled={loginLockRemaining > 0}
              className="w-full rounded-xl bg-emerald-600 py-2.5 text-sm font-medium text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {authMode === 'login' ? 'تسجيل الدخول' : 'إنشاء حساب جديد'}
            </button>
          </form>
          {accounts.length > 0 && authMode === 'login' && (
            <div className="flex flex-wrap gap-2 border-t border-white/10 pt-2">
              {accounts.map((acc) => (
                <button key={acc.id} onClick={() => setNameInput(acc.name)} className="rounded-lg bg-[#2f2f2f] px-3 py-1 text-xs text-gray-300 hover:bg-[#3a3a3a]">{acc.name}</button>
              ))}
            </div>
          )}
          <button onClick={() => { setAuthMode(authMode === 'login' ? 'register' : 'login'); setAuthError(''); }} className="w-full text-center text-xs text-emerald-400 hover:text-emerald-300">
            {authMode === 'login' ? 'إنشاء حساب جديد' : 'العودة لتسجيل الدخول'}
          </button>
          <p className="text-center text-[10px] text-gray-500">كلمات المرور ورموز PIN محفوظة بصيغة SHA-256 مشفّرة.</p>
        </div>
      </div>
    );
  }

  if (currentUser.settings.pinCode && !isUnlocked) {
    return (
      <div dir="rtl" className="flex min-h-screen items-center justify-center bg-[#212121] p-4 text-[#ececec]">
        <div className="w-full max-w-sm space-y-4 rounded-2xl border border-white/10 bg-[#171717] p-6 text-center">
          <div className="flex justify-center"><VeloxLogo size={44} /></div>
          <h2 className="text-lg font-bold text-white">🔒 أدخل رمز PIN</h2>
          <input
            type="password"
            maxLength={6}
            inputMode="numeric"
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handlePinSubmit()}
            className="w-full rounded-xl border border-white/10 bg-[#2f2f2f] px-4 py-2 text-center text-[#ececec] focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
          />
          {pinLockRemaining > 0 && <p className="text-xs text-amber-400">🔒 الإدخال مقفل — انتظر {pinLockRemaining} ثانية.</p>}
          <div className="flex gap-2">
            <button onClick={handlePinSubmit} disabled={pinLockRemaining > 0} className="flex-1 rounded-xl bg-emerald-600 py-2 text-sm text-white hover:bg-emerald-500 disabled:opacity-50">فتح</button>
            <button onClick={() => setActiveUserId(null)} className="rounded-xl bg-[#2f2f2f] px-4 py-2 text-xs text-gray-300 hover:bg-[#3a3a3a]">خروج</button>
          </div>
        </div>
      </div>
    );
  }

  const filteredSessions = currentUser.sessions
    .filter((s) => s.title.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt);
  const pinnedSessions = filteredSessions.filter((s) => s.pinned);
  const grouped: Record<'today' | 'yesterday' | 'older', ChatSession[]> = { today: [], yesterday: [], older: [] };
  filteredSessions.filter((s) => !s.pinned).forEach((s) => grouped[timeGroup(s.updatedAt)].push(s));

  const renderSessionRow = (s: ChatSession) => (
    <div
      key={s.id}
      onClick={() => { setIsTempChat(false); setActiveSessionId(s.id); setSidebarOpen(false); }}
      className={`group flex cursor-pointer items-center gap-1 rounded-lg px-2.5 py-2 text-[13px] transition-colors ${
        !isTempChat && activeSessionId === s.id ? 'bg-[#2f2f2f] text-white' : 'text-[#ececec]/85 hover:bg-[#2f2f2f]'
      }`}
    >
      {renamingId === s.id ? (
        <input
          autoFocus
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commitRename(s.id);
            if (e.key === 'Escape') setRenamingId(null);
          }}
          onBlur={() => commitRename(s.id)}
          className="min-w-0 flex-1 rounded-md border border-white/10 bg-[#212121] px-2 py-0.5 text-xs text-[#ececec] focus:outline-none"
        />
      ) : (
        <span className="min-w-0 flex-1 truncate">
          {s.pinned ? '📌 ' : ''}{s.title}
        </span>
      )}
      <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex" onClick={(e) => e.stopPropagation()}>
        <button title="إعادة تسمية" onClick={() => { setRenamingId(s.id); setRenameValue(s.title); }} className="rounded px-1 text-[11px] opacity-70 hover:opacity-100">✏️</button>
        <button title={s.pinned ? 'إلغاء التثبيت' : 'تثبيت'} onClick={() => updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((x) => (x.id === s.id ? { ...x, pinned: !x.pinned } : x)) }))} className="rounded px-1 text-[11px] opacity-70 hover:opacity-100">{s.pinned ? '📍' : '📌'}</button>
        <button title="حذف" onClick={() => { if (activeSessionId === s.id) setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: u.sessions.filter((x) => x.id !== s.id) })); }} className="rounded px-1 text-[11px] opacity-70 hover:opacity-100">🗑️</button>
      </div>
    </div>
  );

  const sectionLabel = (text: string) => (
    <div className="px-2 pb-1 pt-3 text-[11px] font-medium text-gray-500">{text}</div>
  );

  return (
    <div dir="rtl" className="flex h-screen overflow-hidden bg-[#212121] text-[#ececec]">
      {sidebarOpen && <div className="fixed inset-0 z-30 bg-black/50 md:hidden" onClick={() => setSidebarOpen(false)} />}
      <aside className={`fixed inset-y-0 right-0 z-40 flex w-[260px] flex-col bg-[#171717] transition-transform duration-200 md:static md:translate-x-0 ${sidebarOpen ? 'translate-x-0' : 'translate-x-full md:translate-x-0'}`}>
        <div className="flex items-center gap-2 px-4 pb-1 pt-4">
          <VeloxLogo size={30} />
          <span className="font-display text-[15px] font-semibold text-white">Velox AI</span>
        </div>

        <div className="space-y-2 p-3">
          <button
            onClick={startNewChat}
            className="flex w-full items-center justify-between rounded-xl border border-white/10 px-3 py-2 text-sm text-[#ececec] transition-colors hover:bg-[#2f2f2f]"
          >
            <span>محادثة جديدة</span>
            <span className="text-lg leading-none">+</span>
          </button>
          <button
            onClick={startTempChat}
            className={`w-full rounded-xl px-3 py-1.5 text-xs transition-colors ${isTempChat ? 'bg-[#2f2f2f] text-amber-300' : 'text-gray-400 hover:bg-[#2f2f2f]'}`}
          >
            👻 دردشة مؤقتة (بدون حفظ)
          </button>
          <div className="relative">
            <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-gray-500">🔍</span>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="بحث في المحادثات"
              className="w-full rounded-lg bg-[#2f2f2f] py-1.5 pl-3 pr-8 text-xs text-[#ececec] placeholder:text-gray-500 focus:outline-none focus:ring-1 focus:ring-white/15"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-2 pb-2">
          {pinnedSessions.length > 0 && (
            <>
              {sectionLabel('المثبتة')}
              {pinnedSessions.map(renderSessionRow)}
            </>
          )}
          {grouped.today.length > 0 && (
            <>
              {sectionLabel('اليوم')}
              {grouped.today.map(renderSessionRow)}
            </>
          )}
          {grouped.yesterday.length > 0 && (
            <>
              {sectionLabel('أمس')}
              {grouped.yesterday.map(renderSessionRow)}
            </>
          )}
          {grouped.older.length > 0 && (
            <>
              {sectionLabel('السابقة')}
              {grouped.older.map(renderSessionRow)}
            </>
          )}
          {filteredSessions.length === 0 && (
            <p className="px-2 py-6 text-center text-xs text-gray-500">لا توجد محادثات بعد.</p>
          )}
        </div>

        <div className="space-y-1 border-t border-white/10 p-2">
          <div className="flex items-center justify-between px-2 py-1">
            <span className="min-w-0 truncate text-xs font-medium text-gray-300">👤 {currentUser.name}</span>
            <button
              onClick={() => setSettingsOpen(true)}
              title="الإعدادات والأمان"
              className="rounded-lg px-2 py-1 text-sm text-gray-400 transition-colors hover:bg-[#2f2f2f] hover:text-white"
            >
              ⚙️
            </button>
          </div>
          <button
            onClick={() => { setActiveUserId(null); setIsUnlocked(false); stopSpeaking(); setSpeakingId(null); setIsTempChat(false); }}
            className="w-full rounded-lg px-3 py-1.5 text-left text-xs text-red-400 transition-colors hover:bg-red-500/10"
          >
            ↩ تسجيل الخروج
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2 px-3 md:px-4">
          <button
            onClick={() => setSidebarOpen(true)}
            className="rounded-lg px-2 py-1.5 text-sm text-gray-300 hover:bg-[#2f2f2f] md:hidden"
            aria-label="القائمة"
          >
            ☰
          </button>
          <div className="flex-1 text-center text-[13px] font-medium text-gray-400">
            Velox AI {isTempChat && <span className="text-amber-400/90">· مؤقتة</span>}
          </div>
          {currentUser.settings.pinCode ? (
            <button onClick={() => setIsUnlocked(false)} title="قفل الشاشة" className="rounded-lg px-2 py-1.5 text-sm text-gray-300 hover:bg-[#2f2f2f]">🔒</button>
          ) : (
            <span className="w-8" />
          )}
        </header>

        <main className="flex-1 overflow-y-auto">
          <div className="mx-auto flex min-h-full max-w-3xl flex-col px-4 pb-6 pt-4">
            {displayedMessages.length === 0 && !isLoading ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 py-16 text-center">
                <VeloxLogo size={52} />
                <h2 className="font-display text-2xl font-semibold text-white">كيف يمكنني مساعدتك؟</h2>
                <p className="max-w-md text-sm leading-relaxed text-gray-400">
                  مرحباً {currentUser.name} — اكتب رسالتك أو اسأل سؤالاً، ارفع صورة أو ملف PDF للتحليل،
                  أو اطلب صورة بكلماتك العادية وسيتم رسمها تلقائياً.
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-6">
                {displayedMessages.map((m) =>
                  m.role === 'user' ? (
                    <div key={m.id} className="flex justify-start">
                      <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-3xl bg-[#2f2f2f] px-5 py-2.5 text-[15px] leading-relaxed text-[#ececec]">
                        {m.content}
                        {m.image && (
                          <img src={m.image} alt={m.fileName || 'مرفق'} className="mt-2 max-h-60 max-w-full rounded-xl border border-white/10 object-contain" />
                        )}
                        {m.fileName && (
                          <div className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-black/25 px-2.5 py-1 text-xs text-gray-200">📄 {m.fileName}</div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div key={m.id} className="flex items-start gap-3">
                      <VeloxLogo size={28} />
                      <div className="min-w-0 flex-1">
                        {m.image ? (
                          <>
                            <p className="mb-2 text-[15px] leading-relaxed text-[#ececec]">{m.content}</p>
                            <div className="w-fit max-w-full overflow-hidden rounded-2xl border border-white/10 bg-[#171717]">
                              <img src={m.image} alt={m.imagePrompt || 'صورة مولّدة'} className="block max-h-[480px] w-auto max-w-full object-contain" />
                              <div className="flex items-center justify-between gap-3 border-t border-white/10 px-3 py-2">
                                <span dir="ltr" title={m.imagePrompt} className="truncate text-[11px] text-gray-400">{m.imagePrompt}</span>
                                <button
                                  onClick={() => downloadImage(m.image!, `velox-image-${m.id}`)}
                                  className="flex shrink-0 items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-xs font-semibold text-black transition-colors hover:bg-gray-200"
                                >
                                  ⬇ تحميل
                                </button>
                              </div>
                            </div>
                          </>
                        ) : (
                          <div className="text-[15px] leading-relaxed text-[#ececec]">
                            <MarkdownRenderer content={displayedContent(m)} />
                            {revealCounts[m.id] !== undefined && (
                              <span className="ml-0.5 inline-block h-4 w-[3px] animate-pulse bg-gray-300 align-middle" />
                            )}
                          </div>
                        )}
                        <div className="mt-1.5 flex items-center gap-0.5">
                          <MsgAction onClick={() => copyMessage(m)} title="نسخ الرد">
                            {copiedId === m.id ? '✓ تم النسخ' : '📋 نسخ'}
                          </MsgAction>
                          <MsgAction onClick={() => toggleSpeak(m)} title={speakingId === m.id ? 'إيقاف القراءة' : 'قراءة الرد صوتياً'}>
                            {speakingId === m.id ? '⏹ إيقاف' : '🔊 استماع'}
                          </MsgAction>
                          <MsgAction onClick={() => regenerate(m.id)} title="إعادة التوليد">🔄 إعادة</MsgAction>
                        </div>
                      </div>
                    </div>
                  ),
                )}
                {isLoading && (
                  <div className="flex items-start gap-3">
                    <VeloxLogo size={28} />
                    <div className="flex items-center gap-2 pt-1.5 text-xs text-gray-400">
                      <span className="flex gap-1">
                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-gray-400 [animation-delay:-0.3s]" />
                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-gray-400 [animation-delay:-0.15s]" />
                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-gray-400" />
                      </span>
                      <span>{statusText || 'جارٍ التفكير...'}</span>
                    </div>
                  </div>
                )}
                <div ref={endRef} />
              </div>
            )}
          </div>
        </main>

        <footer className="shrink-0 px-3 pb-3 md:px-4 md:pb-4">
          <div className="mx-auto max-w-3xl">
            {imageMode && (
              <div className="mb-2 flex flex-wrap items-center gap-1.5 rounded-2xl border border-white/10 bg-[#2a2a2a] px-2.5 py-1.5 shadow-lg shadow-black/10">
                <span className="px-1 text-[11px] text-gray-400">🎨 نمط الصورة</span>
                {IMAGE_STYLES.map((style) => (
                  <button
                    key={style.id}
                    onClick={() => setImageStyle((cur) => (cur === style.id ? null : style.id))}
                    className={`rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                      imageStyle === style.id
                        ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-300'
                        : 'border-white/10 text-gray-400 hover:bg-white/5 hover:text-gray-200'
                    }`}
                  >
                    {style.label}
                  </button>
                ))}
              </div>
            )}
            {attachment && (
              <div className="mb-2 flex items-center gap-2">
                {attachment.isPdf ? (
                  <div className="flex items-center gap-1.5 rounded-xl border border-white/10 bg-[#2f2f2f] px-3 py-2 text-xs text-gray-200">📄 {attachment.name}</div>
                ) : (
                  <img src={attachment.dataUrl} alt="معاينة المرفق" className="h-16 w-16 rounded-xl border border-white/10 object-cover" />
                )}
                <button onClick={() => setAttachment(null)} title="إلغاء المرفق" className="flex h-7 w-7 items-center justify-center rounded-full bg-[#2f2f2f] text-xs text-gray-300 hover:bg-[#3a3a3a]">✕</button>
              </div>
            )}
            <div className="rounded-[28px] border border-white/10 bg-[#2f2f2f] px-2.5 py-2 shadow-lg shadow-black/20">
              <div className="flex items-end gap-1">
                <button
                  onClick={() => fileInputRef.current?.click()}
                  title="إرفاق صورة أو ملف PDF"
                  className="mb-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-lg text-gray-400 transition-colors hover:bg-white/5 hover:text-white"
                >
                  +
                </button>
                <input ref={fileInputRef} type="file" accept="image/*,application/pdf" onChange={handleFileSelect} className="hidden" />
                <button
                  onClick={() => setImageMode((v) => !v)}
                  title={imageMode ? 'وضع إنشاء الصور مفعّل' : 'تبديل إنشاء صورة'}
                  className={`mb-1 flex h-8 shrink-0 items-center gap-1 rounded-full px-2.5 text-sm transition-colors ${
                    imageMode
                      ? 'border border-emerald-500/40 bg-emerald-500/20 text-emerald-300'
                      : 'text-gray-400 hover:bg-white/5 hover:text-white'
                  }`}
                >
                  🎨
                </button>
                <button
                  onClick={enhanceInputPrompt}
                  disabled={enhancing || !input.trim()}
                  title={enhancing ? 'جارٍ تحسين البرومبت...' : 'تحسين البرومبت بالذكاء الاصطناعي'}
                  className={`mb-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-base transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                    enhancing ? 'animate-pulse text-amber-300' : 'text-gray-400 hover:bg-white/5 hover:text-white'
                  }`}
                >
                  ✨
                </button>
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void handleSend();
                    }
                  }}
                  onPaste={handlePaste}
                  placeholder={imageMode ? 'صف الصورة التي تريد إنشاءها...' : 'اكتب رسالة إلى Velox AI...'}
                  className="max-h-48 flex-1 resize-none bg-transparent px-1 py-2 text-[15px] leading-relaxed text-[#ececec] placeholder:text-gray-500 focus:outline-none"
                />
                <button
                  onClick={toggleDictation}
                  title={dictating ? 'إيقاف الإملاء الصوتي' : 'إملاء صوتي'}
                  className={`mb-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-base transition-colors ${dictating ? 'text-red-400' : 'text-gray-400 hover:bg-white/5 hover:text-white'}`}
                >
                  {dictating ? '⏹' : '🎤'}
                </button>
                <button
                  onClick={() => { stopSpeaking(); setSpeakingId(null); setLiveOpen(true); }}
                  title="محادثة صوتية مباشرة"
                  className="mb-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-base text-gray-400 transition-colors hover:bg-white/5 hover:text-white"
                >
                  📞
                </button>
                <button
                  onClick={handleSend}
                  disabled={isLoading || (!input.trim() && !attachment)}
                  title="إرسال"
                  className="mb-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white text-base font-bold text-black transition-opacity hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-30"
                >
                  ↑
                </button>
              </div>
            </div>
            <p className="mt-2 text-center text-[11px] text-gray-500">Velox AI قد يرتكب أخطاء. تحقّق من المعلومات المهمة.</p>
          </div>
        </footer>
      </div>

      {settingsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-md space-y-3 rounded-2xl border border-white/10 bg-[#171717] p-5 text-sm text-[#ececec]">
            <div className="flex items-center justify-between border-b border-white/10 pb-2">
              <h2 className="text-base font-bold">⚙️ الإعدادات والأمان</h2>
              <button onClick={() => setSettingsOpen(false)} className="rounded px-2 text-gray-400 hover:text-white">✕</button>
            </div>
            <div>
              <label className="mb-1 block text-xs text-gray-400">التعليمات المخصصة:</label>
              <textarea
                rows={2}
                value={currentUser.settings.customInstructions}
                onChange={(e) => updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, customInstructions: e.target.value } }))}
                className="w-full rounded-lg border border-white/10 bg-[#2f2f2f] p-2 text-xs text-[#ececec] focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-gray-400">رمز قفل PIN (مشفّر SHA-256):</label>
              <input
                type="password"
                maxLength={6}
                inputMode="numeric"
                value={pinDraft}
                onChange={(e) => setPinDraft(e.target.value)}
                placeholder={currentUser.settings.pinCode ? 'مضبوط ✓ — أدخل رقماً جديداً' : 'اختياري'}
                className="mb-1 w-full rounded-lg border border-white/10 bg-[#2f2f2f] p-2 text-xs text-[#ececec] focus:outline-none"
              />
              <div className="flex gap-1">
                <button onClick={savePinDraft} className="flex-1 rounded-lg bg-emerald-600 py-1 text-xs text-white hover:bg-emerald-500">حفظ الرمز</button>
                {currentUser.settings.pinCode && (
                  <button
                    onClick={() => { updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, pinCode: '' } })); setIsUnlocked(true); setPinInput(''); }}
                    className="rounded-lg bg-red-600/30 px-2 py-1 text-xs text-red-300 hover:bg-red-600/40"
                  >
                    إزالة
                  </button>
                )}
              </div>
            </div>
            <div className="flex gap-2 border-t border-white/10 pt-2">
              <button
                onClick={() => {
                  const a = document.createElement('a');
                  a.href = URL.createObjectURL(new Blob([JSON.stringify(currentUser)]));
                  a.download = 'velox-backup.json';
                  a.click();
                }}
                className="rounded-lg bg-blue-600/20 px-3 py-1.5 text-xs text-blue-300 hover:bg-blue-600/30"
              >
                تصدير نسخة
              </button>
              <button
                onClick={() => { if (confirm('حذف كل السجل؟')) { setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: [] })); } }}
                className="rounded-lg bg-red-600/20 px-3 py-1.5 text-xs text-red-300 hover:bg-red-600/30"
              >
                حذف السجل
              </button>
              <button onClick={() => setSettingsOpen(false)} className="mr-auto rounded-lg bg-emerald-600 px-4 py-1.5 text-xs text-white hover:bg-emerald-500">تم</button>
            </div>
          </div>
        </div>
      )}

      {liveOpen && (
        <LiveVoiceModal onClose={() => setLiveOpen(false)} onSend={(text) => sendMessage(text, null)} />
      )}
    </div>
  );
}
