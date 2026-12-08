/// <reference types="vite/client" />
import React, { useState, useEffect, useRef } from 'react';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import { LiveVoiceModal } from './LiveVoiceModal';
import { getSpeechRecognition, isSpeechSynthesisSupported, speakText, stopSpeaking } from './lib/speech';

interface Message { id: string; role: 'user' | 'assistant'; content: string; image?: string; fileName?: string; timestamp: number; }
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

const AR_IMAGE_KEYWORDS = ['صورة', 'صوره', 'صور', 'صمم', 'تصميم', 'ارسم', 'أرسم', 'رسم', 'رسمة', 'رسمه', 'تخيل', 'انشئ', 'أنشئ', 'ولّد', 'ولد', 'اعمل', 'سوي', 'خلي', 'حول', 'حوّل', 'لوحة', 'لوحه', 'خلفية', 'خلفيه', 'شعار', 'لوجو', 'بوستر', 'كرتون', 'انمي', 'أنمي'];
const EN_IMAGE_KEYWORDS = ['3d', '4k', 'illustration', 'render', 'lighting', 'masterpiece', 'draw', 'generate', 'paint', 'sketch', 'portrait', 'realistic'];
const AR_IMAGE_RE = new RegExp(`(?:^|[^\\u0621-\\u064A])(?:و|ف|ب|ك|ل|ال)?(?:${AR_IMAGE_KEYWORDS.join('|')})`, 'i');
const EN_IMAGE_RE = new RegExp(`(^|[^a-z0-9])(${EN_IMAGE_KEYWORDS.join('|')})(?=$|[^a-z0-9])`, 'i');

function hasImageKeyword(text: string): boolean {
  return AR_IMAGE_RE.test(text) || EN_IMAGE_RE.test(text);
}

async function detectImageIntent(userText: string): Promise<boolean> {
  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'intent', text: userText }),
    });
    const data = await res.json().catch(() => null);
    return Boolean(data && data.intent === 'IMAGE');
  } catch {
    return false;
  }
}

function stripArabic(value: string): string {
  return value.replace(/[\u0600-\u06FF]/g, '').replace(/\s+/g, ' ').trim();
}

async function translateImagePrompt(userText: string): Promise<string> {
  try {
    const translateRes = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'translate', text: userText }),
    });
    const translateData = await translateRes.json().catch(() => null);
    const cleaned = translateRes.ok && translateData && typeof translateData.text === 'string' ? stripArabic(translateData.text) : '';
    if (cleaned) return cleaned;
  } catch {}

  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=${encodeURIComponent(userText)}`;
    const res = await fetch(url);
    const data = await res.json().catch(() => null);
    const segments = Array.isArray(data) && Array.isArray(data[0]) ? (data[0] as unknown[]) : [];
    const translated = segments.map((seg) => (Array.isArray(seg) ? String(seg[0] ?? '') : '')).join(' ');
    const cleaned = stripArabic(translated);
    if (cleaned) return cleaned;
  } catch {}

  return stripArabic(userText) || 'digital artwork, highly detailed, vibrant colors';
}

async function generateHordeImage(userPrompt: string, patch: (next: Partial<Message>) => void): Promise<void> {
  try {
    const english = await translateImagePrompt(userPrompt);

    const submitRes = await fetch('/api/horde', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'generate', prompt: english }),
    });
    const submitData = await submitRes.json().catch(() => null);
    if (!submitRes.ok || !submitData || typeof submitData.id !== 'string') {
      throw new Error((submitData && typeof submitData.error === 'string' && submitData.error) || `فشل إرسال طلب الرسم (${submitRes.status})`);
    }
    const jobId = submitData.id;

    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const statusRes = await fetch('/api/horde', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'status', id: jobId }),
      });
      const status = await statusRes.json().catch(() => null);
      if (!statusRes.ok || !status) {
        throw new Error((status && typeof status.error === 'string' && status.error) || `تعذّر فحص حالة الرسم (${statusRes.status})`);
      }
      if (status.done && typeof status.img === 'string' && status.img) {
        patch({ content: `🖼️ الصورة جاهزة — الوصف الإنجليزي المستخدم:\n\n${english}`, image: status.img });
        return;
      }
    }
    throw new Error('انتهت مهلة الانتظار (4 دقائق). جرّب مرة أخرى.');
  } catch (err) {
    const message = err instanceof Error ? err.message : 'حاول مرة أخرى';
    patch({ content: `⚠️ خطأ في توليد الصورة: ${sanitizeText(message)}` });
  }
}

function readLoginGuard(): Record<string, LoginGuardEntry> {
  try { return JSON.parse(localStorage.getItem(LOGIN_GUARD_KEY) || '{}'); } catch { return {}; }
}

function writeLoginGuard(guard: Record<string, LoginGuardEntry>) {
  try { localStorage.setItem(LOGIN_GUARD_KEY, JSON.stringify(guard)); } catch {}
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
  const [drawMode, setDrawMode] = useState(false);
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [dictating, setDictating] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dictationRef = useRef<SpeechRecognition | null>(null);

  useEffect(() => { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(accounts)); } catch {} }, [accounts]);
  useEffect(() => {
    if (activeUserId) localStorage.setItem(ACTIVE_USER_KEY, activeUserId);
    else localStorage.removeItem(ACTIVE_USER_KEY);
  }, [activeUserId]);
  useEffect(() => {
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const currentUser = accounts.find((a) => a.id === activeUserId) || null;
  const activeSession = currentUser?.sessions.find((s) => s.id === activeSessionId) || null;
  const displayedMessages = isTempChat ? tempMessages : activeSession?.messages || [];

  const guard = readLoginGuard();
  const pendingGuard = guard[sanitizeText(nameInput).trim().toLowerCase()];
  const loginLockRemaining = pendingGuard && pendingGuard.lockUntil > tick ? Math.ceil((pendingGuard.lockUntil - tick) / 1000) : 0;
  const pinLockRemaining = pinLockUntil > tick ? Math.ceil((pinLockUntil - tick) / 1000) : 0;

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [displayedMessages, isLoading]);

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

  const handlePaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const item = Array.from(e.clipboardData.items).find((it) => it.kind === 'file' && it.type.startsWith('image/'));
    const pasted = item?.getAsFile();
    if (!pasted) return;
    e.preventDefault();
    const ext = (pasted.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const named = pasted.name ? pasted : new File([pasted], `screenshot-${Date.now()}.${ext}`, { type: pasted.type });
    applyAttachmentFromFile(named);
  };

  const sendMessage = async (rawText: string, att: Attachment | null): Promise<string> => {
    if (!currentUser) return '';
    const question = sanitizeText(rawText).trim() || 'حلّل هذا الملف من فضلك.';
    const userMsg: Message = {
      id: Date.now().toString(),
      role: 'user',
      content: question,
      image: att && !att.isPdf ? att.dataUrl : undefined,
      fileName: att?.isPdf ? att.name : undefined,
      timestamp: Date.now(),
    };
    let sessionId = activeSessionId;
    const historyForAI = [...displayedMessages, userMsg];

    if (isTempChat) setTempMessages(historyForAI);
    else if (!sessionId) {
      sessionId = Date.now().toString();
      setActiveSessionId(sessionId);
      updateCurrentUser((u) => ({ ...u, sessions: [{ id: sessionId!, title: question.slice(0, 35), messages: historyForAI, updatedAt: Date.now() }, ...u.sessions] }));
    } else {
      updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: historyForAI, updatedAt: Date.now() } : s)) }));
    }

    const wantsImage = !att && (drawMode || hasImageKeyword(question) || (await detectImageIntent(question)));
    if (wantsImage) {
      const placeholder: Message = {
        id: (Date.now() + 1).toString(),
        role: 'assistant',
        content: '🎨 جاري رسم الصورة عبر AI Horde (قد يستغرق 30-50 ثانية)...',
        timestamp: Date.now(),
      };
      if (isTempChat) setTempMessages((p) => [...p, placeholder]);
      else updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, placeholder], updatedAt: Date.now() } : s)) }));

      const patchMessage = (next: Partial<Message>) => {
        if (isTempChat) setTempMessages((p) => p.map((m) => (m.id === placeholder.id ? { ...m, ...next } : m)));
        else updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: s.messages.map((m) => (m.id === placeholder.id ? { ...m, ...next } : m)), updatedAt: Date.now() } : s)) }));
      };

      void generateHordeImage(question, patchMessage);
      return placeholder.content;
    }

    setIsLoading(true);
    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: historyForAI.slice(-10).map((m) => ({ role: m.role, content: m.content })),
          attachment: att ? { mimeType: att.mimeType, data: att.base64, name: att.name } : undefined,
          settings: { tone: currentUser.settings.assistantTone, customInstructions: currentUser.settings.customInstructions },
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error((data && typeof data.error === 'string' && data.error) || `فشل الطلب (${res.status})`);
      const reply = data && typeof data.text === 'string' && data.text.trim() ? data.text : 'لا يوجد رد.';
      const botMsg: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: reply, timestamp: Date.now() };
      if (isTempChat) setTempMessages((p) => [...p, botMsg]);
      else updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, botMsg], updatedAt: Date.now() } : s)) }));
      return reply;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'حاول مرة أخرى';
      const errMsg: Message = { id: (Date.now() + 1).toString(), role: 'assistant', content: `⚠️ خطأ: ${sanitizeText(message)}`, timestamp: Date.now() };
      if (isTempChat) setTempMessages((p) => [...p, errMsg]);
      else updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((s) => (s.id === sessionId ? { ...s, messages: [...s.messages, errMsg], updatedAt: Date.now() } : s)) }));
      return '';
    } finally { setIsLoading(false); }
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

  const downloadAssistantImage = async (message: Message) => {
    if (!message.image) return;
    try {
      const res = await fetch(message.image);
      if (!res.ok) throw new Error('failed');
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const extMatch = /^data:image\/([a-z0-9.+-]+)/i.exec(message.image);
      const ext = (extMatch?.[1] || 'webp').replace('jpeg', 'jpg');
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = `velox-image-${message.id}.${ext}`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 2000);
    } catch {
      window.open(message.image, '_blank', 'noopener');
    }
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

  if (!currentUser) {
    return (
      <div dir="rtl" className="min-h-screen bg-[#131314] text-gray-100 flex items-center justify-center p-4">
        <div className="bg-[#1e1f20] border border-gray-800 rounded-2xl w-full max-w-md p-6 space-y-4">
          <h1 className="text-2xl font-bold text-center text-emerald-400">Velox AI</h1>
          <form onSubmit={handleAuth} className="space-y-3">
            <input type="text" placeholder="اسم المستخدم" value={nameInput} onChange={(e) => setNameInput(e.target.value)} className="w-full px-4 py-2.5 rounded-xl bg-[#131314] border border-gray-700 text-sm" />
            <input type="password" placeholder="كلمة المرور" value={passInput} onChange={(e) => setPassInput(e.target.value)} className="w-full px-4 py-2.5 rounded-xl bg-[#131314] border border-gray-700 text-sm" />
            {authError && <p className="text-xs text-red-400">{authError}</p>}
            {loginLockRemaining > 0 && <p className="text-xs text-amber-400">🔒 الدخول مقفل — انتظر {loginLockRemaining} ثانية.</p>}
            <button type="submit" disabled={loginLockRemaining > 0} className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-medium">{authMode === 'login' ? 'تسجيل الدخول' : 'إنشاء حساب جديد'}</button>
          </form>
          {accounts.length > 0 && authMode === 'login' && (
            <div className="flex flex-wrap gap-2 pt-2 border-t border-gray-800">
              {accounts.map((acc) => (<button key={acc.id} onClick={() => setNameInput(acc.name)} className="text-xs px-3 py-1 rounded-lg bg-[#2b2c2f]">{acc.name}</button>))}
            </div>
          )}
          <button onClick={() => { setAuthMode(authMode === 'login' ? 'register' : 'login'); setAuthError(''); }} className="w-full text-center text-xs text-emerald-400">
            {authMode === 'login' ? 'إنشاء حساب جديد' : 'العودة لتسجيل الدخول'}
          </button>
          <p className="text-center text-[10px] text-gray-500">كلمات المرور ورموز PIN محفوظة بصيغة SHA-256 مشفّرة.</p>
        </div>
      </div>
    );
  }

  if (currentUser.settings.pinCode && !isUnlocked) {
    return (
      <div dir="rtl" className="min-h-screen bg-[#131314] text-gray-100 flex items-center justify-center p-4">
        <div className="bg-[#1e1f20] border border-gray-800 rounded-2xl w-full max-w-sm p-6 text-center space-y-4">
          <h2 className="text-lg font-bold">🔒 أدخل رمز PIN</h2>
          <input type="password" maxLength={6} inputMode="numeric" value={pinInput} onChange={(e) => setPinInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handlePinSubmit()} className="w-full text-center px-4 py-2 rounded-xl bg-[#131314] border border-gray-700" />
          {pinLockRemaining > 0 && <p className="text-xs text-amber-400">🔒 الإدخال مقفل — انتظر {pinLockRemaining} ثانية.</p>}
          <div className="flex gap-2">
            <button onClick={handlePinSubmit} disabled={pinLockRemaining > 0} className="flex-1 py-2 rounded-xl bg-emerald-600 disabled:opacity-50 text-sm">فتح</button>
            <button onClick={() => setActiveUserId(null)} className="px-4 py-2 rounded-xl bg-gray-800 text-xs">خروج</button>
          </div>
        </div>
      </div>
    );
  }

  const isDark = currentUser.settings.theme === 'dark';
  const filteredSessions = currentUser.sessions.filter((s) => s.title.toLowerCase().includes(search.toLowerCase())).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt);

  return (
    <div dir="rtl" className={`flex h-screen ${isDark ? 'bg-[#131314] text-gray-100' : 'bg-white text-gray-900'}`}>
      <aside className={`fixed md:static inset-y-0 right-0 z-40 w-72 flex flex-col border-l transition-transform ${sidebarOpen ? 'translate-x-0' : 'translate-x-full md:translate-x-0'} ${isDark ? 'bg-[#171717] border-gray-800' : 'bg-gray-50 border-gray-200'}`}>
        <div className="p-3 space-y-2 border-b border-gray-800/40">
          <div className="flex gap-2">
            <button onClick={() => { setIsTempChat(false); setActiveSessionId(null); setSidebarOpen(false); }} className="flex-1 py-2 rounded-xl bg-emerald-600 text-white text-xs font-medium">+ محادثة جديدة</button>
            <button onClick={() => { setIsTempChat(true); setTempMessages([]); setSidebarOpen(false); }} className="px-3 py-2 rounded-xl border border-gray-700 text-xs">مؤقتة</button>
          </div>
          <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="بحث في السجل..." className={`w-full px-3 py-1.5 rounded-lg text-xs border ${isDark ? 'bg-[#212121] border-gray-700' : 'bg-white border-gray-300'}`} />
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {filteredSessions.map((s) => (
            <div key={s.id} onClick={() => { setIsTempChat(false); setActiveSessionId(s.id); setSidebarOpen(false); }} className={`flex items-center justify-between gap-1 px-3 py-2 rounded-xl cursor-pointer text-xs ${activeSessionId === s.id && !isTempChat ? 'bg-emerald-600/20 text-emerald-400' : 'hover:bg-gray-800/50'}`}>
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
                  className={`flex-1 min-w-0 px-2 py-0.5 rounded-md border text-xs ${isDark ? 'bg-[#131314] border-gray-700' : 'bg-white border-gray-300'}`}
                />
              ) : (
                <span className="truncate flex-1">{s.pinned ? '📌 ' : ''}{s.title}</span>
              )}
              <div className="flex gap-1" onClick={(e) => e.stopPropagation()}>
                <button title="إعادة تسمية" onClick={() => { setRenamingId(s.id); setRenameValue(s.title); }}>✏️</button>
                <button title="تثبيت" onClick={() => updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((x) => (x.id === s.id ? { ...x, pinned: !x.pinned } : x)) }))}>📌</button>
                <button title="حذف" onClick={() => { if (activeSessionId === s.id) setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: u.sessions.filter((x) => x.id !== s.id) })); }}>🗑️</button>
              </div>
            </div>
          ))}
        </div>
        <div className="p-3 border-t border-gray-800/40 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-bold">👤 {currentUser.name}</span>
            <button onClick={() => setSettingsOpen(true)} className="px-2.5 py-1 rounded-lg bg-gray-800 text-white">⚙️ الإعدادات</button>
          </div>
          <button onClick={() => { setActiveUserId(null); setIsUnlocked(false); stopSpeaking(); setSpeakingId(null); setIsTempChat(false); }} className="w-full py-1.5 rounded-lg text-red-400 hover:bg-red-500/10">تسجيل الخروج</button>
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0">
        <header className={`flex items-center justify-between px-4 py-3 border-b ${isDark ? 'border-gray-800 bg-[#1e1f20]' : 'border-gray-200 bg-gray-50'}`}>
          <div className="flex items-center gap-2">
            <button onClick={() => setSidebarOpen(!sidebarOpen)} className="md:hidden px-2.5 py-1 rounded-lg bg-gray-800 text-white">☰</button>
            <h1 className="font-bold">Velox AI {isTempChat && <span className="text-xs text-amber-400">(مؤقتة)</span>}</h1>
          </div>
          {currentUser.settings.pinCode && <button onClick={() => setIsUnlocked(false)} className="text-xs px-3 py-1 rounded-lg bg-gray-800 text-white">🔒 قفل</button>}
        </header>
        <main className="flex-1 overflow-y-auto p-4">
          <div className="max-w-3xl mx-auto space-y-4">
            {displayedMessages.length === 0 && <div className="text-center mt-24 text-gray-400 text-sm">أهلاً {currentUser.name} 👋 ابدأ محادثتك أو أرفق صورة/PDF للتحليل أو اضغط 📞 للمحادثة الصوتية</div>}
            {displayedMessages.map((m) => (
              <div key={m.id} className={`flex flex-col ${m.role === 'user' ? 'items-start' : 'items-end'}`}>
                <div className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm ${m.role === 'user' ? 'bg-emerald-600 text-white whitespace-pre-wrap' : isDark ? 'bg-[#1e1f20] border border-gray-800' : 'bg-gray-100'}`}>
                  {m.role === 'assistant' && m.image && (
                    <img src={m.image} alt={m.fileName || 'الصورة المولّدة'} className="rounded-xl max-w-full max-h-72 object-contain border border-white/20 mb-2" />
                  )}
                  {m.role === 'assistant' ? <MarkdownRenderer content={m.content} /> : <p>{m.content}</p>}
                  {m.role === 'user' && m.image && (
                    <img src={m.image} alt={m.fileName || 'مرفق'} className="mt-2 rounded-xl max-w-full max-h-72 object-contain border border-white/20" />
                  )}
                  {m.role === 'assistant' && m.image && (
                    <div className="mt-2 flex">
                      <button onClick={() => downloadAssistantImage(m)} className="text-xs px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white">⬇️ تحميل الصورة</button>
                    </div>
                  )}
                  {m.fileName && (
                    <div className={`mt-2 inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-lg ${m.role === 'user' ? 'bg-black/20' : 'bg-black/10'}`}>📄 {m.fileName}</div>
                  )}
                </div>
                {m.role === 'assistant' && (
                  <button
                    onClick={() => toggleSpeak(m)}
                    title={speakingId === m.id ? 'إيقاف القراءة' : 'قراءة الرد بصوت عالٍ'}
                    className={`mt-1 text-[11px] px-2.5 py-1 rounded-lg border transition-colors ${speakingId === m.id ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-400 animate-pulse' : isDark ? 'border-gray-700 bg-[#1e1f20] text-gray-400 hover:text-emerald-400' : 'border-gray-300 bg-white text-gray-500 hover:text-emerald-600'}`}
                  >
                    {speakingId === m.id ? '⏹ إيقاف القراءة' : '🔊 استماع'}
                  </button>
                )}
              </div>
            ))}
            {isLoading && <div className="text-xs text-gray-400">جاري المعالجة...</div>}
            <div ref={endRef} />
          </div>
        </main>
        <footer className="p-4">
          <div className="max-w-3xl mx-auto">
            {attachment && (
              <div className="flex items-center gap-2 mb-2">
                {attachment.isPdf ? (
                  <div className="flex items-center gap-1.5 text-xs px-3 py-2 rounded-xl bg-[#2b2c2f] text-gray-200 border border-gray-700">📄 {attachment.name}</div>
                ) : (
                  <img src={attachment.dataUrl} alt="معاينة المرفق" className="h-16 w-16 object-cover rounded-xl border border-gray-700" />
                )}
                <button onClick={() => setAttachment(null)} title="إلغاء المرفق" className="w-7 h-7 rounded-full bg-gray-800 hover:bg-gray-700 text-gray-300 text-xs">✕</button>
              </div>
            )}
            <div className={`flex items-center gap-2 border rounded-2xl px-3 py-2 ${isDark ? 'bg-[#1e1f20] border-gray-700' : 'bg-gray-50 border-gray-300'}`}>
              <button onClick={() => fileInputRef.current?.click()} title="إرفاق صورة أو PDF" className="text-lg leading-none px-1 text-gray-400 hover:text-emerald-400">📎</button>
              <input ref={fileInputRef} type="file" accept="image/*,application/pdf" onChange={handleFileSelect} className="hidden" />
              <button onClick={toggleDictation} title={dictating ? 'إيقاف الإملاء الصوتي' : 'إملاء صوتي'} className={`text-lg leading-none px-1 ${dictating ? 'text-red-400 animate-pulse' : 'text-gray-400 hover:text-emerald-400'}`}>{dictating ? '⏹' : '🎤'}</button>
              <button onClick={() => { stopSpeaking(); setSpeakingId(null); setLiveOpen(true); }} title="محادثة صوتية مباشرة" className="text-lg leading-none px-1 text-gray-400 hover:text-emerald-400">📞</button>
              <button onClick={() => setDrawMode((v) => !v)} title={drawMode ? 'وضع الرسم مفعّل — سيتم رسم أي نص تكتبه' : 'وضع الرسم: اجعل أي رسالة طلب رسم صورة'} aria-pressed={drawMode} className={`text-lg leading-none px-1 ${drawMode ? 'text-emerald-400' : 'text-gray-400 hover:text-emerald-400'} ${drawMode ? 'animate-pulse' : ''}`}>🎨</button>
              <input type="text" value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && handleSend()} onPaste={handlePaste} placeholder={drawMode ? 'وضع الرسم مفعّل 🎨 — اكتب وصف الصورة...' : 'اكتب رسالتك أو أرفق صورة/PDF للتحليل...'} className="flex-1 bg-transparent text-sm focus:outline-none px-1" />
              <button onClick={handleSend} disabled={isLoading || (!input.trim() && !attachment)} className="px-4 py-1.5 rounded-xl bg-emerald-600 text-white text-sm">إرسال</button>
            </div>
          </div>
        </footer>
      </div>

      {settingsOpen && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="bg-[#1e1f20] border border-gray-700 text-gray-100 rounded-2xl w-full max-w-md p-5 space-y-3 text-xs">
            <div className="flex justify-between items-center border-b border-gray-800 pb-2">
              <h2 className="text-base font-bold">⚙️ الإعدادات والأمان</h2>
              <button onClick={() => setSettingsOpen(false)}>✕</button>
            </div>
            <div>
              <label className="block text-gray-400 mb-1">التعليمات المخصصة:</label>
              <textarea rows={2} value={currentUser.settings.customInstructions} onChange={(e) => updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, customInstructions: e.target.value } }))} className="w-full p-2 rounded-lg bg-[#131314] border border-gray-700" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-gray-400 mb-1">المظهر:</label>
                <select value={currentUser.settings.theme} onChange={(e) => updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, theme: e.target.value as 'dark' | 'light' } }))} className="w-full p-2 rounded-lg bg-[#131314] border border-gray-700">
  <option value="dark">داكن</option><option value="light">فاتح</option>
                </select>
              </div>
              <div>
                <label className="block text-gray-400 mb-1">رمز قفل PIN (مشفّر SHA-256):</label>
                <input type="password" maxLength={6} inputMode="numeric" value={pinDraft} onChange={(e) => setPinDraft(e.target.value)} placeholder={currentUser.settings.pinCode ? 'مضبوط ✓ — أدخل رقماً جديداً' : 'اختياري'} className="w-full p-2 rounded-lg bg-[#131314] border border-gray-700 mb-1" />
                <div className="flex gap-1">
                  <button onClick={savePinDraft} className="flex-1 py-1 rounded-lg bg-emerald-600/80 hover:bg-emerald-600 text-white">حفظ الرمز</button>
                  {currentUser.settings.pinCode && <button onClick={() => { updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, pinCode: '' } })); setIsUnlocked(true); setPinInput(''); }} className="px-2 py-1 rounded-lg bg-red-600/30 text-red-300">إزالة</button>}
                </div>
              </div>
            </div>
            <div className="flex gap-2 pt-2 border-t border-gray-800">
              <button onClick={() => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(currentUser)])); a.download = 'velox-backup.json'; a.click(); }} className="px-3 py-1.5 rounded-lg bg-blue-600/20 text-blue-400">تصدير نسخة</button>
              <button onClick={() => { if (confirm('حذف كل السجل؟')) { setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: [] })); } }} className="px-3 py-1.5 rounded-lg bg-red-600/20 text-red-400">حذف السجل</button>
              <button onClick={() => setSettingsOpen(false)} className="mr-auto px-4 py-1.5 rounded-lg bg-emerald-600 text-white">تم</button>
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
