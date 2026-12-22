/// <reference types="vite/client" />
import React, { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { VeloxIcon, VeloxIcons } from './components/VeloxIcon';
import type { VeloxIconType } from './components/VeloxIcon';
import { MarkdownRenderer } from './components/MarkdownRenderer';
import { LiveVoiceModal } from './LiveVoiceModal';
import { GuardianModal } from './components/GuardianModal';
import { getSpeechRecognition, isSpeechSynthesisSupported, speakText, stopSpeaking } from './lib/speech';
import { decryptJson, encryptJson, isEncrypted, migrateStoredEnvelope, veloxAlarmPlugin } from './lib/cryptoStorage';
import type { AgentTeamSection } from './components/AgentTeamCard';

// Heavy, rarely-opened modals are split into their own chunks and loaded on first
// open. They stay out of the initial bundle so a cold start on a mid-range phone
// or over a weak link does not pay for UI the user may never see.
const AgentTeamCard = lazy(() =>
  import('./components/AgentTeamCard').then((m) => ({ default: m.AgentTeamCard })),
);
const TutorInteractiveCard = lazy(() =>
  import('./components/TutorInteractiveCard').then((m) => ({ default: m.TutorInteractiveCard })),
);

// Solar icon identity (see src/components/VeloxIcon.tsx): every legacy icon name
// used below now resolves to its Solar geometric equivalent, so all call sites
// stay untouched while the rendered glyphs become silver/electric-blue Solar.
const {
  Refresh: ArrowClockwise,
  Undo: ArrowCounterClockwise,
  ArrowDown,
  Bell,
  BellOff: BellSlash,
  BookOpen,
  CalendarCheck,
  Camera,
  Chart: ChartBar,
  Check,
  CheckCircle,
  Code,
  Copy,
  Download: DownloadSimple,
  Download: FileArrowDown,
  FileText,
  PlayCircle: FilmSlate,
  Ghost,
  Globe,
  Study: GraduationCap,
  Image: ImageIcon,
  Lightbulb,
  Link,
  ListChecks,
  Lock,
  Search: MagnifyingGlass,
  Mic: Microphone,
  Moon,
  MoonStars,
  Palette,
  Paperclip,
  Pencil: PencilSimple,
  PhoneCall,
  Play,
  Plus,
  Pin: PushPin,
  PinOff: PushPinSlash,
  Shield: ShieldCheck,
  SignOut,
  Sparkle,
  Square,
  Sun,
  Timer,
  Translate,
  Trash,
  User,
  UserCircle,
  Speaker: SpeakerHigh,
  Gear,
  Send: PaperPlaneRight,
  Envelope,
  Menu: List,
  Flag,
  X,
  CloseCircle: XCircle,
  Restart: CircleNotch,
  Heart,
} = VeloxIcons;

const Icon = ({ icon, className }: {
  icon: VeloxIconType;
  className?: string;
  weight?: unknown;
}) => <VeloxIcon icon={icon} className={className} />;

const DuotoneSend = ({ className }: { className?: string }) => (
  <Icon icon={PaperPlaneRight} className={className} />
);
const DuotoneMic = ({ className }: { className?: string }) => (
  <Icon icon={Microphone} className={className} />
);
const DuotoneImage = ({ className }: { className?: string }) => (
  <Icon icon={ImageIcon} className={className} />
);
const DuotoneAttach = ({ className }: { className?: string }) => (
  <Icon icon={Paperclip} className={className} />
);
const DuotoneTasks = ({ className }: { className?: string }) => (
  <Icon icon={CalendarCheck} className={className} />
);
const DuotoneNewChat = ({ className }: { className?: string }) => (
  <Icon icon={Plus} className={className} />
);
const DuotoneSettings = ({ className }: { className?: string }) => (
  <Icon icon={Gear} className={className} />
);
import { motion, useReducedMotion } from 'motion/react';
import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Browser } from '@capacitor/browser';
import { App as CapacitorApp } from '@capacitor/app';
import { SocialLogin } from '@capgo/capacitor-social-login';

interface Message { id: string; role: 'user' | 'assistant'; content: string; image?: string; imagePrompt?: string; fileName?: string; docChars?: number; timestamp: number; }
interface ChatSession { id: string; title: string; messages: Message[]; updatedAt: number; pinned?: boolean; }
type ThemeMode = 'dark' | 'midnight' | 'light';
interface UserSettings { customInstructions: string; assistantTone: string; theme: ThemeMode; pinCode: string; }
interface UserAccount { id: string; name: string; settings: UserSettings; sessions: ChatSession[]; }
interface AuthUserInfo { id: string; email?: string | null; user_metadata?: { username?: string; full_name?: string; name?: string; avatar_url?: string } }
interface StoredSession { access_token: string; refresh_token: string; expires_at: number; user: AuthUserInfo }
interface Attachment {
  dataUrl: string;
  base64: string;
  mimeType: string;
  name: string;
  isPdf: boolean;
  docText?: string;
  docChars?: number;
}
interface LoginGuardEntry { count: number; lockUntil: number; }

// Accounts are authenticated by Supabase Auth; localStorage now only caches the offline
// profile (settings + chats) under a new key, so old credential rows are never reused.
const STORAGE_KEY = 'velox_ai_profiles_v3';
const ACTIVE_USER_KEY = 'velox_ai_active_user_v2';
const AUTH_SESSION_KEY = 'velox_ai_auth_session_v1';
const LOGIN_GUARD_KEY = 'velox_ai_login_guard_v1';
// PKCE verifier for the in-flight Google flow (one-time, cleared on consume/cancel).
const GOOGLE_PKCE_KEY = 'velox_ai_google_pkce_v1';
const GOOGLE_ANDROID_REDIRECT = 'com.veloxai.app://login-callback';
const GOOGLE_WINDOWS_REDIRECT = 'velox://login-callback';
const VAULT_META_KEY = 'velox_ai_vault_meta_v1';
const PIN_GUARD_KEY = 'velox_ai_pin_guard_v1';
const PIN_LOCK_SEEN_KEY = 'velox_ai_pin_lock_seen_v1';
const PIN_LOCK_SESSION_KEY = 'velox_ai_pin_lock_session_v1';
const PIN_GUARD_SIG_SALT = 'velox-pin-guard-integrity::v1';
const ESCALATING_LOCK_MS = [60_000, 120_000, 300_000, 600_000] as const;
const THEME_KEY = 'velox_ai_theme';
const HASH_PREFIX = 'sha256';
const PBKDF2_PREFIX = 'pbkdf2-sha512';
const PBKDF2_ITERATIONS = 100_000;
const AUTH_EMAIL_DOMAIN = 'veloxai.app';
const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_MS = 60_000;
const CLOUD_CHAT_ROW_LIMIT = 700_000;


const DEFAULT_SETTINGS: UserSettings = {
  customInstructions: '',
  assistantTone: 'متوازن وودود',
  theme: 'dark',
  pinCode: '',
};

const THEMES: Array<{ id: ThemeMode; label: string; hint: string; icon: VeloxIconType }> = [
  { id: 'dark', label: 'الوضع الداكن الكلاسيكي', hint: 'ChatGPT Dark', icon: Moon },
  { id: 'midnight', label: 'الأزرق الليلي العميق', hint: 'Midnight Blue', icon: MoonStars },
  { id: 'light', label: 'الوضع النهاري الفاتح', hint: 'Clean Light', icon: Sun },
];

const AR_IMAGE_STRONG = [
  'صوره', 'صور', 'صمم', 'تصميم', 'ارسم', 'رسم', 'تخيل', 'رسمه', 'لوحه', 'خلفيه',
  'شعار', 'لوجو', 'بوستر', 'كرتون', 'انمي', 'برومت', 'prompt',
  'اولد', 'ولّد', 'ولد لي', 'صمّم', 'أرسم', 'إرسم',
];
// Ambiguous words (e.g. "الولد", "حول الموضوع") are confirmed with the AI intent check first.
const AR_IMAGE_WEAK = ['انشي', 'ولد', 'اعمل', 'سوي', 'حول', 'اعطني', 'أعطني'];
const EN_IMAGE_STRONG = [
  '3d', '4k', 'illustration', 'render', 'lighting', 'masterpiece', 'draw', 'paint',
  'sketch', 'portrait', 'realistic', 'generate image', 'create image', 'make an image',
  'design a logo', 'create a poster', 'wallpaper', 'concept art', 'digital art',
  'generate a picture', 'create a picture', 'make a picture',
];
const EN_IMAGE_WEAK = ['generate', 'create', 'design', 'make me', 'give me'];
// Visual scene descriptors: when the text is primarily a visual scene description (colors,
// composition, camera angles), treat it as an image request even without explicit verbs.
const AR_VISUAL_SCENE = /(?:غروب|شروق|ضبابي|سينمائي|بانوراما|منظر طبيعي|جبال|شاطئ|غابه|مدينة في الليل|أضواء نيون|فضاء|كواكب|قصر|حصن)/i;
const EN_VISUAL_SCENE = /(?:sunset|sunrise|foggy|cinematic|panorama|landscape|mountains?|beach|forest|city at night|neon lights?|space|planets?|castle|fortress|aerial view|bird'?s eye|close.?up|wide angle|bokeh|depth of field)/i;
// Edit verbs: with an attached OR auto-captured conversation image they turn the
// request into image-to-image editing. Includes Levantine colloquial forms plus a
// feminine-reference branch ("…ها/هذي/الصورة") so short follow-ups like
// "سوّيها أزرق" or "خلّي هالصورة ليلية" are recognized without an attachment.
const AR_IMAGE_EDIT = [
  'عدل', 'تعديل', 'اضف', 'اضافه', 'حط', 'ضع', 'شيل', 'ازل', 'احذف', 'امسح', 'غير', 'بدل', 'استبدل', 'اجعل', 'حول',
  'سويها', 'سويه', 'سوي', 'ساويها', 'ساويه', 'ساوي', 'سوها', 'سوها', 'سو', 'ساوي',
  'خليها', 'خليه', 'خلها', 'خلي', 'خلي', 'خليها',
  'قلبها', 'قلبه', 'اقلها', 'اقلب', 'لونها', 'لونه', 'لون', 'لوّن', 'لون',
  'زودها', 'زوّد', 'زود', 'نقصها', 'نقص', 'كبرها', 'كبر', 'صغرها', 'صغر',
  'هذي', 'هاي', 'الصوره', 'الصورة',
];
const AR_EDIT_FEMININE_RE = arabicKeywordRegex(['سويها', 'سوها', 'ساويها', 'سو', 'خليها', 'خلي', 'قلبها', 'لونها', 'لونها', 'لونه', 'غيرها', 'بدلها', 'عدلها', 'امسحها', 'احذفها', 'شيلها', 'كبرها', 'صغرها', 'جعلها', 'ها']);
const EN_IMAGE_EDIT = ['edit', 'add', 'remove', 'delete', 'erase', 'change', 'replace', 'modify', 'convert', 'turn', 'insert', 'make'];

interface ImageStyle { id: string; label: string; prompt: string; }
// Quick style presets appended to the prompt (in English) at generation time.
const IMAGE_STYLES: ImageStyle[] = [
  { id: 'realistic', label: 'واقعي 8K', prompt: 'photorealistic, ultra detailed, 8k resolution, cinematic lighting' },
  { id: 'logo3d', label: 'شعار 3D', prompt: '3D luxury emblem logo design, metallic reflections, studio lighting, sharp vector precision' },
  { id: 'anime', label: 'أنمي', prompt: 'high quality modern anime style, vibrant colors, crisp lineart' },
  { id: 'oil', label: 'رسم زيتي', prompt: 'classic oil painting on canvas, rich brushstrokes, museum masterpiece' },
  { id: 'cyberpunk', label: 'سايبربانك', prompt: 'cyberpunk neon futuristic aesthetic, glowing reflections, dramatic atmosphere' },
];
interface ImageSize { id: string; label: string; width: number; height: number; }
const IMAGE_SIZES: ImageSize[] = [
  { id: 'square', label: 'مربع 1:1', width: 1024, height: 1024 },
  { id: 'portrait', label: 'طولي 9:16', width: 720, height: 1280 },
  { id: 'landscape', label: 'عريض 16:9', width: 1280, height: 720 },
];
interface ImageModelOption { id: string; label: string; hint: string; }
const IMAGE_MODELS: ImageModelOption[] = [
  { id: 'auto', label: 'تلقائي', hint: 'أفضل مزوّد متاح' },
  { id: 'flux-free', label: 'Flux مجاني', hint: 'بدون مفتاح' },
  { id: 'nano-banana', label: 'Nano Banana', hint: 'Gemini 2.5 Flash Image' },
];

interface Persona { id: string; label: string; icon: VeloxIconType; instruction: string; }
const PERSONAS: Persona[] = [
  {
    id: 'general',
    label: 'المساعد العام الذكي',
    icon: Sparkle,
    instruction: 'أنت المساعد العام الذكي. أجب بدقة ووضوح وبأسلوب منظم، وقدّم خطوات عملية قابلة للتنفيذ عند الحاجة.',
  },
  {
    id: 'code',
    label: 'خبير البرمجة والأكواد',
    icon: Code,
    instruction: 'أنت مهندس برمجيات خبير (Senior). اكتب أكواداً كاملة قابلة للتشغيل بأفضل الممارسات، اشرح الحل باختصار، ونبّه إلى الأخطاء والحالات الحدية المحتملة.',
  },
  {
    id: 'english',
    label: 'مُعلّم اللغة الإنجليزية',
    icon: Translate,
    instruction: 'أنت معلّم لغة إنجليزية محترف للناطقين بالعربية. صحّح الأخطاء بلطف، اشرح القواعد بالعربية مع أمثلة إنجليزية، وشجّع المستخدم على التدرّب بحوار قصير.',
  },
  {
    id: 'stories',
    label: 'مؤلف القصص والسيناريوهات',
    icon: FilmSlate,
    instruction: 'أنت مؤلف قصص وسيناريوهات محترف. حافظ على الحبكة والتشويق، اكتب الحوار بشكل طبيعي ومقنع، وقدّم بدائل درامية عند الحاجة.',
  },
];
const PERSONA_KEY = 'velox_ai_persona_v1';
const WEB_SEARCH_KEY = 'velox_ai_web_search_v1';
// Queries that almost always need live data, so the UI can show the web-search indicator.
const LIVE_INFO_QUERY = /(طقس|أخبار|عاجل|أسعار|سعر|صرف|عملة|دولار|يورو|ريال|بتكوين|بيتكوين|ذهب|أسهم|بورصة|مباراة|نتيجة|الدوري|weather|forecast|news|price|prices|stock|earnings|exchange rate|score|match|latest|current|today|tonight|who is|release date)/i;
const isLiveInfoQuery = (text: string): boolean => LIVE_INFO_QUERY.test(text);

interface SmartAction { id: string; label: string; icon: VeloxIconType; instruction: string; }
const SMART_ACTIONS: SmartAction[] = [
  { id: 'summarize', label: 'تلخيص في نقاط', icon: ListChecks, instruction: 'لخّص المحتوى التالي في نقاط رئيسية واضحة وموجزة مع الحفاظ على المعلومات المهمة.' },
  { id: 'translate', label: 'ترجمة احترافية', icon: Translate, instruction: 'ترجم المحتوى التالي ترجمة احترافية: إذا كان عربياً فترجمه إلى الإنجليزية، وإذا كان بلغة أخرى فترجمه إلى العربية، مع الحفاظ على التنسيق والمعنى.' },
  { id: 'ideas', label: 'استخراج الأفكار الرئيسية', icon: Lightbulb, instruction: 'استخرج أهم الأفكار والنقاط الرئيسية من المحتوى التالي وأعد صياغتها في قائمة مرتبة.' },
];

interface PromptTemplate { id: string; category: string; title: string; prompt: string; }
const PROMPT_CATEGORIES = ['تلخيص وترجمة', 'برمجة', 'دراسة وبحث', 'صور سينمائية', 'رسائل رسمية'] as const;
const PROMPT_CATEGORY_ICONS: Record<string, VeloxIconType> = {
  'تلخيص وترجمة': Translate,
  'برمجة': Code,
  'دراسة وبحث': GraduationCap,
  'صور سينمائية': Camera,
  'رسائل رسمية': Envelope,
};
const PROMPT_LIBRARY: PromptTemplate[] = [
  { id: 'sum-1', category: 'تلخيص وترجمة', title: 'تلخيص نص', prompt: 'لخّص النص التالي في 5 نقاط رئيسية واضحة، ثم اذكر الفكرة الجوهرية في سطر واحد:\n\n' },
  { id: 'sum-2', category: 'تلخيص وترجمة', title: 'ترجمة احترافية', prompt: 'ترجم النص التالي إلى الإنجليزية ترجمة احترافية تحافظ على المعنى والأسلوب، ثم أضف ملاحظات لغوية مختصرة:\n\n' },
  { id: 'sum-3', category: 'تلخيص وترجمة', title: 'ملخص تنفيذي', prompt: 'اكتب ملخصاً تنفيذياً موجزاً (150 كلمة كحد أقصى) للمحتوى التالي يصلح لتقرير إداري:\n\n' },
  { id: 'dev-1', category: 'برمجة', title: 'مراجعة كود', prompt: 'راجع الكود التالي: حدد الأخطاء والمشاكل الأمنية ونقاط ضعف الأداء، ثم اقترح نسخة محسّنة مع شرح مختصر لكل تعديل:\n\n' },
  { id: 'dev-2', category: 'برمجة', title: 'كتابة دالة', prompt: 'اكتب دالة نظيفة بلغة TypeScript تنفّذ المهمة التالية، مع معالجة الحالات الحدية وأمثلة استخدام:\n\n' },
  { id: 'dev-3', category: 'برمجة', title: 'شرح كود', prompt: 'اشرح الكود التالي خطوة بخطوة بالعربية: ماذا يفعل، وكيف يعمل، وما أبرز نقاطه:\n\n' },
  { id: 'study-1', category: 'دراسة وبحث', title: 'خطة مراجعة', prompt: 'أنشئ خطة مراجعة دراسية عملية لمدة 7 أيام بمعدل ساعتين يومياً للمادة التالية، موزعة على الأيام مع تقنيات تثبيت المعلومات:\n\n' },
  { id: 'study-2', category: 'دراسة وبحث', title: 'بحث سريع', prompt: 'ابحث لي عن أحدث المعلومات الموثوقة حول الموضوع التالي مع ذكر المصادر والأرقام المهمة:\n\n' },
  { id: 'img-1', category: 'صور سينمائية', title: 'مشهد واقعي', prompt: 'صورة سينمائية واقعية بدقة 8K: [الموضوع] في [المكان]، إضاءة درامية ذهبية وقت الغروب، عدسة 85mm وعمق ميدان ضحل، تفاصيل فائقة، 8k, masterpiece' },
  { id: 'img-2', category: 'صور سينمائية', title: 'شعار خطي', prompt: 'صمّم شعاراً خطياً بسيطاً وأنيقاً لعلامة تجارية باسم [الاسم]، خلفية شفافة، خط هندسي حديث، ألوان [لونان]، متجهات نظيفة' },
  { id: 'mail-1', category: 'رسائل رسمية', title: 'بريد رسمي', prompt: 'اكتب رسالة بريد إلكتروني رسمية ومهنية بالعربية إلى [الجهة/الشخص] بخصوص [الموضوع]، بنبرة لبقة ونهاية واضحة لخطوات المتابعة:' },
  { id: 'mail-2', category: 'رسائل رسمية', title: 'اعتذار مهني', prompt: 'اكتب رسالة اعتذار مهنية رسمية عن [الموقف]، تتضمن الاعتراف بالخطأ وخطة تصحيح واضحة وتحافظ على العلاقة المهنية:' },
];

function PromptLibraryModal({ onClose, onPick }: { onClose: () => void; onPick: (prompt: string) => void }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 md:p-6" onClick={onClose}>
      <div
        className="glass-modal-dark flex max-h-[88vh] w-full max-w-3xl flex-col rounded-[24px] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-4 py-3">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-[var(--text-strong)]">
            <Icon icon={BookOpen} weight="bold" className="h-4 w-4 text-[#38BDF8]" />
            مكتبة القوالب والبرومبتات
            <span className="text-xs font-normal text-[var(--text-dim)]">({PROMPT_LIBRARY.length} قالباً)</span>
          </h2>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon={X} className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto p-3 md:p-4">
          {PROMPT_CATEGORIES.map((category) => {
            const CategoryIcon = PROMPT_CATEGORY_ICONS[category] ?? Sparkle;
            return (
              <section key={category} className="mb-4 last:mb-0">
                <h3 className="mb-2 inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-muted)]">
                  <Icon icon={CategoryIcon} className="h-3.5 w-3.5 text-[#38BDF8]" />
                  {category}
                </h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {PROMPT_LIBRARY.filter((tpl) => tpl.category === category).map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => onPick(tpl.prompt)}
                      className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev-2)] p-3 text-right transition-colors hover:border-sky-400/50 hover:bg-[var(--hover-tint)]"
                    >
                      <span className="block text-xs font-semibold text-[var(--text-strong)]">{tpl.title}</span>
                      <span className="mt-1 line-clamp-2 block text-[11px] leading-relaxed text-[var(--text-dim)]">{tpl.prompt}</span>
                    </button>
                  ))}
                </div>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

function arabicKeywordRegex(words: string[]): RegExp {
  return new RegExp(
    `(?:^|[\\s،,.;:!؟?"'()\\[\\]{}\\-])(?:ال|وال|بال|كال|فال|لل|و|ب|ل|ف|ك)?(?:${words.join('|')})(?=$|[\\s،,.;:!؟?"'()\\[\\]{}\\-])`
  );
}

const AR_STRONG_RE = arabicKeywordRegex(AR_IMAGE_STRONG);
const AR_WEAK_RE = arabicKeywordRegex(AR_IMAGE_WEAK);
const EN_STRONG_RE = new RegExp(`\\b(?:${EN_IMAGE_STRONG.join('|')})\\b`, 'i');
const EN_WEAK_RE = new RegExp(`\\b(?:${EN_IMAGE_WEAK.join('|')})\\b`, 'i');
const AR_EDIT_RE = arabicKeywordRegex(AR_IMAGE_EDIT);
const EN_EDIT_RE = new RegExp(`\\b(?:${EN_IMAGE_EDIT.join('|')})\\b`, 'i');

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

function hasImageEditIntent(text: string): boolean {
  const normalized = normalizeArabic(text);
  // English "make/turn" are everyday chat verbs ("make me a list", "turn it
  // into a poem") — only the unambiguous editing verbs count, so English chat
  // never lands in the edit branch by accident.
  const strictEnEdit = /\b(?:edit|remove|delete|erase|replace|modify|convert|insert)\b/i;
  return AR_EDIT_RE.test(normalized) || AR_EDIT_FEMININE_RE.test(normalized) || strictEnEdit.test(text);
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

// The API returns a base64 data URL. Re-encoding on a canvas keeps the saved message and
// gallery entry small (0.85 JPEG) so it still fits in localStorage.
async function compressImage(src: string, quality = 0.85): Promise<string> {
  const image = new Image();
  image.src = src;
  if (!image.complete) {
    await new Promise<void>((resolve) => {
      image.onload = () => resolve();
      image.onerror = () => resolve();
    });
  }
  try {
    await image.decode?.();
  } catch {}

  try {
    const width = image.naturalWidth;
    const height = image.naturalHeight;
    if (!width || !height) return src;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return src;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    const encoded = canvas.toDataURL('image/jpeg', quality);
    return encoded.startsWith('data:image/jpeg') ? encoded : src;
  } catch {
    // Never let a decode/canvas failure discard the image; keep the original source.
    return src;
  }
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

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { name?: string; code?: number };
  return (
    candidate.name === 'QuotaExceededError' ||
    candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    candidate.code === 22 ||
    candidate.code === 1014
  );
}

function safeStorageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
// HTTP 0 (browser network-layer failure) and AbortError / "Failed to fetch" are
// treated as network errors: they merit a single delayed retry on chat requests.
function isNetworkFailure(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error instanceof TypeError && /failed to fetch/i.test(error.message)) return true;
  return false;
}
// Normal chat uses a 15s budget; image requests override it with 45s at the call site.
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

// Kept in sync by the auth proxy flows below so every /api call can attach the live
// access token without threading the session through every component.
let authAccessToken: string | null = null;
let vaultEpochRef = 0;

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const STARTUP_GRACE_MS = 1000;
const AUTH_REQUIRED_MESSAGE = 'يرجى تسجيل الدخول بحسابك للمتابعة';
const AUTH_REQUIRED_AR = /يجب\s*تسجيل\s*الدخول|access\s*token|انتهت\s*الجلسة|unauthorized/i;

// Session recovery for /api calls. Reads the persisted session through the same
// cache the rest of the app uses and refreshes with a bounded budget when the
// token is missing or near expiry (<=60s) so the request is never sent stale.
// Module-level refresh used by helpers outside the component. It re-reads the
// sealed session with the current PIN and refreshes through the auth proxy,
// keeping the shared token in lockstep with storage.
let refreshAuthSessionModule: ((pin: string, timeoutMs: number) => Promise<boolean>) | null = null;

function setRefreshAuthSessionHook(hook: (pin: string, timeoutMs: number) => Promise<boolean>): void {
  refreshAuthSessionModule = hook;
}

async function ensureFreshAccessToken(pin: string): Promise<string | null> {
  const stored = await readStoredSession(pin);
  if (!stored) return null;
  if (stored.access_token && sessionExpiresMs(stored.access_token) - Date.now() > 60_000) {
    authAccessToken = stored.access_token;
    return stored.access_token;
  }
  // Near expiry: refresh through the auth proxy, then fall back to the
  // in-memory token so a slow network never blocks the request.
  const hook = refreshAuthSessionModule;
  if (hook) await hook(pin, 10_000);
  const after = await readStoredSession(pin);
  return after?.access_token ?? authAccessToken;
}

// Returns the token to send, or null when there is no usable session at all.
async function getRequestToken(pin: string): Promise<string | null> {
  if (authAccessToken && sessionExpiresMs(authAccessToken) - Date.now() > 60_000) return authAccessToken;
  return ensureFreshAccessToken(pin);
}

function sessionExpiresMs(token: string | null): number {
  if (!token) return 0;
  const parts = token.split('.');
  if (parts.length !== 3) return 0;
  try {
    const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function authRequiredError(detail?: string): Error {
  return new Error(
    `${AUTH_REQUIRED_MESSAGE}${detail && detail !== AUTH_REQUIRED_MESSAGE ? ` (${detail})` : ''}`,
  );
}

function isAuthRequired(status: number, data: unknown): boolean {
  if (status === 401 || status === 403) return true;
  if (status === 419) return true;
  if (data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string') {
    return AUTH_REQUIRED_AR.test((data as { error: string }).error);
  }
  return false;
}

async function getPinForRequest(): Promise<string> {
  return activeVaultPin;
}

function friendlyStatusMessage(status: number): string {
  if (status === 429) return 'الخادم مشغول حالياً بسبب كثرة الطلبات. يمكنك إضافة مفتاحك المجاني الخاص في الإعدادات للمتابعة فوراً، أو انتظر لحظات ثم أعد المحاولة.';
  if (status === 413) return 'حجم الصورة أو الطلب كبير جداً. جرّب ملفاً أصغر.';
  if (status === 502 || status === 503 || status === 504) {
    return 'الخادم غير متاح مؤقتاً. تحقق من اتصالك وأعد المحاولة بعد لحظات.';
  }
  return `تعذّر إكمال الطلب الآن (HTTP ${status}). أعد المحاولة.`;
}

type JsonResponse<T> = { ok: boolean; status: number; data: T | null; token: string | null };

// POSTs JSON with an AbortController timeout and up to two smart retries on transient
// failures (network drop, 429/502/503/504) before surfacing a friendly Arabic message.
// `getToken` is awaited before every attempt so the header always carries a live token
// (refreshed in background, never blocking the first paint). On a 401 it re-resolves once
// and retries before returning the failure, so a single expiry never reaches the user.
async function postJson<T>(
  url: string,
  body: unknown,
  opts?: { timeoutMs?: number; retries?: number; retryDelayMs?: number; signal?: AbortSignal; getToken?: (pin: string) => Promise<string | null> },
): Promise<JsonResponse<T>> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const retries = opts?.retries ?? 2;
  const retryDelayMs = opts?.retryDelayMs ?? 900;
  const getToken = opts?.getToken;
  // Fail immediately when the device is offline instead of burning the retry budget.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('لا يوجد اتصال بالإنترنت الآن. تحقّق من الشبكة ثم أعد المحاولة.');
  }

  const send = async (token: string | null, attempt: number) => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    // External "Stop generation" wins over the timer: the user's click aborts the
    // in-flight fetch immediately instead of waiting for the retry/timeout budget.
    const stopExternal = () => controller.abort();
    if (opts?.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', stopExternal, { once: true });
    }
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // The server accepts only a Supabase-verified Bearer token; there is no static
          // client header that can bypass authentication.
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          // Optional user-supplied AI keys (stored locally only) — bypass server quota.
          ...(localStorage.getItem('velox_user_gemini_key') ? { 'X-User-Gemini-Key': localStorage.getItem('velox_user_gemini_key')! } : {}),
          ...(localStorage.getItem('velox_user_mistral_key') ? { 'X-User-Mistral-Key': localStorage.getItem('velox_user_mistral_key')! } : {}),
          ...(localStorage.getItem('velox_user_groq_key') ? { 'X-User-Groq-Key': localStorage.getItem('velox_user_groq_key')! } : {}),
          ...(localStorage.getItem('velox_user_cerebras_key') ? { 'X-User-Cerebras-Key': localStorage.getItem('velox_user_cerebras_key')! } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      let data: T | null = null;
      let parsed = false;
      try {
        data = (await res.json()) as T;
        parsed = true;
      } catch (parseError) {
        // A body read cut short by the timeout must reach the catch below so the
        // user sees a real timeout message instead of an empty `{}` response.
        if (controller.signal.aborted) throw parseError;
      }
      if (!res.ok) {
        if (opts?.signal?.aborted) {
          // Stop generation: drop the attempt immediately, no retry.
          return { retry: false as const, ok: false as const, status: res.status, data, token };
        }
        // HTTP 0 (network-layer failure / CORS abort) behaves like a network error:
        // retry once on chat-heavy requests so a transient drop never surfaces as HTTP 0.
        if (res.status === 0 && attempt < retries) {
          await waitMs(retryDelayMs);
          return { retry: true as const, status: res.status, data, token };
        }
        if (RETRYABLE_STATUSES.has(res.status) && attempt < retries) {
          await waitMs(900 * (attempt + 1));
          return { retry: true as const, status: res.status, data, token };
        }
        return { retry: false as const, ok: false as const, status: res.status, data, token };
      }
      if (!parsed) {
        if (opts?.signal?.aborted) {
          // Stop generation: drop the attempt immediately, no retry.
          return { retry: false as const, ok: false as const, status: res.status, data: null, token };
        }
        if (attempt < retries) {
          await waitMs(900 * (attempt + 1));
          return { retry: true as const, status: res.status, data: null, token };
        }
        throw new Error('انقطع تنزيل رد الخادم قبل اكتماله. تحقق من اتصالك ثم أعد المحاولة.');
      }
      return { retry: false as const, ok: true as const, status: res.status, data, token };
    } catch (error) {
      lastError = error;
      if (opts?.signal?.aborted) {
        // Stop generation aborts the external signal: stop immediately, do not retry.
        return { retry: false as const, ok: false as const, status: null, data: null, token };
      }
      if (attempt < retries) {
        // HTTP 0 / network failure: one delayed retry so a transient drop never surfaces
        // as HTTP 0 before exhausting the budget.
        if (isNetworkFailure(error)) await waitMs(retryDelayMs);
        else await waitMs(900 * (attempt + 1));
        return { retry: true as const, status: null, data: null, token };
      }
      return { retry: false as const, ok: false as const, status: null, data: null, token };
    } finally {
      window.clearTimeout(timer);
      if (opts?.signal) opts.signal.removeEventListener('abort', stopExternal);
    }
  };

  let lastError: unknown = null;
  let lastStatus: number | null = null;
  let lastData: unknown = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const token = getToken ? await getToken(activeVaultPin) : authAccessToken;
    const outcome = await send(token, attempt);
    if (outcome.retry) continue;
    if (outcome.ok) return { ok: true, status: outcome.status, data: outcome.data, token: outcome.token };
    lastStatus = outcome.status;
    lastData = outcome.data;
    // 401/403 with a resolvable session: refresh once and resend with the fresh token.
    if (isAuthRequired(outcome.status, outcome.data)) {
      // Resolve again: this refreshes a near/expired token through the auth
      // proxy, or falls back to the last known token when the refresh is slow.
      const fresh = getToken ? await getToken(activeVaultPin) : null;
      if (fresh && fresh !== token) {
        const retry = await send(fresh, retries + 1);
        if (retry.ok) return { ok: true, status: retry.status, data: retry.data, token: fresh };
        if (!retry.retry) {
          lastStatus = retry.status;
          lastData = retry.data;
        }
      }
    }
    return { ok: false, status: lastStatus ?? 0, data: lastData as T | null, token };
  }

  if (lastError instanceof DOMException && lastError.name === 'AbortError') {
    throw new Error('انتهت مهلة الطلب أثناء تنزيل الرد. تحقق من سرعة الإنترنت ثم أعد المحاولة.');
  }
  if (lastError instanceof Error && lastError.message) throw lastError;
  if (lastData && typeof lastData === 'object' && typeof (lastData as { error?: unknown }).error === 'string') {
    throw new Error((lastData as { error: string }).error);
  }
  if (lastStatus) throw new Error(`فشل الطلب (HTTP ${lastStatus}). أعد المحاولة.`);
  throw new Error('تعذّر الاتصال بالخادم. تحقق من اتصال الإنترنت ثم أعد المحاولة.');
}

// Removes the single oldest base64 image anywhere in the history (any account, any session)
// and returns an immutable copy. Returns the same array when no image is left to drop.
function removeOldestImage(accounts: UserAccount[]): { accounts: UserAccount[]; removed: boolean } {
  let target: { accountId: string; sessionId: string; messageId: string; timestamp: number } | null = null;
  for (const account of accounts) {
    for (const session of account.sessions) {
      for (const message of session.messages) {
        if (!message.image) continue;
        if (!target || message.timestamp < target.timestamp) {
          target = { accountId: account.id, sessionId: session.id, messageId: message.id, timestamp: message.timestamp };
        }
      }
    }
  }
  if (!target) return { accounts, removed: false };
  const hit = target;

  const next = accounts.map((account) =>
    account.id !== hit.accountId
      ? account
      : {
          ...account,
          sessions: account.sessions.map((session) =>
            session.id !== hit.sessionId
              ? session
              : {
                  ...session,
                  messages: session.messages.map((message) =>
                    message.id === hit.messageId ? { ...message, image: undefined } : message,
                  ),
                },
          ),
        },
  );
  return { accounts: next, removed: true };
}

type VaultMeta = { pinRequired: boolean };

function readVaultMeta(): VaultMeta {
  try {
    const raw = localStorage.getItem(VAULT_META_KEY);
    if (!raw) return { pinRequired: false };
    const parsed = JSON.parse(raw) as Partial<VaultMeta>;
    return { pinRequired: parsed?.pinRequired === true };
  } catch {
    return { pinRequired: false };
  }
}

function writeVaultMeta(meta: VaultMeta) {
  try {
    localStorage.setItem(VAULT_META_KEY, JSON.stringify(meta));
  } catch {}
}

// Encrypts the whole local profile (chats, settings and PIN hash) with AES-GCM 256 before it
// reaches localStorage, and on QuotaExceededError drops the oldest stored images one by one
// and retries until the write fits. The returned snapshot is what actually reached storage.
async function persistAccounts(accounts: UserAccount[], pin: string): Promise<{ ok: boolean; snapshot: UserAccount[] }> {
  let snapshot = accounts;
  for (;;) {
    try {
      const sealed = await encryptJson(snapshot, pin);
      localStorage.setItem(STORAGE_KEY, sealed);
      return { ok: true, snapshot };
    } catch (error) {
      if (!isQuotaError(error)) {
        console.warn('[storage] account save failed', error);
        return { ok: false, snapshot };
      }
      const pruned = removeOldestImage(snapshot);
      if (!pruned.removed) {
        console.warn('[storage] quota exceeded and no images are left to drop');
        return { ok: false, snapshot };
      }
      snapshot = pruned.accounts;
    }
  }
}

function randomSalt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Legacy accounts stored sha256(salt:secret); kept only to verify and then upgrade them.
async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(digest));
}

async function pbkdf2Hex(secret: string, salt: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: new TextEncoder().encode(salt), iterations, hash: 'SHA-512' },
    key,
    512,
  );
  return bytesToHex(new Uint8Array(bits));
}

async function hashSecret(secret: string, salt?: string): Promise<string> {
  const useSalt = salt || randomSalt();
  return `${PBKDF2_PREFIX}:${PBKDF2_ITERATIONS}:${useSalt}:${await pbkdf2Hex(secret, useSalt, PBKDF2_ITERATIONS)}`;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifySecret(secret: string, stored: string): Promise<boolean> {
  if (!stored) return false;
  const parts = stored.split(':');
  if (parts[0] === PBKDF2_PREFIX && parts.length === 4) {
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 10_000 || iterations > 1_000_000) return false;
    return timingSafeEqual(await pbkdf2Hex(secret, parts[2], iterations), parts[3]);
  }
  if (parts.length === 3 && parts[0] === HASH_PREFIX) {
    return timingSafeEqual(await sha256Hex(`${parts[1]}:${secret}`), parts[2]);
  }
  return secret === stored;
}

function isModernHash(value: string): boolean {
  return /^pbkdf2-sha512:\d{4,7}:[a-f0-9]{32}:[a-f0-9]{128}$/i.test(value);
}

function sanitizeText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/<\s*(script|style|iframe|object|embed)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/javascript:/gi, '');
}

// "khaled" becomes "khaled@veloxai.app"; real addresses pass through untouched.
function normalizeAuthEmail(raw: string): string {
  const value = sanitizeText(raw)
    .replace(/[\u00A0\u2000-\u200B\uFEFF]/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 254);
  if (!value) return '';
  if (!value.includes('@')) {
    const username = value.replace(/\s+/g, '');
    return username ? `${username}@${AUTH_EMAIL_DOMAIN}` : '';
  }
  const at = value.indexOf('@');
  const local = value.slice(0, at).trim().replace(/\s+/g, '');
  const domain = value.slice(at + 1).trim();
  return domain ? `${local}@${domain}` : local;
}

function displayNameFromInput(raw: string): string {
  const value = sanitizeText(raw).trim();
  if (!value) return '';
  return (value.includes('@') ? value.split('@')[0] : value).slice(0, 64) || 'مستخدم';
}

function normalizeCloudSessions(raw: unknown): ChatSession[] | null {
  const candidate = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { sessions?: unknown }).sessions)
      ? (raw as { sessions: unknown[] }).sessions
      : null;
  if (!candidate) return null;
  const sessions = candidate.filter((item): item is ChatSession => {
    if (!item || typeof item !== 'object') return false;
    const session = item as Partial<ChatSession>;
    return typeof session.id === 'string' && Array.isArray(session.messages);
  });
  return sessions.map((session) => ({
    ...session,
    title: typeof session.title === 'string' ? session.title : 'محادثة',
    updatedAt: typeof session.updatedAt === 'number' ? session.updatedAt : Date.now(),
    messages: session.messages.filter((message) => Boolean(message) && typeof (message as Message).content === 'string'),
  }));
}

// Merges offline changes with the cloud copy by session id, keeping the newest edit,
// so logging in on another device never silently drops local messages.
function mergeSessions(local: ChatSession[], cloud: ChatSession[]): ChatSession[] {
  const merged = new Map<string, ChatSession>();
  for (const session of cloud) merged.set(session.id, session);
  for (const session of local) {
    const existing = merged.get(session.id);
    if (!existing || (session.updatedAt || 0) >= (existing.updatedAt || 0)) merged.set(session.id, session);
  }
  return [...merged.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Only a plain raster data URL may be embedded into the generated print document. Imported
// backups or tampered storage could otherwise inject markup through the image attribute.
const SAFE_IMAGE_DATA_URL = /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
function safeImageDataUrl(value: string | undefined): string {
  return value && SAFE_IMAGE_DATA_URL.test(value) ? value : '';
}

// ---------- Document extraction (runs entirely in the browser) ----------
const MAX_DOC_BYTES = 20 * 1024 * 1024;
const MAX_DOC_CHARS = 25_000;
const MAX_PDF_PAGES = 20;
const DOC_EXTENSIONS = new Set([
  'pdf', 'docx', 'txt', 'md', 'markdown', 'csv', 'json', 'js', 'jsx', 'ts', 'tsx', 'py',
  'html', 'htm', 'css', 'xml', 'yml', 'yaml', 'sql', 'sh', 'bat', 'java', 'c', 'cpp',
  'h', 'hpp', 'go', 'rs', 'php', 'rb', 'kt', 'swift', 'dart', 'toml', 'ini', 'log',
]);

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

function isDocumentFile(file: File): boolean {
  return DOC_EXTENSIONS.has(fileExtension(file.name));
}

async function extractPdfText(file: File): Promise<string> {
  // Loaded on demand so pdf.js (~1MB) stays out of the initial bundle.
  const pdfjs = await import('pdfjs-dist');
  const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
  const doc = await loadingTask.promise;
  try {
    const pageCount = Math.min(doc.numPages, MAX_PDF_PAGES);
    let text = '';
    for (let pageNumber = 1; pageNumber <= pageCount && text.length < MAX_DOC_CHARS; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const pageText = content.items
          .map((item) => ('str' in item ? item.str : ''))
          .filter(Boolean)
          .join(' ');
        if (pageText) text += `${pageText}\n`;
      } finally {
        page.cleanup();
      }
    }
    return text.slice(0, MAX_DOC_CHARS).trim();
  } finally {
    await loadingTask.destroy().catch(() => {});
  }
}

type MammothLike = { extractRawText: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string }> };

async function extractDocxText(file: File): Promise<string> {
  const mod = (await import('mammoth')) as unknown as MammothLike & { default?: MammothLike };
  const mammoth = mod.default ?? mod;
  if (typeof mammoth.extractRawText !== 'function') throw new Error('mammoth unavailable');
  const result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
  return String(result?.value || '').slice(0, MAX_DOC_CHARS).trim();
}

async function extractDocumentText(file: File): Promise<string> {
  const ext = fileExtension(file.name);
  if (ext === 'pdf') return extractPdfText(file);
  if (ext === 'docx') return extractDocxText(file);
  const text = await file.text();
  return text.slice(0, MAX_DOC_CHARS).trim();
}

function readLoginGuard(): Record<string, LoginGuardEntry> {
  try { return JSON.parse(localStorage.getItem(LOGIN_GUARD_KEY) || '{}'); } catch { return {}; }
}

function writeLoginGuard(guard: Record<string, LoginGuardEntry>) {
  try { localStorage.setItem(LOGIN_GUARD_KEY, JSON.stringify(guard)); } catch {}
}

interface PinGuardEntry { count: number; lockUntil: number; totalLocks: number; sig: string; }

async function computePinGuardSig(count: number, lockUntil: number, totalLocks: number): Promise<string> {
  const data = new TextEncoder().encode(`${PIN_GUARD_SIG_SALT}:${count}:${lockUntil}:${totalLocks}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

async function readPinGuard(): Promise<PinGuardEntry | null> {
  try {
    const raw = localStorage.getItem(PIN_GUARD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PinGuardEntry>;
    if (
      typeof parsed.count !== 'number' || !Number.isInteger(parsed.count) || parsed.count < 0 || parsed.count > 1000 ||
      typeof parsed.lockUntil !== 'number' || !Number.isInteger(parsed.lockUntil) || parsed.lockUntil < 0 ||
      typeof parsed.totalLocks !== 'number' || !Number.isInteger(parsed.totalLocks) || parsed.totalLocks < 0 ||
      typeof parsed.sig !== 'string' || !/^[a-f0-9]{64}$/i.test(parsed.sig)
    ) return null;
    const expected = await computePinGuardSig(parsed.count, parsed.lockUntil, parsed.totalLocks);
    if (expected !== parsed.sig) return null;
    return { count: parsed.count, lockUntil: parsed.lockUntil, totalLocks: parsed.totalLocks, sig: parsed.sig };
  } catch {
    return null;
  }
}

async function writePinGuard(count: number, lockUntil: number, totalLocks: number): Promise<void> {
  const sig = await computePinGuardSig(count, lockUntil, totalLocks);
  try {
    localStorage.setItem(PIN_GUARD_KEY, JSON.stringify({ count, lockUntil, totalLocks, sig }));
  } catch {}
}

// Companion lock marker kept in sessionStorage. sessionStorage is a separate store from
// localStorage and survives a page reload within the same tab session, so manually deleting
// PIN_GUARD_KEY from localStorage no longer resets the attempt counter by itself: at boot the
// missing guard is cross-checked against this marker (and the legacy local marker) and the
// escalated lock is re-imposed. Honest limit: someone who can open DevTools can also clear
// sessionStorage or close the tab, so in a browser this only raises the bar against the
// casual "delete the guard key" bypass — it is not a secret-bound signature.
function markPinLockSession(): void {
  try { sessionStorage.setItem(PIN_LOCK_SESSION_KEY, '1'); } catch {}
}

function clearPinLockSession(): void {
  try { sessionStorage.removeItem(PIN_LOCK_SESSION_KEY); } catch {}
}

function hasPinLockMarker(): boolean {
  try {
    return sessionStorage.getItem(PIN_LOCK_SESSION_KEY) === '1' || safeStorageGet(PIN_LOCK_SEEN_KEY) === '1';
  } catch {
    return safeStorageGet(PIN_LOCK_SEEN_KEY) === '1';
  }
}

async function clearPinGuard(): Promise<void> {
  await writePinGuard(0, 0, 0);
  try { localStorage.removeItem(PIN_LOCK_SEEN_KEY); } catch {}
  clearPinLockSession();
}

function escalatingLockMs(totalLocks: number): number {
  return ESCALATING_LOCK_MS[Math.min(totalLocks, ESCALATING_LOCK_MS.length - 1)];
}

let sessionCache: StoredSession | null = null;
let sessionCacheLoaded = false;

// Current vault PIN (module-level mirror so helpers can read it during a request).
let activeVaultPin = '';

function validateStoredSession(parsed: Partial<StoredSession> | null): StoredSession | null {
  if (
    !parsed ||
    typeof parsed.access_token !== 'string' ||
    typeof parsed.refresh_token !== 'string' ||
    typeof parsed.expires_at !== 'number' ||
    !parsed.user ||
    typeof parsed.user.id !== 'string'
  ) {
    return null;
  }
  return parsed as StoredSession;
}

// Tokens are never written as plaintext: every save re-seals them with AES-GCM 256.
async function readStoredSession(pin: string): Promise<StoredSession | null> {
  if (sessionCacheLoaded) return sessionCache;
  const raw = safeStorageGet(AUTH_SESSION_KEY);
  if (!raw) {
    sessionCacheLoaded = true;
    return null;
  }
  const parsed = await decryptJson<Partial<StoredSession>>(raw, pin);
  if (!parsed) return null; // wrong PIN or locked payload: stays retryable after unlock
  const session = validateStoredSession(parsed);
  sessionCache = session;
  sessionCacheLoaded = true;
  return session;
}

async function writeStoredSession(session: StoredSession | null, pin: string): Promise<void> {
  sessionCache = session;
  sessionCacheLoaded = true;
  try {
    if (session) localStorage.setItem(AUTH_SESSION_KEY, await encryptJson(session, pin));
    else localStorage.removeItem(AUTH_SESSION_KEY);
  } catch (error) {
    console.warn('[storage] session save failed', error);
  }
  authAccessToken = session?.access_token ?? null;
}

type AuthProxyResult<T> = { ok: boolean; status: number; data: T | null };

// All account and chat-sync traffic goes through /api/auth so users in blocked regions never
// need a direct browser connection to supabase.co.
function createCallAuthProxy(setGoogleDiagnostic: (v: { stage: string; code?: string } | null) => void) {
  return async function callAuthProxy<T>(body: Record<string, unknown>, timeoutMs = 25_000): Promise<AuthProxyResult<T>> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(apiUrl('/api/auth'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const rawText = await res.text().catch(() => '');
      let data: T | null = null;
      if (rawText) {
        try {
          data = JSON.parse(rawText) as T;
        } catch {
          data = null;
        }
      }
      // تشخيص الاستجابة الخام: أبلغ عن رسالة الخطأ العربية من الخادم عند توفرها، لا المفاتيح فقط
      try {
        const rawKeys = rawText ? Object.keys(JSON.parse(rawText)) : [];
        const dataKeys = data ? Object.keys(data) : [];
        setGoogleDiagnostic({
          stage: 'callAuthProxy',
          code: data && typeof data === 'object' && !Array.isArray(data) && typeof (data as unknown as { error?: unknown }).error === 'string'
            ? `error=${(data as unknown as { error: string }).error} status=${res.status} ok=${res.ok}`
            : `raw_keys=[${rawKeys.join(',')}] data_keys=[${dataKeys.join(',')}] status=${res.status} ok=${res.ok}`,
        });
      } catch {}
      return { ok: res.ok, status: res.status, data };
    } finally {
      window.clearTimeout(timer);
    }
  };
}

// Global instance created in App component
let callAuthProxy: ReturnType<typeof createCallAuthProxy>;

type AuthSessionPayload = {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  user?: AuthUserInfo;
  session?: { access_token?: string; refresh_token?: string; user?: AuthUserInfo } | null;
  error?: string;
};

// /api/auth always returns the tokens flat and nested under `session`; accept either shape.
function sessionFromProxy(data: AuthSessionPayload | null): { session: StoredSession; user: AuthUserInfo } | null {
  if (!data) return null;
  const accessToken = data.access_token || data.session?.access_token;
  const user = data.user || data.session?.user;
  if (!accessToken || !user) return null;
  const refreshToken = data.refresh_token || data.session?.refresh_token || '';
  const expiresAt =
    typeof data.expires_at === 'number' && data.expires_at > Date.now() / 1000
      ? data.expires_at
      : Math.floor(Date.now() / 1000) + 3500;
  return {
    session: { access_token: accessToken, refresh_token: refreshToken, expires_at: expiresAt, user },
    user,
  };
}

// ---------- Google OAuth (Supabase provider, via /api/auth) ----------
// The server builds the authorize URL; this client only names its platform, generates a
// PKCE pair, and exchanges whatever proof comes back. Tokens are never logged or shown.
function googlePlatformName(): 'web' | 'android' | 'windows' {
  try {
    if (Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android') return 'android';
  } catch {}
  if (isDesktopEnv()) return 'windows';
  return 'web';
}

type GoogleCallbackProof =
  | { type: 'code'; code: string }
  | { type: 'implicit'; accessToken: string; refreshToken: string }
  | { type: 'idToken'; idToken: string }
  | { type: 'error'; message: string };

// Accepts both the PKCE query form (?code=...) and the implicit fragment form
// (#access_token=...&refresh_token=...), including on custom-scheme deep links.
function parseGoogleCallback(url: string): GoogleCallbackProof | null {
  let parsed: URL;
  let query: URLSearchParams;
  let fragment: URLSearchParams;
  try {
    parsed = new URL(url);
    query = parsed.searchParams;
    fragment = new URLSearchParams(parsed.hash.replace(/^#/, ''));
  } catch {
    // Custom scheme deep links (e.g. com.veloxai.app://login-callback#id_token=...)
    // may not parse as URL; extract query/fragment params manually.
    const hash = url.split('#')[1] || '';
    fragment = new URLSearchParams(hash);
    const qStart = url.indexOf('?');
    query = qStart >= 0 ? new URLSearchParams(url.slice(qStart + 1).split('#')[0]) : new URLSearchParams();
  }
  const get = (name: string): string => query.get(name) || fragment.get(name) || '';
  const errorDescription = get('error_description') || get('error');
  if (errorDescription) {
    return { type: 'error', message: decodeURIComponent(errorDescription).slice(0, 200) || 'Google sign-in failed' };
  }
  const code = get('code');
  if (code) return { type: 'code', code: code.slice(0, 4096) };
  const idToken = get('id_token');
  if (idToken) return { type: 'idToken', idToken: idToken.slice(0, 8192) };
  const accessToken = get('access_token');
  if (accessToken) {
    return {
      type: 'implicit',
      accessToken: accessToken.slice(0, 4096),
      refreshToken: (get('refresh_token') || '').slice(0, 4096),
    };
  }
  return null;
}

function isGoogleCallbackUrl(url: string): boolean {
  if (url.startsWith(GOOGLE_ANDROID_REDIRECT) || url.startsWith(GOOGLE_WINDOWS_REDIRECT)) return true;
  if (url.startsWith('https://velox-ai-five.vercel.app/')) return true;
  try {
    return url.startsWith(`${window.location.origin}/`);
  } catch {
    return false;
  }
}

async function createGooglePkcePair(): Promise<{ verifier: string; challenge: string } | null> {
  try {
    const cryptoObj = window.crypto;
    if (!cryptoObj?.getRandomValues || !cryptoObj?.subtle) return null;
    const bytes = new Uint8Array(32);
    cryptoObj.getRandomValues(bytes);
    const verifier = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    const digest = await cryptoObj.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    return { verifier, challenge };
  } catch {
    return null;
  }
}

function storeGoogleVerifier(verifier: string): void {
  try {
    localStorage.setItem(GOOGLE_PKCE_KEY, verifier);
  } catch {}
}

function takeGoogleVerifier(): string {
  try {
    const verifier = localStorage.getItem(GOOGLE_PKCE_KEY) || '';
    localStorage.removeItem(GOOGLE_PKCE_KEY);
    return verifier;
  } catch {
    return '';
  }
}

function clearGoogleVerifier(): void {
  try {
    localStorage.removeItem(GOOGLE_PKCE_KEY);
  } catch {}
}

function withGoogleParams(url: string, verifier: string | null, challenge: string | null): string {
  try {
    const parsed = new URL(url);
    if (verifier) parsed.searchParams.set('code_verifier', verifier);
    if (challenge) {
      parsed.searchParams.set('code_challenge', challenge);
      parsed.searchParams.set('code_challenge_method', 'S256');
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

function proxyErrorMessage(data: AuthSessionPayload | null, status: number): string {
  if (data && typeof data.error === 'string' && data.error) return data.error;
  return `فشل الطلب (HTTP ${status}). أعد المحاولة.`;
}

// Official multicolor Google "G" (four-path mark), inline so no extra asset or network
// request is needed and it renders identically on web, Android WebView and desktop.
function GoogleIcon({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
      <path fill="#EA4335" d="M24 9.5c3.2 0 6.1 1.1 8.4 3.3l6.2-6.2C34.9 2.4 29.8 0 24 0 13.7 0 5.2 6.1 1.6 14.7l7.2 5.6C10.5 14.1 16.7 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v8.6h12.5c-.6 3-2.4 5.6-5 7.3l6.2 4.8c3.6-3.3 8.4-8.9 8.4-16.2z" />
      <path fill="#FBBC05" d="M10.7 28.7c-.6-1.5-1-3.1-1-4.7s.3-3.2 1-4.7L3.5 13.7C1.4 17.1.7 20.4.7 24s.7 6.9 2.8 10.3l7.2-5.6z" />
      <path fill="#34A853" d="M24 48c6 0 11-2 14.7-5.4l-6.2-4.8C30.6 39.3 27.4 40 24 40 16.7 40 10.5 35.4 8.8 29.2L1.6 34.8C5.2 41.9 13.7 48 24 48z" />
    </svg>
  );
}
function VeloxLogo({ size = 28 }: { size?: number }) {
  return (
    <img
      src="icons/icon-192.png?v=96"
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      draggable={false}
      className="shrink-0 rounded-full object-contain"
      style={{ width: size, height: size }}
    />
  );
}

function ArrowUpRightGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true" focusable="false">
      <path d="M7 17 17 7M9 7h8v8" />
    </svg>
  );
}

function MsgAction({ onClick, title, children }: { onClick: () => void; title?: string; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--text-muted)] transition-colors hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]"
    >
      {children}
    </button>
  );
}

// ---------- scheduled AI tasks (المهام المجدولة) ----------

interface ScheduledTask {
  id: string;
  title: string;
  instructions: string;
  task_type: 'text' | 'text_image';
  schedule: 'daily' | 'weekly' | 'once';
  timezone: string;
  preferred_time: string | null;
  webhook_url: string | null;
  is_active: boolean;
  is_running: boolean;
  locked_until: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: 'running' | 'completed' | 'failed' | 'timeout' | null;
  last_result?: string | null;
  last_result_image?: string | null;
  last_error?: string | null;
  last_webhook_status?: string | null;
  created_at: string;
}

const TASK_TYPE_LABELS: Record<ScheduledTask['task_type'], string> = {
  text: 'نص فقط',
  text_image: 'نص + صورة',
};
const TASK_SCHEDULE_LABELS: Record<ScheduledTask['schedule'], string> = {
  daily: 'يومياً',
  weekly: 'أسبوعياً',
  once: 'مرة واحدة',
};
const TASK_MAX_INSTRUCTIONS = 1500;

const PROD_API_ORIGIN = 'https://velox-ai-five.vercel.app';

function isAndroidNative(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {}
  return false;
}

function isDesktopEnv(): boolean {
  try {
    if (typeof window !== 'undefined' && (window as any).veloxDesktop) return true;
  } catch {}
  try {
    if (typeof navigator !== 'undefined' && /electron/i.test(navigator.userAgent)) return true;
  } catch {}
  return false;
}

function apiUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  // On Android native (file:// or capacitor://localhost), always use production origin
  // for API calls so they go to the real Vercel endpoint, not localhost.
  if (isAndroidNative()) {
    return `${PROD_API_ORIGIN}${cleanPath}`;
  }
  // On iOS native or other native platforms, also use production
  try {
    if (Capacitor.isNativePlatform()) {
      return `${PROD_API_ORIGIN}${cleanPath}`;
    }
  } catch {}
  if (!isDesktopEnv()) return cleanPath;
  return cleanPath;
}

async function tasksRequest<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  query: string,
  body?: unknown,
  timeoutMs = 20_000,
): Promise<JsonResponse<T>> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(apiUrl(`/api/tasks${query}`), {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(authAccessToken ? { Authorization: `Bearer ${authAccessToken}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const rawText = await res.text().catch(() => '');
    let data: T | null = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText) as T;
      } catch {
        data = null;
      }
    }
    return { ok: res.ok, status: res.status, data, token: authAccessToken };
  } finally {
    window.clearTimeout(timer);
  }
}

function scheduledTaskStatus(task: ScheduledTask): { label: string; className: string } {
  const leaseActive = task.is_running && task.locked_until && Date.parse(task.locked_until) > Date.now();
  if (leaseActive) {
    return { label: 'قيد التنفيذ', className: 'border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300' };
  }
  if (task.last_status === 'completed') {
    return { label: 'مكتملة', className: 'border-sky-400/40 bg-sky-400/10 text-sky-600 dark:text-sky-300' };
  }
  if (task.last_status === 'timeout') {
    return { label: 'انتهت المهلة', className: 'border-orange-500/40 bg-orange-500/10 text-orange-600 dark:text-orange-300' };
  }
  if (task.last_status === 'failed') {
    return { label: 'فشل', className: 'border-red-500/40 bg-red-500/10 text-red-500 dark:text-red-400' };
  }
  return { label: 'لم تُنفَّذ بعد', className: 'border-[var(--border-color)] bg-[var(--bg-elev)] text-[var(--text-muted)]' };
}

function formatTaskTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '—';
  try {
    return date.toLocaleString('ar', { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return date.toISOString();
  }
}

const SEEN_RUNS_KEY = 'velox_seen_runs';
// Tasks cache: the modal renders instantly from localStorage (0ms) and refreshes in the
// background; the server list always wins once it arrives. Cleared on sign-out/lock.
const TASKS_CACHE_KEY = 'velox_tasks_cache';

function readCachedTasks(): ScheduledTask[] {
  try {
    const raw = localStorage.getItem(TASKS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ScheduledTask[]) : [];
  } catch { return []; }
}

function writeCachedTasks(tasks: ScheduledTask[]) {
  try {
    localStorage.setItem(TASKS_CACHE_KEY, JSON.stringify(tasks));
  } catch {}
}

function clearCachedTasks() {
  try { localStorage.removeItem(TASKS_CACHE_KEY); } catch {}
}

function getSeenRuns(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SEEN_RUNS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch { return {}; }
}

function markRunSeen(taskId: string, lastRunAt: string) {
  try {
    const seen = getSeenRuns();
    seen[taskId] = lastRunAt;
    localStorage.setItem(SEEN_RUNS_KEY, JSON.stringify(seen));
  } catch {}
}

function playNotificationBeep() {
  try {
    const Ctor = window.AudioContext || (window as any).webkitAudioContext;
    const ctx = new Ctor();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.frequency.value = 880;
    osc.type = 'sine';
    gain.gain.setValueAtTime(0.3, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.4);
  } catch {}
}

function isElectronEnv(): boolean {
  return typeof window !== 'undefined' && (
    !!(window as any).veloxDesktop || /electron/i.test(navigator.userAgent)
  );
}

const IS_ELECTRON = isElectronEnv();

const DESKTOP_NOTIFY_KEY = 'velox-desktop-notifications';

function isDesktopNotificationsEnabled(): boolean {
  try {
    return localStorage.getItem(DESKTOP_NOTIFY_KEY) === 'enabled';
  } catch {
    return false;
  }
}

function showDesktopNotification(title: string, body: string): boolean {
  try {
    const bridge = (window as any).veloxDesktop;
    if (!bridge) return false;
    if (typeof bridge.showNotification === 'function') {
      bridge.showNotification({ title, body });
      return true;
    }
    if (typeof bridge.notify === 'function') {
      bridge.notify(title, body);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      window.setTimeout(() => reject(new Error('timeout')), ms);
    }),
  ]);
}

// Native Android notifications via Capacitor — used instead of
// window.Notification, which is unavailable inside the Android WebView.
function isNativeAndroid(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

const NATIVE_NOTIFY_KEY = 'velox-native-notifications';
const NATIVE_CHANNEL_ID = 'velox_exact_alarms_v2';
const NATIVE_REMINDER_PREFIX = 'velox-reminder:';
// Detailed diagnostic reasons are logged in the console for the developer only.
// The end user sees a short Arabic message that never exposes secrets.
type NativeScheduleOutcome =
  | { ok: true; exact: boolean }
  | { ok: false; reason: 'denied' | 'exact-denied' | 'error' };

function logNativeNotification(stage: string, detail: string) {
  console.warn(`[native-notifications] ${stage}: ${detail}`);
}

function isNativeNotificationsEnabled(): boolean {
  // 'disabled' means the user explicitly turned notifications off in the tasks
  // window. Anything else (unset, older builds, cleared storage) means ON:
  // silently skipping alarms just because the user never tapped the toggle is
  // the #1 cause of "notification never arrives when app is closed".
  try {
    return localStorage.getItem(NATIVE_NOTIFY_KEY) !== 'disabled';
  } catch {
    return true;
  }
}

function setNativeNotificationsEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.removeItem(NATIVE_NOTIFY_KEY);
    else localStorage.setItem(NATIVE_NOTIFY_KEY, 'disabled');
  } catch {}
}

async function ensureNativeNotificationChannel(): Promise<boolean> {
  try {
    await withTimeout(
      LocalNotifications.createChannel({
        id: NATIVE_CHANNEL_ID,
        name: 'تنبيهات المهام',
        description: 'إشعارات اكتمال المهام المجدولة وفشلها',
        importance: 5,
        visibility: 1,
        lights: true,
        vibration: true,
        // No sound field: the plugin builds android.resource://…/raw/default
        // when sound='default' is passed (missing file = silent channel).
        // Omitting it leaves the channel on the platform default sound.
      }),
      10_000,
    );
    return true;
  } catch (err) {
    logNativeNotification('createChannel', err instanceof Error ? err.message : 'unknown error');
    return false;
  }
}

async function checkNativeExactAlarm(): Promise<'granted' | 'denied' | 'unknown'> {
  try {
    const status = await withTimeout(LocalNotifications.checkExactNotificationSetting(), 10_000);
    return status.exact_alarm === 'granted' ? 'granted' : status.exact_alarm === 'denied' ? 'denied' : 'unknown';
  } catch (err) {
    logNativeNotification('checkExactNotificationSetting', err instanceof Error ? err.message : 'unknown error');
    return 'unknown';
  }
}

async function requestNativeNotificationPermission(): Promise<boolean> {
  try {
    const status = await withTimeout(LocalNotifications.requestPermissions(), 15_000);
    return status.display === 'granted';
  } catch {
    return false;
  }
}

let nativeAlarmClockFailedAt = 0;

function formatNotificationError(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  try { return JSON.stringify(err); } catch { return String(err); }
}

async function scheduleNativeAlarmClock(id: number, atMs: number, title: string, body: string): Promise<boolean> {
  // Absolute-time arming (epoch ms). The old relative-delay bridge lost the
  // JS-side "now" anchor and silently failed closed on any bridge hiccup.
  try {
    const result = await withTimeout(
      veloxAlarmPlugin.scheduleAlarm({ id, atMs, title, body }),
      10_000,
    );
    if (result?.scheduled === true) {
      nativeAlarmClockFailedAt = 0;
      return true;
    }
    nativeAlarmClockFailedAt = Date.now();
    logNativeNotification('schedule-alarmclock', `id=${id} bridge returned scheduled=${result?.scheduled}`);
    return false;
  } catch (err) {
    nativeAlarmClockFailedAt = Date.now();
    logNativeNotification('schedule-alarmclock', `id=${id} failed: ${formatNotificationError(err)}`);
    return false;
  }
}

async function cancelNativeAlarmClock(id: number): Promise<void> {
  try {
    await withTimeout(veloxAlarmPlugin.cancelAlarm({ id }), 10_000);
  } catch {}
}

async function ensureNativeNotificationsReady(): Promise<boolean> {
  if (!isNativeAndroid()) return false;
  try {
    const perm = await withTimeout(LocalNotifications.checkPermissions(), 10_000);
    if (perm.display !== 'granted' && !(await requestNativeNotificationPermission())) return false;
  } catch {
    return false;
  }
  await ensureNativeNotificationChannel();
  return (await checkNativeExactAlarm()) === 'granted';
}

async function showNativeNotification(id: number, title: string, body: string): Promise<boolean> {
  const outcome = await scheduleNativeNotification({ id, title, body });
  return outcome.ok;
}

async function scheduleNativeNotification(input: {
  id: number;
  title: string;
  body: string;
  at?: Date;
}): Promise<NativeScheduleOutcome> {
  const scheduledAt = input.at;
  const isTimed = scheduledAt instanceof Date && !Number.isNaN(scheduledAt.getTime());
  try {
    const permission = await withTimeout(LocalNotifications.checkPermissions(), 10_000);
    if (permission.display !== 'granted') {
      logNativeNotification('schedule', `id=${input.id} blocked: POST_NOTIFICATIONS=${permission.display}`);
      return { ok: false, reason: 'denied' };
    }
    if (!isTimed) {
      // Immediate delivery: never force an AlarmManager schedule. allowWhileIdle
      // only has meaning on AlarmManager-backed (timed) notifications.
      await ensureNativeNotificationChannel();
      const result = await withTimeout(
        LocalNotifications.schedule({
          notifications: [{
            id: input.id,
            title: input.title,
            body: input.body,
            channelId: NATIVE_CHANNEL_ID,
            smallIcon: 'ic_stat_velox',
            foreground: true,
            isExactNotification: false,
          }],
        }),
        10_000,
      );
      if (result.warning) {
        logNativeNotification('schedule-immediate', `id=${input.id} outcome=delivered warning=${result.warning.code}`);
      } else {
        logNativeNotification('schedule-immediate', `id=${input.id} outcome=delivered`);
      }
      return { ok: true, exact: false };
    }
    const exactState = await checkNativeExactAlarm();
    if (exactState === 'denied') {
      logNativeNotification('schedule-timed', `id=${input.id} blocked: exact_alarm=denied`);
      return { ok: false, reason: 'exact-denied' };
    }
    // Primary path: native setAlarmClock (survives swipe-away + Doze). When it
    // succeeds, do NOT also schedule LocalNotifications for the same id: two
    // alarms for one reminder fight/cancel each other. The fallback below runs
    // only when the native path fails.
    if (await scheduleNativeAlarmClock(input.id, scheduledAt.getTime(), input.title, input.body)) {
      logNativeNotification('schedule-timed', `id=${input.id} outcome=scheduled-alarmclock`);
      return { ok: true, exact: true };
    }
    await ensureNativeNotificationChannel();
    const result = await withTimeout(
      LocalNotifications.schedule({
        notifications: [{
          id: input.id,
          title: input.title,
          body: input.body,
          channelId: NATIVE_CHANNEL_ID,
          smallIcon: 'ic_stat_velox',
          foreground: true,
          isExactNotification: true,
          schedule: { at: scheduledAt, allowWhileIdle: true },
        }],
      }),
      10_000,
    );
    if (result.warning) {
      logNativeNotification('schedule-timed', `id=${input.id} outcome=inexact-fallback warning=${result.warning.code}`);
      return { ok: true, exact: false };
    }
    logNativeNotification('schedule-timed', `id=${input.id} outcome=scheduled-exact exactState=${exactState}`);
    return { ok: true, exact: true };
  } catch (err) {
    logNativeNotification('schedule', `id=${input.id} failed: ${err instanceof Error ? err.message : 'unknown error'}`);
    return { ok: false, reason: 'error' };
  }
}

async function openExactAlarmSettings(): Promise<'granted' | 'denied' | 'unknown'> {
  try {
    const status = await withTimeout(LocalNotifications.changeExactNotificationSetting(), 15_000);
    logNativeNotification('changeExactNotificationSetting', `exact_alarm=${status.exact_alarm}`);
    return status.exact_alarm === 'granted' ? 'granted' : status.exact_alarm === 'denied' ? 'denied' : 'unknown';
  } catch (err) {
    logNativeNotification('changeExactNotificationSetting', err instanceof Error ? err.message : 'unknown error');
    return 'unknown';
  }
}

function nativeNotificationId(taskKey: string): number {
  let hash = 0;
  for (let i = 0; i < taskKey.length; i++) {
    hash = ((hash << 5) - hash + taskKey.charCodeAt(i)) | 0;
  }
  return (Math.abs(hash) % 2000000000) + 1;
}

function nativeReminderId(taskId: string): number {
  return nativeNotificationId(`${NATIVE_REMINDER_PREFIX}${taskId}`);
}

function readNativeReminderSchedule(): Record<string, string> {
  try {
    const raw = localStorage.getItem(`${NATIVE_NOTIFY_KEY}-reminders`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') clean[key] = value;
    }
    return clean;
  } catch {
    return {};
  }
}

function rememberNativeReminder(taskId: string, atIso: string) {
  try {
    const all = readNativeReminderSchedule();
    all[taskId] = atIso;
    localStorage.setItem(`${NATIVE_NOTIFY_KEY}-reminders`, JSON.stringify(all));
  } catch {}
}

function forgetNativeReminder(taskId: string): string | null {
  try {
    const all = readNativeReminderSchedule();
    const previous = all[taskId] ?? null;
    delete all[taskId];
    localStorage.setItem(`${NATIVE_NOTIFY_KEY}-reminders`, JSON.stringify(all));
    return previous;
  } catch {
    return null;
  }
}

async function cancelNativeReminder(taskId: string): Promise<void> {
  if (!isNativeAndroid()) return;
  forgetNativeReminder(taskId);
  await cancelNativeAlarmClock(nativeReminderId(taskId));
  try {
    await withTimeout(LocalNotifications.cancel({ notifications: [{ id: nativeReminderId(taskId) }] }), 10_000);
    logNativeNotification('cancel-reminder', `taskId=${taskId} outcome=cancelled`);
  } catch (err) {
    logNativeNotification('cancel-reminder', `taskId=${taskId} failed: ${err instanceof Error ? err.message : 'unknown error'}`);
  }
}

async function scheduleNativeTaskReminder(task: ScheduledTask): Promise<NativeScheduleOutcome | null> {
  if (!isNativeAndroid() || !isNativeNotificationsEnabled() || !task.is_active || !task.next_run_at) return null;
  if (!(await ensureNativeNotificationsReady())) return { ok: false, reason: 'exact-denied' };
  const at = new Date(task.next_run_at);
  if (Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) return null;
  // Self-heal a stale local record after revoke/reinstall by verifying pending alarms.
  if (readNativeReminderSchedule()[task.id] === task.next_run_at) {
    try {
      const pending = await withTimeout(LocalNotifications.getPending(), 10_000);
      if (pending.notifications.some((n) => n.id === nativeReminderId(task.id))) return { ok: true, exact: true };
    } catch {}
    // Native AlarmClock alarms are invisible to the JS plugin's pending list;
    // re-arming is idempotent (same PendingIntent), so fall through to schedule.
  }
  const outcome = await scheduleNativeNotification({
    id: nativeReminderId(task.id),
    title: task.title,
    body: 'حان موعد المهمة المجدولة. افتح Velox AI لعرض النتيجة.',
    at,
  });
  if (outcome.ok) rememberNativeReminder(task.id, task.next_run_at);
  return outcome;
}

// Mirrors the server's nextRunAt so a newly created task can be armed natively without
// waiting for the next load() round-trip (the server returns next_run_at = null until the
// first run finishes). Returns null for one-shot tasks.
type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function zonedParts(date: Date, timeZone: string): ZonedParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const out: Record<string, number> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') out[part.type] = Number(part.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour,
    minute: out.minute,
    second: out.second,
  };
}

// Converts a wall-clock time in an IANA zone to the matching UTC instant (DST-safe iteration).
function localWallToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0);
  let instant = target;
  for (let index = 0; index < 3; index += 1) {
    const seen = zonedParts(new Date(instant), timeZone);
    const wallAsUtc = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second);
    const offset = wallAsUtc - instant;
    const candidate = target - offset;
    if (candidate === instant) break;
    instant = candidate;
  }
  return new Date(instant);
}

function shiftLocalDay(year: number, month: number, day: number, days: number): { year: number; month: number; day: number } {
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

function computeTaskNextRunAt(schedule: ScheduledTask['schedule'], timezone: string, preferredTime: string | null): string | null {
  const now = Date.now();
  if (schedule === 'once') return null;
  const intervalMs = (schedule === 'weekly' ? 7 : 1) * 24 * 60 * 60 * 1000;
  if (!preferredTime || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(preferredTime)) {
    return new Date(now + intervalMs).toISOString();
  }
  try {
    const [hour, minute] = preferredTime.split(':').map(Number);
    const local = zonedParts(new Date(now), timezone);

    if (schedule === 'weekly') {
      const ahead = shiftLocalDay(local.year, local.month, local.day, 7);
      return localWallToUtc(ahead.year, ahead.month, ahead.day, hour, minute, timezone).toISOString();
    }

    let candidate = localWallToUtc(local.year, local.month, local.day, hour, minute, timezone);
    if (candidate.getTime() <= now) {
      const tomorrow = shiftLocalDay(local.year, local.month, local.day, 1);
      candidate = localWallToUtc(tomorrow.year, tomorrow.month, tomorrow.day, hour, minute, timezone);
    }
    return candidate.toISOString();
  } catch {
    return new Date(now + intervalMs).toISOString();
  }
}

const NATIVE_TEST_NOTIFICATION_ID = 2000000001;

async function scheduleNativeTestNotification(): Promise<{ ok: boolean; pendingFound: boolean; message: string }> {
  const lines: string[] = [];
  let isNative = false;
  let platform = 'unknown';
  try { isNative = Capacitor.isNativePlatform(); } catch (e) { lines.push(`isNativePlatform خطأ: ${formatNotificationError(e)}`); }
  try { platform = Capacitor.getPlatform(); } catch (e) { lines.push(`getPlatform خطأ: ${formatNotificationError(e)}`); }
  lines.push(`isNativePlatform=${isNative} · platform=${platform}`);

  if (!isNative || platform !== 'android') {
    lines.push('اختبار الإشعارات متاح على أندرويد فقط.');
    return { ok: false, pendingFound: false, message: lines.join('\n') };
  }

  let permDisplay = 'unknown';
  let exactState: string = 'unknown';
  try {
    const perm = await withTimeout(LocalNotifications.checkPermissions(), 10_000);
    permDisplay = String(perm.display);
    lines.push(`checkPermissions.display=${permDisplay}`);
    if (perm.display !== 'granted') {
      const granted = await requestNativeNotificationPermission();
      lines.push(`requestPermissions بعد الرفض=${granted}`);
    }
  } catch (e) {
    lines.push(`checkPermissions خطأ: ${formatNotificationError(e)}`);
  }
  try {
    exactState = String(await checkNativeExactAlarm());
    lines.push(`checkExactNotificationSetting=${exactState}`);
  } catch (e) {
    lines.push(`checkExactNotificationSetting خطأ: ${formatNotificationError(e)}`);
  }

  let nativeDiagnose = 'غير متاح';
  try {
    const d = await withTimeout(veloxAlarmPlugin.diagnose(), 10_000);
    nativeDiagnose = `canPost=${d?.canPostNotifications} canExact=${d?.canScheduleExactAlarms} sdk=${d?.sdkInt}`;
  } catch (e) {
    nativeDiagnose = `خطأ: ${formatNotificationError(e)}`;
  }
  lines.push(`VeloxAlarm.diagnose: ${nativeDiagnose}`);

  await ensureNativeNotificationChannel();
  const at = new Date(Date.now() + 10_000);
  lines.push(`الوقت المستهدف: ${at.toISOString()} (بعد 10 ثوانٍ)`);

  // Primary: native setAlarmClock path.
  let alarmClockOk = false;
  try {
    const r = await withTimeout(
      veloxAlarmPlugin.scheduleTestAlarm({
        id: NATIVE_TEST_NOTIFICATION_ID,
        delayMs: 10_000,
        title: 'Velox AI — اختبار',
        body: 'اختبار التنبيه بعد 10 ثوانٍ. أغلق التطبيق الآن وتأكد من الوصول.',
      }),
      10_000,
    );
    alarmClockOk = r?.scheduled === true;
    if (alarmClockOk) void setNativeKeepAlive(true);
    lines.push(`VeloxAlarm.scheduleTestAlarm: scheduled=${alarmClockOk} canPost=${r?.canPostNotifications} canExact=${r?.canScheduleExactAlarms} triggerAtMs=${r?.triggerAtMs}`);
  } catch (e) {
    lines.push(`VeloxAlarm.scheduleTestAlarm خطأ: ${formatNotificationError(e)}`);
  }

  // Fallback/diagnostic: JS LocalNotifications schedule + getPending. Runs
  // ONLY when the native setAlarmClock path failed — arming both paths for
  // the same test caused the two alarms to fight each other.
  let jsOutcome: string = '—';
  let jsPending: string = '—';
  let pendingFound = false;
  if (alarmClockOk) {
    jsOutcome = 'تخطّي: المسار الأصلي نجح — لا تسليح مزدوج لـ LocalNotifications';
  } else {
    try {
      const outcome = await scheduleNativeNotification({
        id: NATIVE_TEST_NOTIFICATION_ID + 1,
        title: 'Velox AI — اختبار JS',
        body: 'اختبار JS بعد 10 ثوانٍ.',
        at,
      });
      jsOutcome = JSON.stringify(outcome);
    } catch (e) {
      jsOutcome = `خطأ: ${formatNotificationError(e)}`;
    }
  }
  lines.push(`LocalNotifications.schedule (احتياطي): ${jsOutcome}`);
  try {
    const pending = await withTimeout(LocalNotifications.getPending(), 10_000);
    pendingFound = pending.notifications.some((n) => n.id === NATIVE_TEST_NOTIFICATION_ID + 1);
    jsPending = `count=${pending.notifications.length} ids=${pending.notifications.map((n) => n.id).join(',') || '∅'} found=${pendingFound}`;
  } catch (e) {
    jsPending = `خطأ: ${formatNotificationError(e)}`;
  }
  lines.push(`getPending: ${jsPending}`);

  const ok = alarmClockOk;
  if (ok) {
    lines.push('النتيجة: تم تسليح منبه setAlarmClock الأصلي. أغلق التطبيق تماماً (مرّر بعيداً) واقفل الشاشة وانتظر 10 ثوانٍ.');
  } else if (permDisplay !== 'granted') {
    lines.push('النتيجة: إذن الإشعارات غير ممنوح — لا يمكن إظهار أي تنبيه.');
  } else if (exactState !== 'granted') {
    lines.push('النتيجة: المنبّهات الدقيقة موقوفة — فعّلها من إعدادات التطبيق (المنبّهات والتذكيرات).');
  } else {
    lines.push('النتيجة: فشل التسليح الأصلي. انسخ هذا التشخيص الكامل وشاركه.');
  }
  return { ok, pendingFound, message: lines.join('\n') };
}

let keepAliveRunning = false;

async function setNativeKeepAlive(wantRunning: boolean): Promise<void> {
  if (!isNativeAndroid() || keepAliveRunning === wantRunning) return;
  try {
    if (wantRunning) await withTimeout(veloxAlarmPlugin.startKeepAlive(), 10_000);
    else await withTimeout(veloxAlarmPlugin.stopKeepAlive(), 10_000);
    keepAliveRunning = wantRunning;
    logNativeNotification('keep-alive', wantRunning ? 'started' : 'stopped');
  } catch (err) {
    logNativeNotification('keep-alive', `want=${wantRunning} failed: ${formatNotificationError(err)}`);
  }
}

async function syncNativeTaskReminders(taskList: ScheduledTask[]): Promise<void> {
  if (!isNativeAndroid() || !isNativeNotificationsEnabled()) {
    void setNativeKeepAlive(false);
    return;
  }
  if (!(await ensureNativeNotificationsReady())) return;
  await ensureNativeNotificationChannel();
  const seen = new Set<string>();
  let hasFuture = false;
  for (const task of taskList) {
    seen.add(task.id);
    const scheduled = readNativeReminderSchedule()[task.id];
    const wanted = task.is_active && task.next_run_at ? task.next_run_at : null;
    if (wanted && scheduled && scheduled !== wanted) await cancelNativeReminder(task.id);
    else if (!wanted && scheduled) await cancelNativeReminder(task.id);
    const outcome = await scheduleNativeTaskReminder(task);
    if (outcome?.ok && wanted && new Date(wanted).getTime() > Date.now()) hasFuture = true;
  }
  for (const taskId of Object.keys(readNativeReminderSchedule())) {
    if (!seen.has(taskId)) await cancelNativeReminder(taskId);
  }
  // Any armed future alarm (or a pending 10s test) keeps the silent service
  // alive; with nothing armed it stops to save battery.
  await setNativeKeepAlive(hasFuture);
}

function ScheduledTasksModal({ onClose }: { onClose: () => void }) {
  const [browserTimezone] = useState(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  });
  const [tasks, setTasks] = useState<ScheduledTask[]>(() => readCachedTasks());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  const [taskType, setTaskType] = useState<ScheduledTask['task_type']>('text');
  const [schedule, setSchedule] = useState<ScheduledTask['schedule']>('daily');
  const [preferredTime, setPreferredTime] = useState('');
  const [webhook, setWebhook] = useState('');
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, ScheduledTask>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copiedTimerRef = useRef<number | null>(null);

  const [pushPermission, setPushPermission] = useState<NotificationPermission>(() =>
    typeof Notification !== 'undefined' ? Notification.permission : 'default',
  );
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushLoading, setPushLoading] = useState(false);
  const [testLoading, setTestLoading] = useState(false);
  const [exactAlarmState, setExactAlarmState] = useState<'granted' | 'denied' | 'unknown'>('unknown');

  useEffect(() => {
    if (IS_ELECTRON) {
      setPushSubscribed(isDesktopNotificationsEnabled());
      return;
    }
    if (isNativeAndroid()) {
      setPushSubscribed(isNativeNotificationsEnabled());
      void (async () => {
        try {
          const status = await LocalNotifications.checkPermissions();
          if (status.display === 'granted') setPushPermission('granted');
          else if (status.display === 'denied') setPushPermission('denied');
        } catch {}
        void ensureNativeNotificationChannel();
        setExactAlarmState(await checkNativeExactAlarm());
      })();
      return;
    }
    if (typeof Notification === 'undefined') return;
    setPushPermission(Notification.permission);
    if (Notification.permission === 'granted' && 'serviceWorker' in navigator) {
      withTimeout(navigator.serviceWorker.ready, 5000)
        .then((reg) => reg.pushManager.getSubscription())
        .then((sub) => setPushSubscribed(sub !== null))
        .catch(() => {});
    }
  }, []);

  const subscribePush = async () => {
    // Check the environment first, before touching ServiceWorker/PushManager:
    // in Electron those promises may never settle and freeze the button on "جارٍ…".
    if (isElectronEnv()) {
      setError('');
      try {
        localStorage.setItem(DESKTOP_NOTIFY_KEY, 'enabled');
      } catch {}
      try {
        setPushSubscribed(true);
        setPushPermission('granted');
        setNotice('تم تفعيل إشعارات سطح المكتب. ستصلك تنبيهات عند اكتمال أو فشل المهام.');
        showDesktopNotification('Velox AI', 'تم تفعيل إشعارات سطح المكتب بنجاح');
      } finally {
        setPushLoading(false);
      }
      return;
    }
    // Native Android: use Capacitor local notifications instead of Web Push.
    if (isNativeAndroid()) {
      setPushLoading(true);
      setError('');
      try {
        const granted = await requestNativeNotificationPermission();
        if (!granted) {
          setPushPermission('denied');
          setError('تم رفض إذن الإشعارات. فعّله من إعدادات التطبيق.');
          return;
        }
        setPushPermission('granted');
        await ensureNativeNotificationChannel();
        setExactAlarmState(await checkNativeExactAlarm());
        setNativeNotificationsEnabled(true);
        setPushSubscribed(true);
        void syncNativeTaskReminders(tasks);
        const welcome = await scheduleNativeNotification({ id: 1, title: 'Velox AI', body: 'تم تفعيل الإشعارات بنجاح' });
        if (!welcome.ok) {
          setNotice('تم تفعيل الإشعارات. لم تظهر رسالة التأكيد، تحقق من إعدادات الإشعارات.');
        } else {
          setNotice('تم تفعيل الإشعارات بنجاح. ستصلك تنبيهات عند اكتمال أو فشل المهام.');
        }
      } catch {
        setError('تعذّر تفعيل الإشعارات. حاول مرة أخرى.');
      } finally {
        setPushLoading(false);
      }
      return;
    }
    setPushLoading(true);
    setError('');
    try {
      if (typeof Notification === 'undefined' || !('serviceWorker' in navigator)) {
        setError('المتصفح لا يدعم الإشعارات.');
        return;
      }
      let permission = Notification.permission;
      if (permission === 'default') {
        permission = await withTimeout(Notification.requestPermission(), 15_000);
      }
      setPushPermission(permission);
      if (permission !== 'granted') {
        setError('تم رفض إذن الإشعارات. فعّله من إعدادات المتصفح.');
        return;
      }

      const keyRes = await fetch(apiUrl('/api/push-subscriptions'), {
        headers: authAccessToken ? { Authorization: `Bearer ${authAccessToken}` } : {},
        signal: AbortSignal.timeout(10_000),
      });
      const keyData = await keyRes.json().catch(() => null);
      const publicKey = keyData?.publicKey;
      if (!publicKey) {
        setError('المفتاح العام للإشعارات غير مهيأ على الخادم.');
        return;
      }

      const reg = await withTimeout(navigator.serviceWorker.ready, 10_000);
      const existingSub = await withTimeout(reg.pushManager.getSubscription(), 10_000);
      if (existingSub) {
        await withTimeout(existingSub.unsubscribe(), 10_000);
      }

      const subscription = await withTimeout(
        reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: publicKey,
        }),
        15_000,
      );

      const saveRes = await fetch(apiUrl('/api/push-subscriptions'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authAccessToken ? { Authorization: `Bearer ${authAccessToken}` } : {}),
        },
        body: JSON.stringify({
          subscription: subscription.toJSON(),
          userAgent: navigator.userAgent.slice(0, 1024),
        }),
        signal: AbortSignal.timeout(10_000),
      });

      if (saveRes.ok) {
        setPushSubscribed(true);
        setNotice('تم تفعيل الإشعارات بنجاح. ستصلك تنبيهات عند اكتمال أو فشل المهام.');
      } else {
        setError('تعذّر حفظ الاشتراك على الخادم.');
      }
    } catch {
      setError('تعذّر تفعيل الإشعارات. تأكد من دعم المتصفح ثم أعد المحاولة.');
    } finally {
      setPushLoading(false);
    }
  };

  const unsubscribePush = async () => {
    if (isElectronEnv()) {
      try {
        localStorage.removeItem(DESKTOP_NOTIFY_KEY);
      } catch {}
      setPushSubscribed(false);
      setNotice('تم إيقاف إشعارات سطح المكتب.');
      setPushLoading(false);
      return;
    }
    if (isNativeAndroid()) {
      setNativeNotificationsEnabled(false);
      try {
        await LocalNotifications.cancelAll();
      } catch {}
      // Native setAlarmClock alarms survive cancelAll — disarm each explicitly.
      for (const task of tasks) await cancelNativeAlarmClock(nativeReminderId(task.id));
      await cancelNativeAlarmClock(NATIVE_TEST_NOTIFICATION_ID);
      await setNativeKeepAlive(false);
      try {
        localStorage.removeItem(`${NATIVE_NOTIFY_KEY}-reminders`);
      } catch {}
      setPushSubscribed(false);
      setNotice('تم إيقاف الإشعارات.');
      setPushLoading(false);
      return;
    }
    if (!('serviceWorker' in navigator)) return;
    setPushLoading(true);
    try {
      const reg = await withTimeout(navigator.serviceWorker.ready, 10_000);
      const sub = await withTimeout(reg.pushManager.getSubscription(), 10_000);
      if (sub) {
        const endpoint = sub.endpoint;
        await withTimeout(sub.unsubscribe(), 10_000);
        await fetch(apiUrl(`/api/push-subscriptions?endpoint=${encodeURIComponent(endpoint)}`), {
          method: 'DELETE',
          headers: authAccessToken ? { Authorization: `Bearer ${authAccessToken}` } : {},
          signal: AbortSignal.timeout(10_000),
        }).catch(() => {});
      }
      setPushSubscribed(false);
      setNotice('تم إيقاف الإشعارات.');
    } catch {
      setError('تعذّر إيقاف الإشعارات.');
    } finally {
      setPushLoading(false);
    }
  };

  const load = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await tasksRequest<{ tasks: ScheduledTask[]; error?: string }>('GET', '');
      if (res.ok && res.data && Array.isArray(res.data.tasks)) {
        setTasks(res.data.tasks);
        writeCachedTasks(res.data.tasks);
        void syncNativeTaskReminders(res.data.tasks);
        setError('');
      } else if (!silent) {
        // Keep the instant cache visible; only surface the failure when there is nothing cached.
        if (readCachedTasks().length === 0) {
          setError(res.data?.error || `تعذّر تحميل المهام (HTTP ${res.status}).`);
        }
      }
    } catch {
      if (!silent) setError('تعذّر تحميل المهام. تحقق من الاتصال ثم أعد المحاولة.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    const interval = window.setInterval(() => void load(true), 15_000);
    return () => window.clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const loadDetail = async (id: string) => {
    const res = await tasksRequest<{ task: ScheduledTask; error?: string }>('GET', `?id=${encodeURIComponent(id)}`);
    if (res.ok && res.data?.task) {
      setDetails((prev) => ({ ...prev, [id]: res.data!.task }));
      return res.data.task;
    }
    return null;
  };

  const createTask = async () => {
    const cleanTitleValue = title.trim();
    const cleanInstructions = instructions.trim();
    if (!cleanTitleValue || !cleanInstructions) {
      setError('أكمل عنوان المهمة والتعليمات أولاً.');
      return;
    }
    if (cleanInstructions.length > TASK_MAX_INSTRUCTIONS) {
      setError(`التعليمات أطول من الحد المسموح (${TASK_MAX_INSTRUCTIONS} حرف).`);
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const res = await tasksRequest<{ task: ScheduledTask; error?: string }>('POST', '', {
        title: cleanTitleValue,
        instructions: cleanInstructions,
        task_type: taskType,
        schedule,
        timezone: browserTimezone,
        preferred_time: preferredTime || null,
        webhook_url: webhook.trim() || null,
      }, 8_000);
      if (!res.ok) {
        setError(res.data?.error || `تعذّر إنشاء المهمة (HTTP ${res.status}). تحقّق من الاتصال ثم أعد المحاولة.`);
        return;
      }
      // Supabase saved the task: update the UI and confirm immediately. Native
      // arming below is fire-and-forget and must never block this path.
      const createdTask = res.data?.task;
      const nextRunAt = createdTask?.next_run_at ?? computeTaskNextRunAt(schedule, browserTimezone, preferredTime || null);
      setFormOpen(false);
      setTitle('');
      setInstructions('');
      setWebhook('');
      setTaskType('text');
      setSchedule('daily');
      setPreferredTime('');
      if (createdTask) {
        setTasks((prev) => {
          const next = [createdTask, ...prev.filter((t) => t.id !== createdTask.id)];
          writeCachedTasks(next);
          return next;
        });
      }
      setNotice('تم إنشاء المهمة. ستعمل في الخلفية حسب الجدول حتى لو أغلقت التطبيق.');
      // Background-only: arm the local alarm + keep-alive, fully caught. Any
      // bridge hang/rejection is logged, never surfaced to the create flow.
      void (async () => {
        try {
          if (createdTask) {
            const taskToArm = nextRunAt ? { ...createdTask, next_run_at: nextRunAt } : createdTask;
            await scheduleNativeTaskReminder(taskToArm);
          }
          await setNativeKeepAlive(true);
        } catch (err) {
          logNativeNotification('createTask-arm', formatNotificationError(err));
        }
      })();
      // Background refresh: the list already shows the new task optimistically.
      void load(true);
    } catch (err) {
      // tasksRequest rethrows on network/abort errors; never leave saving stuck.
      // Abort (our 8s timeout) happens on slow networks — say so plainly instead of a raw error.
      const timedOut = err instanceof DOMException && err.name === 'AbortError';
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      setError(timedOut
        ? 'انتهت مهلة إنشاء المهمة بعد 8 ثوانٍ (بطء في الشبكة أو الخادم). تحقّق من الاتصال ثم أعد المحاولة.'
        : offline
          ? 'لا يوجد اتصال بالإنترنت الآن. تحقّق من الشبكة ثم أعد المحاولة.'
          : `تعذّر إنشاء المهمة: ${formatNotificationError(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const runNow = async (task: ScheduledTask) => {
    setBusyId(task.id);
    setError('');
    setNotice('');
    try {
      const res = await tasksRequest<{ ok?: boolean; status?: string; error?: string }>(
        'POST',
        `?action=run&id=${encodeURIComponent(task.id)}`,
        undefined,
        75_000,
      );
      const status = res.data?.status;
      if (status === 'completed') {
        setNotice('اكتملت المهمة بنجاح. حُدّثت النتيجة أدناه.');
      } else if (status === 'timeout') {
        setError('انتهت مهلة التنفيذ وحُرِّر القفل تلقائياً دون فقدان المهمة. أعد المحاولة بعد قليل.');
      } else if (res.ok || status === 'failed') {
        setError(res.data?.error || 'فشل تنفيذ المهمة. راجع التعليمات ثم أعد المحاولة.');
      } else {
        setError(res.data?.error || `تعذّر تشغيل المهمة (HTTP ${res.status}).`);
      }
      await load();
      if (task.task_type === 'text_image') await loadDetail(task.id);
    } finally {
      setBusyId(null);
    }
  };

  const toggleActive = async (task: ScheduledTask) => {
    setError('');
    setNotice('');
    const res = await tasksRequest<{ task?: ScheduledTask; error?: string }>(
      'PATCH',
      `?id=${encodeURIComponent(task.id)}`,
      { is_active: !task.is_active },
    );
    if (!res.ok) {
      setError(res.data?.error || `تعذّر تحديث المهمة (HTTP ${res.status}).`);
      return;
    }
    const updatedTask = res.data?.task;
    if (task.is_active) {
      void cancelNativeReminder(task.id);
    } else if (updatedTask) {
      // Re-activation: register immediately from the server row, not only via load().
      void scheduleNativeTaskReminder(updatedTask);
    }
    await load();
  };

  const deleteTask = async (task: ScheduledTask) => {
    if (!window.confirm(`حذف المهمة «${task.title}» نهائياً؟`)) return;
    setError('');
    setNotice('');
    const res = await tasksRequest<{ ok?: boolean; error?: string }>('DELETE', `?id=${encodeURIComponent(task.id)}`);
    if (!res.ok) {
      setError(res.data?.error || `تعذّر حذف المهمة (HTTP ${res.status}).`);
      return;
    }
    setDetails((prev) => {
      const next = { ...prev };
      delete next[task.id];
      return next;
    });
    void cancelNativeReminder(task.id);
    setNotice('تم حذف المهمة.');
    await load();
  };

  const copyResult = async (task: ScheduledTask) => {
    const text = task.last_result || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(task.id);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopiedId(null), 1600);
    } catch {
      setError('تعذّر النسخ إلى الحافظة على هذا المتصفح.');
    }
  };

  const copyImage = async (task: ScheduledTask) => {
    const taskDetail = details[task.id];
    const src = taskDetail?.last_result_image;
    if (!src) return;
    try {
      const blob = await (await fetch(src)).blob();
      const ClipboardItemCtor = (window as any).ClipboardItem;
      if (!ClipboardItemCtor) throw new Error('ClipboardItem unavailable');
      await navigator.clipboard.write([new ClipboardItemCtor({ [blob.type || 'image/png']: blob })]);
      setCopiedId(`img-${task.id}`);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => setCopiedId(null), 1600);
    } catch {
      try {
        await navigator.clipboard.writeText(src);
        setNotice('تم نسخ رابط الصورة بدلاً من الصورة نفسها لأن المتصفح لا يدعم نسخ الصور.');
      } catch {
        setError('تعذّر نسخ الصورة على هذا المتصفح.');
      }
    }
  };

  const inputClass =
    'w-full rounded-lg bg-[var(--bg-elev)] px-3 py-2 text-xs text-[var(--text-main)] placeholder:text-[var(--text-dim)] focus:outline-none focus:ring-1 focus:ring-[var(--focus-ring)]';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 backdrop-blur-sm md:p-6" onClick={onClose}>
      <div
        dir="rtl"
        className="glass-card glass-modal-dark flex max-h-[90vh] w-full max-w-3xl flex-col rounded-[24px] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-4 py-3">
          <div className="flex items-center gap-2">
            <Icon icon={CalendarCheck} className="h-4 w-4 text-[#38BDF8]" />
            <h2 className="text-sm font-semibold text-[var(--text-strong)]">المهام المجدولة</h2>
            <span className="rounded-full bg-[var(--bg-elev)] px-1.5 text-[10px] text-[var(--text-muted)]">{tasks.length}</span>
          </div>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon={X} className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          <div className="flex items-center justify-between rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)]/40 px-3 py-2.5">
            <div className="flex items-center gap-2">
              {pushSubscribed ? (
                <Icon icon={Bell} className="h-3.5 w-3.5 text-[#38BDF8]" />
              ) : (
                <Icon icon={BellSlash} className="h-3.5 w-3.5 text-[var(--text-dim)]" />
              )}
              <span className="text-[11px] font-medium text-[var(--text-main)]">
                إشعارات المهام
              </span>
              <span className="text-[10px] text-[var(--text-dim)]">
                {(IS_ELECTRON || isNativeAndroid()) && pushSubscribed
                  ? 'مفعّلة (محلية)'
                  : pushPermission === 'granted' && pushSubscribed
                    ? 'مفعّلة'
                    : pushPermission === 'denied'
                      ? (IS_ELECTRON || isNativeAndroid()) ? 'محظورة من النظام' : 'محظورة من المتصفح'
                      : 'معطّلة'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void (pushSubscribed ? unsubscribePush() : subscribePush())}
              disabled={pushLoading || (!IS_ELECTRON && !isNativeAndroid() && pushPermission === 'denied')}
              className={`rounded-lg px-3 py-1.5 text-[11px] font-medium transition-colors disabled:opacity-60 ${
                pushSubscribed
                  ? 'border border-red-500/30 text-red-500 hover:bg-red-500/10'
                  : 'bg-[#2563EB] text-white hover:bg-[#1D4ED8]'
              }`}
            >
              {pushLoading
                ? 'جارٍ…'
                : pushSubscribed
                  ? 'إيقاف'
                  : 'تفعيل'}
            </button>
          </div>

          {isNativeAndroid() && (
            <div className="space-y-2">
              <button
                type="button"
                disabled={testLoading}
                onClick={() => {
                  void (async () => {
                    setTestLoading(true);
                    setError('');
                    setNotice('');
                    try {
                      const result = await scheduleNativeTestNotification();
                      // Full diagnostic dump in an alert so it survives even if
                      // the in-app notice is dismissed; the notice mirrors it.
                      window.alert(result.message);
                      if (result.ok) setNotice(result.message);
                      else setError(result.message);
                    } finally {
                      setTestLoading(false);
                    }
                  })();
                }}
                className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)]/40 px-3 py-2 text-[11px] font-medium text-[var(--text-main)] hover:bg-[var(--bg-elev)] disabled:opacity-60"
              >
                {testLoading ? 'جارٍ جدولة الاختبار…' : 'اختبار تنبيه بعد 10 ثوانٍ'}
              </button>
              <p className="text-center text-[10px] leading-4 text-[var(--text-dim)]">
                يجدول منبّهاً أصلياً (setAlarmClock) بعد 10 ثوانٍ، ثم يعرض تشخيص الأذونات والحالة الكامل. أغلق التطبيق واقفل الشاشة للتحقق من الوصول دون فتحه.
              </p>
            </div>
          )}

          {isNativeAndroid() && exactAlarmState === 'denied' && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2.5">
              <span className="text-[11px] leading-5 text-amber-600 dark:text-amber-300">
                المنبّهات الدقيقة موقوفة: قد تتأخر الإشعارات المجدولة. فعّلها لتصل في وقتها.
              </span>
              <button
                type="button"
                onClick={() => {
                  void (async () => {
                    const next = await openExactAlarmSettings();
                    setExactAlarmState(next);
                    if (next === 'granted') {
                      setNotice('تم تفعيل المنبّهات الدقيقة. ستصل الإشعارات المجدولة في وقتها.');
                    } else {
                      setError('ما زالت المنبّهات الدقيقة موقوفة. ستصل الإشعارات المجدولة متأخرة بعض الشيء.');
                    }
                  })();
                }}
                className="shrink-0 rounded-lg bg-amber-600 px-3 py-1.5 text-[11px] font-medium text-white"
              >
                فتح الإعدادات
              </button>
            </div>
          )}

          {error && (
            <div className="flex items-start gap-1.5 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11px] text-red-500 dark:text-red-400">
              <Icon icon={XCircle} className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {notice && (
            <div className="flex items-start gap-1.5 rounded-lg border border-sky-400/30 bg-sky-400/10 px-3 py-2 text-[11px] text-[#0284C7] dark:text-[#7DD3FC]">
              <Icon icon={CheckCircle} className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{notice}</span>
            </div>
          )}

          <div className="rounded-xl border border-[var(--border-color)]">
            <button
              type="button"
              onClick={() => setFormOpen((open) => !open)}
              className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs font-medium text-[var(--text-main)] hover:bg-[var(--bg-elev)]"
            >
              <span className="flex items-center gap-1.5">
                <Icon icon={Plus} className="h-3.5 w-3.5 text-[#38BDF8]" /> مهمة جديدة
              </span>
              <span className="text-[10px] text-[var(--text-dim)]">3 مهام نشطة كحد أقصى · المنطقة الزمنية: {browserTimezone}</span>
            </button>

            {formOpen && (
              <div className="space-y-2 border-t border-[var(--border-color)] p-3">
                <input
                  type="text"
                  value={title}
                  maxLength={120}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="عنوان المهمة (مثال: ملخص أخبار الذكاء الاصطناعي اليومي)"
                  className={inputClass}
                />
                <textarea
                  value={instructions}
                  maxLength={TASK_MAX_INSTRUCTIONS}
                  onChange={(event) => setInstructions(event.target.value)}
                  placeholder="تعليمات التنفيذ… ما الذي تريد أن تنجزه هذه المهمة في كل مرة؟"
                  rows={3}
                  className={`${inputClass} resize-none`}
                />
                <div className="flex items-center justify-between text-[10px] text-[var(--text-dim)]">
                  <span>التعليمات تُنفَّذ تلقائياً في الخلفية.</span>
                  <span>{instructions.length}/{TASK_MAX_INSTRUCTIONS}</span>
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  <label className="block text-[11px] text-[var(--text-soft)]">
                    النوع
                    <select value={taskType} onChange={(event) => setTaskType(event.target.value as ScheduledTask['task_type'])} className={`${inputClass} mt-1`}>
                      <option value="text">نص فقط</option>
                      <option value="text_image">نص + صورة</option>
                    </select>
                  </label>
                  <label className="block text-[11px] text-[var(--text-soft)]">
                    التكرار
                    <select value={schedule} onChange={(event) => setSchedule(event.target.value as ScheduledTask['schedule'])} className={`${inputClass} mt-1`}>
                      <option value="daily">يومياً</option>
                      <option value="weekly">أسبوعياً</option>
                      <option value="once">مرة واحدة</option>
                    </select>
                  </label>
                  <label className="block text-[11px] text-[var(--text-soft)]">
                    وقت التنفيذ ({browserTimezone})
                    <input
                      type="time"
                      value={preferredTime}
                      onChange={(event) => setPreferredTime(event.target.value)}
                      className={`${inputClass} mt-1`}
                    />
                    <span className="mt-0.5 block text-[9px] text-[var(--text-dim)]">اتركه فارغاً للتنفيذ فوراً</span>
                  </label>
                </div>
                <label className="block text-[11px] text-[var(--text-soft)]">
                  رابط Webhook اختياري (https فقط، يُستدعى عند اكتمال كل تنفيذ)
                  <div className="relative mt-1">
                    <Icon icon={Link} className="pointer-events-none absolute right-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-[var(--text-dim)]" />
                    <input
                      type="url"
                      dir="ltr"
                      value={webhook}
                      onChange={(event) => setWebhook(event.target.value)}
                      placeholder="https://example.com/hooks/velox"
                      className={`${inputClass} pl-3 pr-8 text-left`}
                    />
                  </div>
                </label>
                <button
                  type="button"
                  onClick={() => void createTask()}
                  disabled={saving}
                  className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#2563EB] px-3 py-2 text-xs font-medium text-white transition-colors hover:bg-[#1D4ED8] disabled:opacity-60"
                >
                  {saving ? <Icon icon={CircleNotch} className="h-3.5 w-3.5 animate-spin" /> : <Icon icon={Plus} className="h-4.5 w-4.5" />}
                  {saving ? 'جارٍ الإنشاء…' : 'إنشاء المهمة'}
                </button>
                {/* Inline failure surface: the modal-level banner can sit above the fold on
                    small phones, so the create error is also shown right under the button. */}
                {error && !saving && (
                  <p role="alert" className="text-center text-[11px] font-medium text-red-500 dark:text-red-400">{error}</p>
                )}
              </div>
            )}
          </div>

          {loading ? (
            <p className="px-2 py-6 text-center text-xs text-[var(--text-dim)]">جارٍ تحميل المهام…</p>
          ) : tasks.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-[var(--text-dim)]">لا توجد مهام مجدولة بعد. أنشئ أول مهمة وسيعملها الخادم في الخلفية.</p>
          ) : (
            <div className="space-y-2">
              {tasks.map((task) => {
                const status = scheduledTaskStatus(task);
                const taskDetail = details[task.id];
                const running = busyId === task.id;
                return (
                  <div key={task.id} className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)]/40 p-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold text-[var(--text-strong)]">{task.title}</p>
                        <p className="mt-0.5 text-[10px] text-[var(--text-dim)]">
                          {TASK_TYPE_LABELS[task.task_type]} · {TASK_SCHEDULE_LABELS[task.schedule]} · {task.timezone}
                          {task.preferred_time ? ` · ${task.preferred_time} محلياً` : ''}
                          {!task.is_active && ' · موقوفة'}
                        </p>
                      </div>
                      <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] ${status.className}`}>{status.label}</span>
                    </div>

                    <p className="mt-2 max-h-16 overflow-hidden whitespace-pre-wrap break-words text-[11px] leading-5 text-[var(--text-soft)]">
                      {task.instructions}
                    </p>

                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-[var(--text-dim)]">
                      <span className="inline-flex items-center gap-1">
                        <Icon icon={ArrowClockwise} className="h-4 w-4" /> آخر تشغيل: {formatTaskTime(task.last_run_at)}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Icon icon={Timer} className="h-4 w-4" /> القادم: {task.is_active ? formatTaskTime(task.next_run_at) : 'موقوفة'}
                      </span>
                      {task.webhook_url && (
                        <span className="inline-flex items-center gap-1" title={task.webhook_url}>
                          <Icon icon={Link} className="h-4 w-4" /> Webhook{task.last_webhook_status ? ` (${task.last_webhook_status})` : ''}
                        </span>
                      )}
                    </div>

                    {(task.last_status === 'failed' || task.last_status === 'timeout') && task.last_error && (
                      <p className="mt-2 rounded-lg border border-red-500/25 bg-red-500/5 px-2 py-1.5 text-[10px] leading-4 text-red-500 dark:text-red-400">
                        السبب: {task.last_error}
                      </p>
                    )}

                    {task.last_result && (
                      <div className="mt-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-main)]/60 p-2">
                        <div className="mb-1 flex items-center justify-between">
                          <span className="text-[10px] font-medium text-[var(--text-soft)]">نتيجة آخر تشغيل</span>
                          <button
                            type="button"
                            onClick={() => void copyResult(task)}
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]"
                          >
                            {copiedId === task.id ? <Icon icon={Check} className="h-3 w-3 text-[#38BDF8]" /> : <Icon icon={Copy} className="h-4 w-4" />}
                            {copiedId === task.id ? 'تم النسخ' : 'نسخ'}
                          </button>
                        </div>
                        <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-sans text-[11px] leading-5 text-[var(--text-main)]">
                          {task.last_result}
                        </pre>
                      </div>
                    )}

                    {task.task_type === 'text_image' && task.last_status === 'completed' && (
                      <div className="mt-2">
                        {taskDetail?.last_result_image ? (
                          <div className="space-y-1.5">
                            <img
                              src={taskDetail.last_result_image}
                              alt="نتيجة المهمة"
                              className="max-h-56 w-full rounded-lg border border-[var(--border-color)] object-contain bg-black/20"
                            />
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => void copyImage(task)}
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-color)] px-2 py-1 text-[10px] text-[var(--text-soft)] hover:bg-[var(--bg-elev)]"
                              >
                                {copiedId === `img-${task.id}` ? <Icon icon={Check} className="h-3 w-3 text-[#38BDF8]" /> : <Icon icon={Copy} className="h-4 w-4" />}
                                {copiedId === `img-${task.id}` ? 'تم النسخ' : 'نسخ الصورة'}
                              </button>
                              <a
                                href={taskDetail.last_result_image}
                                download={`velox-task-${task.id}.png`}
                                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-color)] px-2 py-1 text-[10px] text-[var(--text-soft)] hover:bg-[var(--bg-elev)]"
                              >
                                <Icon icon={DownloadSimple} className="h-4 w-4" /> تنزيل
                              </a>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void loadDetail(task.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-color)] px-2 py-1 text-[10px] text-[var(--text-soft)] hover:bg-[var(--bg-elev)]"
                          >
                            <Icon icon={ImageIcon} className="h-4 w-4" /> عرض صورة آخر نتيجة
                          </button>
                        )}
                      </div>
                    )}

                    <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-[var(--border-color)] pt-2">
                      <button
                        type="button"
                        onClick={() => void runNow(task)}
                        disabled={running || !task.is_active}
                        className="inline-flex items-center gap-1 rounded-lg bg-[#2563EB] px-2.5 py-1 text-[10px] font-medium text-white transition-colors hover:bg-[#1D4ED8] disabled:opacity-50"
                      >
                        {running ? <Icon icon={CircleNotch} className="h-3 w-3 animate-spin" /> : <Icon icon={Play} className="h-4 w-4" />}
                        {running ? 'جارٍ التشغيل…' : 'تشغيل الآن'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void toggleActive(task)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-color)] px-2.5 py-1 text-[10px] text-[var(--text-soft)] hover:bg-[var(--bg-elev)]"
                      >
                        <Icon icon={ArrowClockwise} className="h-4 w-4" /> {task.is_active ? 'إيقاف' : 'تفعيل'}
                      </button>
                      <button
                        type="button"
                        onClick={() => void deleteTask(task)}
                        className="mr-auto inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] text-red-500 hover:bg-red-500/10 dark:text-red-400"
                      >
                        <Icon icon={Trash} className="h-4 w-4" /> حذف
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

        </div>
      </div>
    </div>
  );
}

interface AuthPromptModalProps {
  notice: string;
  name: string;
  pass: string;
  busy: boolean;
  error: string;
  googleBusy: boolean;
  lockRemaining: number;
  onNameChange: (value: string) => void;
  onPassChange: (value: string) => void;
  onSubmit: (event: React.FormEvent) => void;
  onGoogle: () => void;
  onSwitchToRegister: () => void;
  onClose: () => void;
}

// Compact login dialog used when an API call proves the session is gone.
// It reuses the same credentials/Google entry points as the full login screen so a
// single sign-in restores access without a second modal stack.
function AuthPromptModal({
  notice,
  name,
  pass,
  busy,
  error,
  googleBusy,
  lockRemaining,
  onNameChange,
  onPassChange,
  onSubmit,
  onGoogle,
  onSwitchToRegister,
  onClose,
}: AuthPromptModalProps) {
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/70 p-4" onClick={onClose}>
      <motion.div
        initial={{ opacity: 0, scale: 0.97, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 320, damping: 28 }}
        className="w-full max-w-sm space-y-3 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="تسجيل الدخول"
      >
        <div className="flex items-start gap-2.5">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#38BDF8]/15 text-[#38BDF8]">
            <Icon icon={Lock} className="h-4.5 w-4.5" />
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-bold text-[var(--text-strong)]">تسجيل الدخول مطلوب</h2>
            <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">{notice}</p>
          </div>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] transition-colors hover:text-[var(--text-strong)]">
            <Icon icon={X} className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={onSubmit} className="space-y-2.5">
          <label className="auth-field flex items-center gap-2 px-3 py-2">
            <Icon icon={Envelope} className="h-4 w-4 shrink-0 text-[var(--text-dim)]" />
            <input
              type="text"
              placeholder="البريد الإلكتروني أو اسم المستخدم"
              value={name}
              onChange={(e) => onNameChange(e.target.value)}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-sm text-[var(--text-main)] focus:outline-none"
            />
          </label>
          <label className="auth-field flex items-center gap-2 px-3 py-2">
            <Icon icon={Lock} className="h-4 w-4 shrink-0 text-[var(--text-dim)]" />
            <input
              type="password"
              placeholder="كلمة المرور"
              value={pass}
              onChange={(e) => onPassChange(e.target.value)}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent text-sm text-[var(--text-main)] focus:outline-none"
            />
          </label>
          {error && <p className="text-xs text-red-500 dark:text-red-400">{error}</p>}
          <button
            type="submit"
            disabled={lockRemaining > 0 || busy}
            className="w-full rounded-xl bg-gradient-to-l from-[#2563EB] to-[#3B82F6] py-2.5 text-sm font-semibold text-white shadow-lg shadow-[#2563EB]/30 transition-all hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? 'جارٍ التحقق...' : 'تسجيل الدخول'}
          </button>
        </form>

        <div className="flex items-center gap-2 text-[11px] text-[var(--text-dim)]">
          <span className="h-px flex-1 bg-white/10" />
          <span>أو</span>
          <span className="h-px flex-1 bg-white/10" />
        </div>
        <button
          type="button"
          onClick={onGoogle}
          disabled={googleBusy || busy}
          className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-white shadow ring-1 ring-black/10 transition-all hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <GoogleIcon size={22} />
          <span className="sr-only">{googleBusy ? 'جارٍ الاتصال بـ Google...' : 'المتابعة باستخدام Google'}</span>
        </button>
        <button
          type="button"
          onClick={onSwitchToRegister}
          className="w-full text-center text-xs text-[#0284C7] hover:text-[#38BDF8] dark:text-[#38BDF8]"
        >
          إنشاء حساب جديد
        </button>
      </motion.div>
    </div>
  );
}

export default function App() {
  // The profile blob is sealed with AES-GCM, so it can only be loaded asynchronously
  // (and, when a PIN is configured, only after the vault is unlocked).
  const [accounts, setAccounts] = useState<UserAccount[]>([]);
  const [vaultReady, setVaultReady] = useState(false);
  const [vaultLocked, setVaultLocked] = useState(false);
  const [vaultPin, setVaultPin] = useState('');
  const [vaultError, setVaultError] = useState('');
  const [vaultBusy, setVaultBusy] = useState(false);
  const [activeUserId, setActiveUserId] = useState<string | null>(() => safeStorageGet(ACTIVE_USER_KEY));
  const [isUnlocked, setIsUnlocked] = useState(false);
  const [pinInput, setPinInput] = useState('');
  const [pinFails, setPinFails] = useState(0);
  const [pinLockUntil, setPinLockUntil] = useState(0);
  const [pinDraft, setPinDraft] = useState('');
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [nameInput, setNameInput] = useState('');
  const [passInput, setPassInput] = useState('');
  const [authError, setAuthError] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
  // تشخيص مؤقت لمسار Google Login على Android: يعرض اسم المرحلة ورمز الخطأ فقط، بدون توكنات أو أسرار.
  const [googleDiagnostic, setGoogleDiagnostic] = useState<{ stage: string; code?: string } | null>(null);
  const [deleteAccountOpen, setDeleteAccountOpen] = useState(false);
  const [externalEmail, setExternalEmail] = useState<string | null>(null);
  const [emailVerifiedAt, setEmailVerifiedAt] = useState<string | null>(null);
  const [pendingEmail, setPendingEmail] = useState<string | null>(null);
  const [emailLinkInput, setEmailLinkInput] = useState('');
  const [emailLinkPassword, setEmailLinkPassword] = useState('');
  const [emailLinkBusy, setEmailLinkBusy] = useState(false);
  const [emailLinkMsg, setEmailLinkMsg] = useState('');
  const [emailLinkOk, setEmailLinkOk] = useState(false);
  const [cloudEpoch, setCloudEpoch] = useState(0);
  const [tick, setTick] = useState(Date.now());

  // Startup always opens an empty new chat (null); saved chats are loaded into the sidebar
  // but are never auto-selected. Only a manual sidebar click may set this to a saved id.
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [isTempChat, setIsTempChat] = useState(false);
  const [tempMessages, setTempMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [attachment, setAttachment] = useState<Attachment | null>(null);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [imageMode, setImageMode] = useState(false);
  const [imageStyle, setImageStyle] = useState<string | null>(null);
  const [imageSize, setImageSize] = useState<string>('square');
  const [imageModel, setImageModel] = useState<string>('auto');
  const [webSearch, setWebSearch] = useState<boolean>(() => safeStorageGet(WEB_SEARCH_KEY) !== '0');
  const [agentTeam, setAgentTeam] = useState(false);
  const [agentTeamOpen, setAgentTeamOpen] = useState(false);
  const [agentTeamSections, setAgentTeamSections] = useState<AgentTeamSection[]>([]);
  const [tutorMode, setTutorMode] = useState(false);
  const [tutorOpen, setTutorOpen] = useState(false);
  const [tutorFlashcards, setTutorFlashcards] = useState<{ q: string; a: string }[]>([]);
  const [tutorQuiz, setTutorQuiz] = useState<{ q: string; options: string[]; answerIndex: number }[]>([]);
  const [tutorQuizAnswers, setTutorQuizAnswers] = useState<number[]>([]);
  const [enhancing, setEnhancing] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [authPromptNotice, setAuthPromptNotice] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [guardianOpen, setGuardianOpen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [reportTarget, setReportTarget] = useState<Message | null>(null);
  const [reportedIds, setReportedIds] = useState<Set<string>>(new Set());
  const [editDraftId, setEditDraftId] = useState<string | null>(null);
  const [dictating, setDictating] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [revealCounts, setRevealCounts] = useState<Record<string, number>>({});
  const [revealingId, setRevealingId] = useState<string | null>(null);
  const [personaId, setPersonaId] = useState<string>(() => safeStorageGet(PERSONA_KEY) || 'general');
  const [galleryOpen, setGalleryOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [promptLibOpen, setPromptLibOpen] = useState(false);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [installEvent, setInstallEvent] = useState<BeforeInstallPromptEvent | null>(null);
  const [taskAlerts, setTaskAlerts] = useState<Array<{ id: string; title: string; status: 'completed' | 'failed'; result: string | null }>>([]);
  const [saveError, setSaveError] = useState('');
  const reduceMotion = useReducedMotion();

  const endRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const dictationRef = useRef<SpeechRecognition | null>(null);
  const typerRef = useRef<Record<string, number>>({});
  const revealingIdRef = useRef<string | null>(null);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const programmaticScrollRef = useRef(false);
  const scrollGuardRef = useRef<number | undefined>(undefined);
  const userAwayRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const lastMessageIdRef = useRef<string | null>(null);
  const lastSessionKeyRef = useRef<string | null>(null);
  const sendLockRef = useRef(false);
  // External "Stop generation" handle: cancelling this controller aborts the /api/chat
  // fetch (including the agent-team / tutor streaming paths) so the pending request dies
  // immediately instead of burning the 65s budget or the retry loop.
  const generationAbortRef = useRef<AbortController | null>(null);
  const enhanceLockRef = useRef(false);
  const cloudLoadedRef = useRef<Set<string>>(new Set());
  const cloudReadyRef = useRef<Set<string>>(new Set());
  const syncTimerRef = useRef<number | null>(null);
  const authTimerRef = useRef<number | null>(null);
  const taskPollRef = useRef<number | null>(null);
  const startTaskPollTimer = useRef<(() => void) | null>(null);
  const vaultPinRef = useRef('');
  const pendingSessionRef = useRef<StoredSession | null>(null);
  const googleInFlightRef = useRef(false);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    vaultPinRef.current = vaultPin;
    activeVaultPin = vaultPin;
  }, [vaultPin]);

  // Serialized encrypt-and-store: every state change re-seals the whole profile with the
  // current key, and the write queue keeps concurrent saves from interleaving.
  useEffect(() => {
    if (!vaultReady || vaultLocked || !currentUser) return;
    if (currentUser.settings.pinCode && !isUnlocked) return;
    // Never overwrite the sealed vault with a fresh empty account before the
    // initial cloud fetch settles — that erased chats after re-login.
    if (!cloudReadyRef.current.has(currentUser.id)) return;
    const snapshot = accounts;
    const pin = vaultPinRef.current;
    writeVaultMeta({ pinRequired: pin !== '' });
    writeQueueRef.current = writeQueueRef.current
      .then(async () => {
        const result = await persistAccounts(snapshot, pin);
        if (!result.ok) {
          setSaveError('تعذّر حفظ البيانات محلياً. تحقق من مساحة التخزين.');
        } else {
          setSaveError('');
        }
        if (result.snapshot !== snapshot) {
          setAccounts((prev) => (prev === snapshot ? result.snapshot : prev));
        }
      })
      .catch((error) => {
        console.warn('[storage] secure save failed', error);
        setSaveError('تعذّر حفظ البيانات محلياً.');
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, vaultReady, vaultLocked, isUnlocked, vaultPin]);
  useEffect(() => {
    try {
      if (activeUserId) localStorage.setItem(ACTIVE_USER_KEY, activeUserId);
      else localStorage.removeItem(ACTIVE_USER_KEY);
    } catch {}
  }, [activeUserId]);
  useEffect(() => {
    // Tick once per minute is enough for PIN/login lock countdown display. A 1-second
    // interval forced a React render every second on the Main Thread; this keeps the
    // countdown accurate within a minute while freeing the Main Thread during boot.
    const id = setInterval(() => setTick(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const checkTaskResults = async () => {
      const startEpoch = vaultEpochRef;
      if (!authAccessToken) return;
      const res = await tasksRequest<{ tasks: ScheduledTask[] }>('GET', '');
      if (startEpoch !== vaultEpochRef) return;
      if (!res.ok || !res.data?.tasks) return;
      void syncNativeTaskReminders(res.data.tasks);
      const seen = getSeenRuns();
      for (const task of res.data.tasks) {
        if ((task.last_status === 'completed' || task.last_status === 'failed') && task.last_run_at) {
          if (seen[task.id] !== task.last_run_at) {
            markRunSeen(task.id, task.last_run_at);
            const status = task.last_status as 'completed' | 'failed';
            const alert = {
              id: `${task.id}-${task.last_run_at}`,
              title: task.title,
              status,
              result: task.last_result || null,
            };
            playNotificationBeep();
            const doneBody = status === 'completed' ? 'اكتملت المهمة بنجاح ✓' : 'فشل تنفيذ المهمة ✗';
            if (IS_ELECTRON) {
              if (isDesktopNotificationsEnabled()) {
                showDesktopNotification(task.title, doneBody);
              }
            } else if (isNativeAndroid()) {
              if (isNativeNotificationsEnabled()) {
                void showNativeNotification(
                  nativeNotificationId(`${task.id}:${task.last_run_at}`),
                  task.title,
                  doneBody,
                );
              }
            } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
              try {
                new Notification(task.title, { body: doneBody });
              } catch {}
            }
            setTaskAlerts((prev) => [...prev, alert]);
            window.setTimeout(() => {
              setTaskAlerts((prev) => prev.filter((a) => a.id !== alert.id));
            }, 10_000);
            // The fired reminder is spent: re-arm the next occurrence from the
            // server row (no-op for one-shot tasks, whose next_run_at is null).
            if (isNativeAndroid()) {
              void forgetNativeReminder(task.id);
              void syncNativeTaskReminders(res.data.tasks);
            }
          }
        }
      }
    };
    void checkTaskResults();
    startTaskPollTimer.current = () => {
      if (taskPollRef.current !== null) window.clearInterval(taskPollRef.current);
      taskPollRef.current = window.setInterval(() => void checkTaskResults(), 15_000);
    };
    startTaskPollTimer.current();
    const interval = taskPollRef.current;
    return () => window.clearInterval(interval);
  }, []);

  // Initialize callAuthProxy with setGoogleDiagnostic
  useEffect(() => {
    callAuthProxy = createCallAuthProxy(setGoogleDiagnostic);
  }, []);

  useEffect(() => { try { localStorage.setItem(PERSONA_KEY, personaId); } catch {} }, [personaId]);
  useEffect(() => { try { localStorage.setItem(WEB_SEARCH_KEY, webSearch ? '1' : '0'); } catch {} }, [webSearch]);
  useEffect(() => {
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setInstallEvent(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => setInstallEvent(null);
    window.addEventListener('beforeinstallprompt', onPrompt);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onPrompt);
      window.removeEventListener('appinstalled', onInstalled);
    };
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
  // The full history stays in state and is used as request context on send. Only the
  // newest window is painted while typing; "عرض الرسائل الأقدم" renders it all.
  const visibleMessages = displayedMessages;
  const activePersona = PERSONAS.find((p) => p.id === personaId) || PERSONAS[0];
  const activeTheme: ThemeMode = currentUser?.settings.theme || 'dark';

  // Applies the selected theme to <html> so every CSS variable (and the `dark:` variant) switches
  // together. The choice is saved per account and mirrored to a global key for the login screen.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = activeTheme;
    root.classList.toggle('dark', activeTheme !== 'light');
    root.style.colorScheme = activeTheme === 'light' ? 'light' : 'dark';
    if (currentUser) {
      try { localStorage.setItem(THEME_KEY, activeTheme); } catch {}
    }
  }, [activeTheme, currentUser?.id]);

  const setThemeMode = (theme: ThemeMode) => {
    updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, theme } }));
    try { localStorage.setItem(THEME_KEY, theme); } catch {}
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle('dark', theme !== 'light');
    document.documentElement.style.colorScheme = theme === 'light' ? 'light' : 'dark';
  };
  const galleryImages = (currentUser?.sessions || [])
    .flatMap((s) =>
      s.messages
        .filter((m) => Boolean(m.image))
        .map((m) => ({ id: m.id, src: m.image as string, prompt: m.imagePrompt || m.content, sessionTitle: s.title, timestamp: m.timestamp })),
    )
    .sort((a, b) => b.timestamp - a.timestamp);

  const guard = readLoginGuard();
  // Keyed by normalizeAuthEmail so the lock matches handleAuth's guard key exactly.
  const pendingGuard = guard[normalizeAuthEmail(nameInput)];
  const loginLockRemaining = pendingGuard && pendingGuard.lockUntil > tick ? Math.ceil((pendingGuard.lockUntil - tick) / 1000) : 0;
  const pinLockRemaining = pinLockUntil > tick ? Math.ceil((pinLockUntil - tick) / 1000) : 0;

  // ---------- Chat auto-scroll ----------
  // Scrolling is one-shot: a newly appended message is placed at the top of the viewport so
  // the reply is read from its beginning, and the typewriter never pulls the view down.
  // Any manual scroll upward disables these jumps until the user returns to the bottom.
  const scrollChatTo = (top: number, behavior: ScrollBehavior) => {
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTo({ top: Math.max(0, top), behavior });
    window.clearTimeout(scrollGuardRef.current);
    scrollGuardRef.current = window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, 700);
  };

  const scrollChatToBottom = (behavior: ScrollBehavior) => {
    const el = scrollRef.current;
    if (!el) return;
    userAwayRef.current = false;
    setShowScrollDown(false);
    scrollChatTo(el.scrollHeight, behavior);
  };

    const handleChatScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setShowScrollDown(!atBottom);
    const previous = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    if (programmaticScrollRef.current) return;
    if (atBottom) userAwayRef.current = false;
    else if (el.scrollTop < previous - 6) userAwayRef.current = true;
  };

  const sessionKey = isTempChat ? 'temp' : activeSessionId || 'none';

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const last = displayedMessages[displayedMessages.length - 1];
    const lastId = last?.id ?? null;
    if (lastSessionKeyRef.current !== sessionKey) {
      lastSessionKeyRef.current = sessionKey;
      lastMessageIdRef.current = lastId;
      scrollChatToBottom('auto');
      return;
    }
    if (!last || lastId === lastMessageIdRef.current) return;
    lastMessageIdRef.current = lastId;
    if (last.role === 'user' && isLoading) {
      userAwayRef.current = false;
    } else if (userAwayRef.current) {
      return;
    }
    const node = el.querySelector<HTMLElement>(`[data-mid="${last.id}"]`);
    if (!node) return;
    const offset = node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
    scrollChatTo(offset - 12, 'smooth');
  }, [displayedMessages, sessionKey, isLoading]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setShowScrollDown(el.scrollHeight - el.scrollTop - el.clientHeight >= 80);
  }, [displayedMessages, revealCounts, isLoading]);

  const updateCurrentUser = (updater: (user: UserAccount) => UserAccount) => {
    if (!currentUser) return;
    setAccounts((prev) => prev.map((acc) => (acc.id === currentUser.id ? updater(acc) : acc)));
  };

  // ---------- Auth proxy session + cloud chat sync ----------

  // Register the component's refresh so module-level request helpers can refresh
  // without duplicating proxy logic (and without re-reading a stale PIN).
  useEffect(() => {
    setRefreshAuthSessionHook(refreshAuthSession);
    return () => setRefreshAuthSessionHook(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshAuthSession = async (pin = vaultPinRef.current, timeoutMs?: number): Promise<boolean> => {
    const stored = await readStoredSession(pin);
    if (!stored) return false;
    try {
      const { status, data } = await callAuthProxy<AuthSessionPayload>({
        action: 'refresh',
        refreshToken: stored.refresh_token,
      }, timeoutMs);
      const ready = sessionFromProxy(data);
      if (!ready) {
        // 401 means Supabase rejected the refresh token itself; a network failure keeps it.
        if (status === 401) await writeStoredSession(null, pin);
        return false;
      }
      await writeStoredSession(ready.session, pin);
      // Keep the in-memory token in lockstep with storage, otherwise postJson
      // keeps sending the stale/expired access token after a successful refresh.
      authAccessToken = ready.session.access_token;
      return true;
    } catch {
      return false;
    }
  };

  // Token validity gate for authenticated image calls: reads exp straight from
  // the JWT (no network) and refreshes with a slow-network-friendly budget
  // when the token is missing or about to expire. Returns true only when a
  // usable token is in place; callers must not fire the request on false.
  const ensureValidAccessToken = async (): Promise<boolean> => {
    const expMs = (() => {
      if (!authAccessToken) return null;
      const parts = authAccessToken.split('.');
      if (parts.length !== 3) return null;
      try {
        const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
        return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
      } catch {
        return null;
      }
    })();
    if (authAccessToken && expMs !== null && expMs - Date.now() > 60_000) return true;
    const ok = await refreshAuthSession(vaultPinRef.current, 15_000);
    if (ok) {
      const refreshed = await readStoredSession(vaultPinRef.current);
      if (refreshed) authAccessToken = refreshed.access_token;
    }
    return Boolean(authAccessToken);
  };

  // Session is unrecoverable (refresh token rejected/gone): clear it and land
  // on the login screen with a plain Arabic notice instead of a raw 401 bubble.
  const expireSessionToLogin = async (message = AUTH_REQUIRED_MESSAGE) => {
    authAccessToken = null;
    await writeStoredSession(null, vaultPinRef.current).catch(() => {});
    // Keep the account mounted so the login dialog can offer a quick password /
    // Google re-entry; only the session is dropped, not the local vault contents.
    setAuthError('');
    setAuthPromptNotice(message);
    setAuthOpen(true);
  };

  const loadCloudChats = async (userId: string) => {
    const startEpoch = vaultEpochRef;
    if (cloudLoadedRef.current.has(userId)) return;
    cloudLoadedRef.current.add(userId);
    try {
      const { ok, data } = await callAuthProxy<{ chats?: unknown; error?: string }>({
        action: 'get_chats',
        userId,
        accessToken: authAccessToken,
      });
      if (!ok) {
        console.warn('[auth-proxy] chats fetch failed:', typeof data?.error === 'string' ? data.error : 'unknown');
      } else {
        const cloudSessions = normalizeCloudSessions(data?.chats);
        if (startEpoch !== vaultEpochRef) return;
        if (cloudSessions && cloudSessions.length > 0) {
          setAccounts((prev) =>
            prev.map((account) =>
              account.id === userId
                ? { ...account, sessions: mergeSessions(account.sessions, cloudSessions) }
                : account,
            ),
          );
        }
      }
    } catch (error) {
      console.warn('[auth-proxy] chats fetch failed', error);
    } finally {
      cloudReadyRef.current.add(userId);
      setCloudEpoch((n) => n + 1);
    }
  };

  const pushChatsToCloud = async (user: UserAccount) => {
    const startEpoch = vaultEpochRef;
    if (!authAccessToken) return;
    let sessions = user.sessions;
    let payload = JSON.stringify(sessions);
    if (payload.length > CLOUD_CHAT_ROW_LIMIT) {
      // Big base64 galleries stay in the local cache; the text history still syncs everywhere.
      sessions = sessions.map((session) => ({
        ...session,
        messages: session.messages.map((message) => (message.image ? { ...message, image: undefined } : message)),
      }));
      payload = JSON.stringify(sessions);
    }
    if (payload.length > CLOUD_CHAT_ROW_LIMIT * 4) {
      // Text is still too large even without images: keep the newest sessions
      // instead of silently refusing the whole sync (local vault keeps everything).
      const stripped = sessions.map((session) => ({
        ...session,
        messages: session.messages.map((message) => (message.image ? { ...message, image: undefined } : message)),
      }));
      let trimmed = '';
      const kept: ChatSession[] = [];
      for (const session of stripped) {
        const candidate = [...kept, session];
        const candidateJson = JSON.stringify(candidate);
        if (candidateJson.length > CLOUD_CHAT_ROW_LIMIT * 4) break;
        kept.push(session);
        trimmed = candidateJson;
      }
      if (kept.length > 0) {
        sessions = kept;
        payload = trimmed;
        console.warn('[auth-proxy] chats payload trimmed to newest sessions for cloud sync');
      } else {
        console.warn('[auth-proxy] chats payload too large to sync');
        return;
      }
    }
    const { ok, data } = await callAuthProxy<{ error?: string }>(
      {
        action: 'save_chats',
        userId: user.id,
        accessToken: authAccessToken,
        chats: sessions,
      },
      30_000,
    );
    if (startEpoch !== vaultEpochRef) return;
    if (!ok) console.warn('[auth-proxy] chats save failed:', typeof data?.error === 'string' ? data.error : 'unknown');
  };

  const adoptCloudUser = (user: AuthUserInfo, unlock: boolean) => {
    const meta = user.user_metadata || {};
    const metaName =
      (typeof meta.username === 'string' && meta.username) ||
      (typeof meta.full_name === 'string' && meta.full_name) ||
      (typeof meta.name === 'string' && meta.name) ||
      '';
    const displayName =
      sanitizeText(metaName || (user.email || '').split('@')[0] || 'مستخدم').trim().slice(0, 64) || 'مستخدم';
    // Restore this account's sealed-vault copy synchronously when possible so
    // re-login after sign-out never starts from an empty session list. The
    // vault is AES-GCM sealed, so only a no-PIN payload can be read here
    // without blocking; PIN vaults restore on unlock, and the cloud fetch
    // below merges by session id either way.
    let restored: UserAccount | null = null;
    try {
      const raw = safeStorageGet(STORAGE_KEY);
      if (raw && !isEncrypted(raw)) {
        const parsed = JSON.parse(raw) as UserAccount[];
        restored = Array.isArray(parsed) ? (parsed.find((a) => a.id === user.id) ?? null) : null;
      }
    } catch {}
    if (!restored) {
      void (async () => {
        try {
          const raw = safeStorageGet(STORAGE_KEY);
          if (!raw) return;
          const decoded = await decryptJson<UserAccount[]>(raw, vaultPinRef.current);
          if (!Array.isArray(decoded)) return;
          const found = decoded.find((a) => a.id === user.id);
          if (!found) return;
          setAccounts((prev) =>
            prev.some((account) => account.id === user.id && account.sessions.length > 0)
              ? prev
              : prev.map((account) => (account.id === user.id ? { ...account, settings: { ...DEFAULT_SETTINGS, ...(account.settings || {}) }, sessions: mergeSessions(account.sessions, found.sessions) } : account)),
          );
        } catch {}
      })();
    }
    setAccounts((prev) => {
      if (prev.some((account) => account.id === user.id)) return prev;
      const base: UserAccount = restored ?? { id: user.id, name: displayName, settings: { ...DEFAULT_SETTINGS }, sessions: [] };
      return [...prev, { ...base, name: base.name || displayName, settings: { ...DEFAULT_SETTINGS, ...(base.settings || {}) } }];
    });
    setActiveUserId(user.id);
    // Always land on an empty new chat at startup: loading local/cloud chats must never
    // auto-select a saved session. Manual sidebar selection stays the only way back in.
    setActiveSessionId(null);
    setIsTempChat(false);
    if (unlock) setIsUnlocked(true);
    void loadCloudChats(user.id);
  };

  // Parity with lockVault: bump the epoch so in-flight cloud loads/pushes are dropped,
  // stop every poll/timer, and clear in-memory temp state before signing out.
  const handleSignOut = () => {
    vaultEpochRef++;
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    if (authTimerRef.current !== null) window.clearInterval(authTimerRef.current);
    if (taskPollRef.current !== null) window.clearInterval(taskPollRef.current);
    Object.values(typerRef.current).forEach((timer) => window.clearInterval(timer));
    typerRef.current = {};
    try { dictationRef.current?.stop(); } catch {}
    dictationRef.current = null;
    sendLockRef.current = false;
    enhanceLockRef.current = false;
    // Clear in-memory auth state first, then the persisted session, so no stale token
    // or cache can resurrect the signed-out account on the next read.
    authAccessToken = null;
    sessionCache = null;
    sessionCacheLoaded = false;
    vaultPinRef.current = '';
    void writeStoredSession(null, vaultPinRef.current);
    pendingSessionRef.current = null;
    cloudLoadedRef.current.clear();
    cloudReadyRef.current.clear();
    setAccounts([]);
    setIsUnlocked(false);
    setActiveSessionId(null);
    setIsTempChat(false);
    setTempMessages([]);
    setInput('');
    setAttachment(null);
    setAttachmentBusy(false);
    setSearch('');
    setSaveError('');
    setLiveOpen(false);
    setTasksOpen(false);
    setGalleryOpen(false);
    setSettingsOpen(false);
    setPrivacyOpen(false);
    setReportTarget(null);
    setDeleteAccountOpen(false);
    setPromptLibOpen(false);
    setRevealCounts({});
    setRevealingId(null);
    setSpeakingId(null);
    setCopiedId(null);
    setVaultPin('');
    setPinInput('');
    setPinDraft('');
    setPassInput('');
    setEnhancing(false);
    setDictating(false);
    setTaskAlerts([]);
    setStatusText('');
    setActiveUserId(null);
    setShowLogoutConfirm(false);
    stopSpeaking();
  };

  // Permanent account deletion: server re-checks the password with the verified token,
  // deletes auth.users via service_role (cascades remove chats/tasks/push/reports),
  // then the local encrypted profile is wiped from this device.
  const handleDeleteAccount = async (password: string): Promise<void> => {
    const res = await fetch(apiUrl('/api/delete-account'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authAccessToken ? { Authorization: `Bearer ${authAccessToken}` } : {}),
      },
      body: JSON.stringify({ password, confirm: 'DELETE' }),
    });
    const data = (await res.json().catch(() => null)) as { error?: string; ok?: boolean } | null;
    if (!res.ok) throw new Error(data?.error || friendlyStatusMessage(res.status));

    vaultEpochRef++;
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    if (authTimerRef.current !== null) window.clearInterval(authTimerRef.current);
    if (taskPollRef.current !== null) window.clearInterval(taskPollRef.current);
    void writeStoredSession(null, vaultPinRef.current);
    sessionCache = null;
    sessionCacheLoaded = false;
    authAccessToken = null;
    pendingSessionRef.current = null;
    cloudLoadedRef.current.clear();
    cloudReadyRef.current.clear();
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(TASKS_CACHE_KEY);
      localStorage.removeItem(AUTH_SESSION_KEY);
      localStorage.removeItem(ACTIVE_USER_KEY);
      localStorage.removeItem(VAULT_META_KEY);
      writeVaultMeta({ pinRequired: false });
    } catch {}
    setAccounts([]);
    setActiveUserId(null);
    setIsUnlocked(false);
    setVaultLocked(false);
    setVaultPin('');
    vaultPinRef.current = '';
    setActiveSessionId(null);
    setIsTempChat(false);
    setTempMessages([]);
    setSettingsOpen(false);
    setDeleteAccountOpen(false);
    setReportTarget(null);
    setTaskAlerts([]);
    stopSpeaking();
  };

  const restoreSessionFromStorage = async (pin: string) => {
    const stored = await readStoredSession(pin);
    if (!stored) return;
    authAccessToken = stored.access_token;
    // Open the app instantly from the stored session; refresh runs in the background
    // with a short cap so a slow network can never delay (or block) the first paint.
    adoptCloudUser(stored.user, false);
    if (stored.expires_at - Date.now() / 1000 < 300) {
      void refreshAuthSession(pin, 4_000).then(async (ok) => {
        if (!ok) return;
        const refreshed = await readStoredSession(pin);
        if (refreshed) {
          authAccessToken = refreshed.access_token;
          setCloudEpoch((n) => n + 1);
        }
      });
    }
  };

  // Google OAuth return paths.
  // - Web/desktop: the authorize redirect lands back on this origin (or the velox://
  //   scheme in Electron) carrying ?code=... or #access_token=...; consume it once and
  //   scrub the URL so a refresh or history entry can never replay the proof.
  // - Android: the deep link arrives via CapacitorApp 'appUrlOpen' (cold start relaunches
  //   the activity, warm start delivers the event); close the Custom Tab first.
  useEffect(() => {
    let cancelled = false;
    const consumeUrl = async (rawUrl: string) => {
      if (!rawUrl || cancelled || googleInFlightRef.current) return;
      if (!isGoogleCallbackUrl(rawUrl)) return;
      const proof = parseGoogleCallback(rawUrl);
      if (!proof) return;
      try {
        window.history.replaceState({}, document.title, window.location.pathname + window.location.search);
      } catch {}
      const ok = await finishGoogleSignIn(proof);
      if (!ok) setGoogleDiagnostic({ stage: 'deep_link_return', code: 'finish_failed' });
      if (ok && rawUrl.startsWith('com.veloxai.app://')) {
        try {
          await Browser.close().catch(() => {});
        } catch {}
      }
    };
    void consumeUrl(window.location.href);

    let appListener: { remove: () => Promise<void> } | null = null;
    let desktopUnsubscribe: (() => void) | null = null;
    try {
      if (Capacitor.isNativePlatform()) {
        CapacitorApp.getLaunchUrl()
          .then((launch) => {
            if (launch?.url) void consumeUrl(launch.url);
          })
          .catch(() => {});
        CapacitorApp.addListener('appUrlOpen', (event) => {
          void consumeUrl(event.url);
        }).then((handle) => {
          appListener = handle;
        });
      }
    } catch {}
    try {
      const bridge = (window as unknown as { veloxDesktop?: { onAuthCallback?: (cb: (url: string) => void) => (() => void) } }).veloxDesktop;
      if (bridge && typeof bridge.onAuthCallback === 'function') {
        desktopUnsubscribe = bridge.onAuthCallback((url) => void consumeUrl(url));
      }
    } catch {}
    return () => {
      cancelled = true;
      if (appListener) void appListener.remove().catch(() => {});
      if (desktopUnsubscribe) {
        try {
          desktopUnsubscribe();
        } catch {}
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Boot: decrypt the local vault. Without a PIN the key is derivable immediately; with a
  // PIN the profile stays sealed until the user locks the session manually from settings.
  // The app always opens straight to the main UI on cold start: the local lock screen is
  // only ever shown after a manual lockVault(), never automatically at launch.
  // Hard 1s cap: the UI always paints within STARTUP_GRACE_MS. If decryption does not
  // finish within the cap we open the main UI anyway (vaultLocked stays false) and retry
  // decryption on demand, so a slow disk/Keystore can never force the lock screen.
  useEffect(() => {
    void (async () => {
      const bootStarted = Date.now();
      const remaining = () => Math.max(0, STARTUP_GRACE_MS - (Date.now() - bootStarted));
      const meta = readVaultMeta();
      const raw = safeStorageGet(STORAGE_KEY);
      // A stale pinRequired flag must never trap the user behind a PIN on cold start.
      if (meta.pinRequired) writeVaultMeta({ pinRequired: false });
      if (raw && remaining() > 0) {
        let timedOut = false;
        const decoded = await Promise.race([
          decryptJson<UserAccount[]>(raw, ''),
          new Promise<null>((resolve) => window.setTimeout(() => { timedOut = true; resolve(null); }, remaining())),
        ]);
        if (Array.isArray(decoded)) {
          setAccounts(decoded);
        } else if (timedOut) {
          // Vault sealed at startup: open main UI immediately, decrypt on demand. Do not
          // force vaultLocked — the lock screen is manual-only from here on.
          console.warn('[storage] local profile could not be decrypted within startup grace period');
        } else {
          console.warn('[storage] local profile could not be decrypted on this device');
        }
        // Android: move old WebCrypto envelopes into AndroidKeyStore after verified re-encryption.
        // Fire-and-forget background migration: it must never block the first paint.
        void migrateStoredEnvelope(STORAGE_KEY, '').catch(() => {});
        void migrateStoredEnvelope(AUTH_SESSION_KEY, '').catch(() => {});
      }
      setVaultReady(true);
      void restoreSessionFromStorage('');
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleVaultUnlock = async () => {
    if (vaultBusy || pinLockRemaining > 0) return;
    const pin = pinInput.trim();
    if (!/^\d{4,6}$/.test(pin)) {
      setVaultError('رمز PIN يجب أن يتكوّن من 4 إلى 6 أرقام.');
      return;
    }
    setVaultBusy(true);
    setVaultError('');
    try {
      const raw = safeStorageGet(STORAGE_KEY);
      const decoded = raw ? await decryptJson<UserAccount[]>(raw, pin) : null;
      if (!Array.isArray(decoded)) {
        const guard = await readPinGuard();
        const currentCount = guard?.count ?? 0;
        const totalLocks = guard?.totalLocks ?? 0;
        const next = currentCount + 1;
        if (next >= MAX_LOGIN_ATTEMPTS) {
          const newTotal = totalLocks + 1;
          const lockMs = escalatingLockMs(newTotal);
          await writePinGuard(0, Date.now() + lockMs, newTotal);
          markPinLockSession();
          setPinFails(0);
          setPinLockUntil(Date.now() + lockMs);
          setVaultError(`تم قفل الإدخال مؤقتاً — انتظر ${Math.ceil(lockMs / 1000)} ثانية.`);
        } else {
          await writePinGuard(next, 0, totalLocks);
          setPinFails(next);
          setVaultError(`رمز خاطئ. المحاولات المتبقية: ${MAX_LOGIN_ATTEMPTS - next}`);
        }
        setPinInput('');
        setTick(Date.now());
        return;
      }
      await migrateStoredEnvelope(STORAGE_KEY, pin);
      await migrateStoredEnvelope(AUTH_SESSION_KEY, pin);
      await clearPinGuard();
      setAccounts(decoded);
      setVaultPin(pin);
      vaultPinRef.current = pin;
      setIsUnlocked(true);
      // Vault unlock must not restore the last viewed chat: stay on an empty new chat.
      setActiveSessionId(null);
      vaultEpochRef++;
      startAuthTimer();
      startTaskPollTimer.current?.();
      setVaultLocked(false);
      setPinFails(0);
      setPinLockUntil(0);
      setPinInput('');
      await restoreSessionFromStorage(pin);
    } finally {
      setVaultBusy(false);
    }
  };

  const startAuthTimer = () => {
    if (authTimerRef.current !== null) window.clearInterval(authTimerRef.current);
    authTimerRef.current = window.setInterval(() => {
      void (async () => {
        const pin = vaultPinRef.current;
        const stored = await readStoredSession(pin);
        if (!stored) return;
        if (stored.expires_at - Date.now() / 1000 >= 300) return;
        const ok = await refreshAuthSession(pin);
        if (ok) setCloudEpoch((n) => n + 1);
        else if (!(await readStoredSession(pin))) {
          setActiveUserId(null);
          setIsUnlocked(false);
        }
      })();
    }, 60_000);
  };

  // Access tokens last about an hour; refresh early so API calls never hit a 401.
  useEffect(() => {
    startAuthTimer();
    const timer = authTimerRef.current;
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounced upsert on every add/edit. It waits for the initial fetch so a fresh device
  // can never overwrite the server row with an empty session list.
  useEffect(() => {
    if (!currentUser) return;
    if (!cloudReadyRef.current.has(currentUser.id)) return;
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    const snapshot = currentUser;
    syncTimerRef.current = window.setTimeout(() => {
      void pushChatsToCloud(snapshot);
    }, 1200);
    return () => {
      if (syncTimerRef.current) {
        window.clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, activeUserId, cloudEpoch]);

  useEffect(() => {
    const onOnline = () => {
      void (async () => {
        const pin = vaultPinRef.current;
        const stored = await readStoredSession(pin);
        if (!stored) return;
        if (stored.expires_at - Date.now() / 1000 < 300) {
          const ok = await refreshAuthSession(pin);
          if (ok) setCloudEpoch((n) => n + 1);
        } else {
          setCloudEpoch((n) => n + 1);
        }
      })();
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A locally PIN-protected account keeps its Supabase tokens sealed until the PIN is
  // entered; accounts without a PIN get their session stored right away with the vault key.
  useEffect(() => {
    if (!settingsOpen || !authAccessToken) return;
    let cancelled = false;
    fetch(apiUrl('/api/profile'), {
      headers: { Authorization: `Bearer ${authAccessToken}`, Accept: 'application/json' },
    })
      .then((r) => r.json().catch(() => ({})))
      .then((data) => {
        if (cancelled) return;
        setExternalEmail(typeof data.external_email === 'string' ? data.external_email : null);
        setEmailVerifiedAt(typeof data.email_verified_at === 'string' ? data.email_verified_at : null);
        setPendingEmail(typeof data.pending_email === 'string' ? data.pending_email : null);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [settingsOpen]);

  const completeAuthentication = async (user: AuthUserInfo, session: StoredSession) => {
    const localAccount = accounts.find((account) => account.id === user.id);
    const needsPin = Boolean(localAccount?.settings.pinCode);
    // A locked vault (PIN required, not yet unlocked) also defers sealing: the tokens
    // wait in memory until handleVaultUnlock re-seals them with the entered PIN.
    if ((needsPin && !isUnlocked) || vaultLocked) {
      pendingSessionRef.current = session;
      authAccessToken = session.access_token;
      adoptCloudUser(user, false);
      setAuthOpen(false);
      return;
    }
    await writeStoredSession(session, vaultPinRef.current);
    adoptCloudUser(user, true);
    setAuthOpen(false);
    setAuthPromptNotice('');
  };

  // ---------- Google sign-in ----------
  // Exchanges whichever proof arrived (native idToken, PKCE code, or implicit tokens)
  // through the server, then adopts the returned Supabase user exactly like password
  // sign-in: same user_chats sync (get_chats/save_chats keyed by user.id), same sealed
  // session store. The native Android idToken is verified server-side by Supabase.
  const finishGoogleSignIn = async (proof: GoogleCallbackProof): Promise<boolean> => {
    if (googleInFlightRef.current) return false;
    if (proof.type === 'error') {
      setAuthError('تعذّر إكمال الدخول عبر Google. أعد المحاولة.');
      return false;
    }
    googleInFlightRef.current = true;
    setGoogleBusy(true);
    setAuthError('');
    try {
      const body: Record<string, unknown> = { action: 'google_exchange' };
      if (proof.type === 'idToken') {
        body.idToken = proof.idToken;
        clearGoogleVerifier();
      } else if (proof.type === 'code') {
        body.code = proof.code;
        const verifier = takeGoogleVerifier();
        if (verifier) body.codeVerifier = verifier;
      } else {
        body.accessToken = proof.accessToken;
        if (proof.refreshToken) body.refreshToken = proof.refreshToken;
        clearGoogleVerifier();
      }
      const { data } = await callAuthProxy<AuthSessionPayload>(body, 30_000);
      const ready = sessionFromProxy(data);
      if (!ready) {
        setAuthError(
          data && typeof data.error === 'string' && data.error
            ? data.error
            : 'تعذّر إكمال الدخول عبر Google. أعد المحاولة.',
        );
        return false;
      }
      await completeAuthentication(ready.user, ready.session);
      setNameInput('');
      setPassInput('');
      return true;
    } catch (error) {
      setAuthError(
        navigator.onLine
          ? `فشل الاتصال بالخادم: ${error instanceof Error ? error.message : String(error)}`
          : 'تعذّر الاتصال بالخادم. تحقق من الإنترنت ثم أعد المحاولة.',
      );
      return false;
    } finally {
      googleInFlightRef.current = false;
      setGoogleBusy(false);
    }
  };

  // Native Android Google sign-in (Credential Manager sheet inside the app, branded
  // "Velox AI"): initialize once with the public Web client ID from public_config,
  // then login() returns an idToken that the server exchanges via grant_type=id_token.
  // Any native failure (missing client ID, cancelled sheet) falls back to the browser.
  const handleNativeGoogleSignIn = async (): Promise<boolean> => {
    try {
      const { data } = await callAuthProxy<{ googleWebClientId?: string | null; googleConfigured?: boolean; error?: string }>(
        { action: 'public_config' },
        25_000,
      );
      const webClientId = typeof data?.googleWebClientId === 'string' ? data.googleWebClientId : '';
      if (!webClientId) return false;
      await SocialLogin.initialize({ google: { webClientId } });
      const res = await SocialLogin.login({ provider: 'google', options: {} });
      const result = (res as { result?: { idToken?: string | null } }).result;
      const idToken = typeof result?.idToken === 'string' ? result.idToken : '';
      if (!idToken) return false;
      return await finishGoogleSignIn({ type: 'idToken', idToken });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === 'USER_CANCELLED') {
        setAuthError('تم إلغاء الدخول عبر Google.');
        return true; // handled: user intent, no browser fallback needed
      }
      return false;
    }
  };

  const handleGoogleSignIn = async () => {
    if (googleBusy || authBusy || googleInFlightRef.current) return;
    setAuthError('');
    setGoogleBusy(true);
    try {
      const platform = googlePlatformName();
      if (platform === 'android' && (await handleNativeGoogleSignIn())) {
        return;
      }
      let authorizeUrl = '';
      let proxyData: { url?: string; redirectTo?: string; error?: string } | null = null;
      try {
        const res = await callAuthProxy<{ url?: string; redirectTo?: string; error?: string }>(
          { action: 'google_oauth_url', platform },
          25_000,
        );
        proxyData = res.data;
        authorizeUrl = typeof proxyData?.url === 'string' ? proxyData.url : '';
      } catch (error) {
        setGoogleDiagnostic({ stage: 'google_oauth_url', code: (error as { code?: string })?.code ?? 'proxy_failed' });
        return;
      }
      if (!authorizeUrl) {
        setAuthError(
          proxyData && typeof proxyData.error === 'string' && proxyData.error
            ? proxyData.error
            : 'تعذّر بدء الدخول عبر Google الآن. أعد المحاولة.',
        );
        return;
      }
      const pkce = await createGooglePkcePair();
      if (pkce) storeGoogleVerifier(pkce.verifier);
      const finalUrl = withGoogleParams(authorizeUrl, pkce?.verifier ?? null, pkce?.challenge ?? null);

      if (platform === 'android') {
        // Chrome Custom Tab (never the WebView, which Google rejects with
        // disallowed_useragent). The deep link returns via appUrlOpen below.
        try {
          await Browser.open({ url: finalUrl });
        } catch {
          setGoogleDiagnostic({ stage: 'Browser.open', code: 'open_failed' });
          setAuthError('تعذّر فتح نافذة Google. أعد المحاولة.');
        }
        return;
      }
      if (platform === 'windows') {
        const bridge = (window as unknown as { veloxDesktop?: { openExternal?: (url: string) => boolean } }).veloxDesktop;
        if (bridge && typeof bridge.openExternal === 'function') {
          if (!bridge.openExternal(finalUrl)) setAuthError('تعذّر فتح نافذة Google. أعد المحاولة.');
          return;
        }
        window.open(finalUrl, '_blank', 'noopener,noreferrer');
        return;
      }
      window.location.assign(finalUrl);
    } catch (error) {
      setAuthError(
        navigator.onLine
          ? `فشل الاتصال بالخادم: ${error instanceof Error ? error.message : String(error)}`
          : 'تعذّر الاتصال بالخادم. تحقق من الإنترنت ثم أعد المحاولة.',
      );
    } finally {
      setGoogleBusy(false);
    }
  };

  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    if (authBusy) return;
    // Trim + lowercase before normalizeAuthEmail appends @veloxai.app, so signup and login
    // always resolve to the same identity regardless of keyboard case/trailing spaces.
    const cleanName = sanitizeText(nameInput).trim().toLowerCase();
    const password = passInput;
    if (!cleanName || !password) return setAuthError('يرجى إدخال البريد الإلكتروني وكلمة المرور');
    if (password.length < 6) return setAuthError('كلمة المرور يجب أن تكون 6 أحرف على الأقل.');

    // usernames without "@" are mapped to the internal domain so Supabase sees a real email.
    const email = normalizeAuthEmail(cleanName);
    const displayName = displayNameFromInput(cleanName);
    const key = email;

    const currentGuard = readLoginGuard();
    const entry = currentGuard[key];
    const now = Date.now();
    if (entry && entry.lockUntil > now) {
      return setAuthError(`تم قفل الدخول مؤقتاً. أعد المحاولة بعد ${Math.ceil((entry.lockUntil - now) / 1000)} ثانية.`);
    }

    setAuthBusy(true);
    try {
      if (authMode === 'register') {
        const { status, data } = await callAuthProxy<AuthSessionPayload>({
          action: 'signup',
          email,
          password,
          username: displayName,
        });
        const ready = sessionFromProxy(data);
        if (!ready) {
          setAuthError(proxyErrorMessage(data, status));
          return;
        }
        delete currentGuard[key];
        writeLoginGuard(currentGuard);
        await completeAuthentication(ready.user, ready.session);
      } else {
        const { status, data } = await callAuthProxy<AuthSessionPayload>({
          action: 'login',
          email,
          password,
        });
        const ready = sessionFromProxy(data);
        if (!ready) {
          const message = proxyErrorMessage(data, status);
          // Supabase rejects bad credentials with 400 (invalid_credentials) or 401.
          if (status === 400 || status === 401) {
            const count = entry && entry.lockUntil && entry.lockUntil <= now ? 0 : entry?.count || 0;
            const next = count + 1;
            if (next >= MAX_LOGIN_ATTEMPTS) {
              currentGuard[key] = { count: 0, lockUntil: now + LOCK_MS };
              setAuthError('تم قفل الدخول لمدة 60 ثانية بعد 5 محاولات خاطئة.');
            } else {
              currentGuard[key] = { count: next, lockUntil: 0 };
              setAuthError(`${message} المحاولات المتبقية: ${MAX_LOGIN_ATTEMPTS - next}`);
            }
            writeLoginGuard(currentGuard);
            setTick(now);
          } else {
            setAuthError(message);
          }
          return;
        }
        delete currentGuard[key];
        writeLoginGuard(currentGuard);
        await completeAuthentication(ready.user, ready.session);
      }
      setNameInput('');
      setPassInput('');
    } catch (error) {
      setAuthError(
        navigator.onLine
          ? `فشل الاتصال بالخادم: ${error instanceof Error ? error.message : String(error)}`
          : 'تعذّر الاتصال بالخادم. تحقق من الإنترنت ثم أعد المحاولة.',
      );
    } finally {
      setAuthBusy(false);
    }
  };

  const lockVault = () => {
    vaultEpochRef++;
    if (syncTimerRef.current) window.clearTimeout(syncTimerRef.current);
    if (authTimerRef.current !== null) window.clearInterval(authTimerRef.current);
    if (taskPollRef.current !== null) window.clearInterval(taskPollRef.current);
    Object.values(typerRef.current).forEach((timer) => window.clearInterval(timer));
    typerRef.current = {};
    try { dictationRef.current?.stop(); } catch {}
    dictationRef.current = null;
    sendLockRef.current = false;
    enhanceLockRef.current = false;
    authAccessToken = null;
    clearCachedTasks();
    vaultPinRef.current = '';
    sessionCache = null;
    sessionCacheLoaded = false;
    pendingSessionRef.current = null;
    cloudLoadedRef.current.clear();
    cloudReadyRef.current.clear();
    setAccounts([]);
    setVaultPin('');
    setIsUnlocked(false);
    setVaultLocked(true);
    setActiveSessionId(null);
    setIsTempChat(false);
    setTempMessages([]);
    setInput('');
    setAttachment(null);
    setAttachmentBusy(false);
    setSearch('');
    setSaveError('');
    setLiveOpen(false);
    setTasksOpen(false);
    setGalleryOpen(false);
    setSettingsOpen(false);
    setPrivacyOpen(false);
    setReportTarget(null);
    setDeleteAccountOpen(false);
    setPromptLibOpen(false);
    setRevealCounts({});
    setRevealingId(null);
    setSpeakingId(null);
    setCopiedId(null);
    setPinInput('');
    setPinDraft('');
    setPassInput('');
    setEnhancing(false);
    setDictating(false);
    setTaskAlerts([]);
    setStatusText('');
    try { localStorage.setItem(PIN_LOCK_SEEN_KEY, '1'); } catch {}
    markPinLockSession();
    try { const g = { count: 0, lockUntil: 0, totalLocks: 0, sig: '' }; void writePinGuard(g.count, g.lockUntil, g.totalLocks); } catch {}
    stopSpeaking();
  };

  const handlePinSubmit = async () => {
    if (!currentUser || pinLockRemaining > 0) return;
    const entered = pinInput.trim();
    const ok = await verifySecret(entered, currentUser.settings.pinCode);
    if (!ok) {
      const guard = await readPinGuard();
      const currentCount = guard?.count ?? 0;
      const totalLocks = guard?.totalLocks ?? 0;
      const next = currentCount + 1;
      if (next >= MAX_LOGIN_ATTEMPTS) {
        const newTotal = totalLocks + 1;
        const lockMs = escalatingLockMs(newTotal);
        await writePinGuard(0, Date.now() + lockMs, newTotal);
        markPinLockSession();
        setPinFails(0);
        setPinLockUntil(Date.now() + lockMs);
        alert(`تم قفل الإدخال مؤقتاً — انتظر ${Math.ceil(lockMs / 1000)} ثانية.`);
      } else {
        await writePinGuard(next, 0, totalLocks);
        setPinFails(next);
        alert(`رمز خاطئ. المحاولات المتبقية: ${MAX_LOGIN_ATTEMPTS - next}`);
      }
      setPinInput('');
      setTick(Date.now());
      return;
    }
    if (!isModernHash(currentUser.settings.pinCode)) {
      const hashed = await hashSecret(entered);
      updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, pinCode: hashed } }));
    }
    setVaultPin(entered);
    vaultPinRef.current = entered;
    writeVaultMeta({ pinRequired: true });
    await clearPinGuard();
    setPinFails(0);
    setPinLockUntil(0);
    setPinInput('');
    setIsUnlocked(true);
    startAuthTimer();
    startTaskPollTimer.current?.();
    const pending = pendingSessionRef.current;
    pendingSessionRef.current = null;
    if (pending) await writeStoredSession(pending, entered);
    else if (sessionCache) await writeStoredSession(sessionCache, entered);
    else await restoreSessionFromStorage(entered);
  };

  const readFileAsDataUrl = (file: File) =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error ?? new Error('تعذّر قراءة الملف.'));
      reader.readAsDataURL(file);
    });

  const compressImageFile = async (file: File) => {
    const source = await readFileAsDataUrl(file);
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('تعذّر قراءة الصورة.'));
      el.src = source;
    });
    const scale = Math.min(1, 800 / image.naturalWidth);
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('تعذّر تجهيز الصورة.');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(image, 0, 0, width, height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.7);
    const base64 = dataUrl.split(',')[1] || '';
    if (!base64) throw new Error('تعذّر ضغط الصورة.');
    const baseName = (file.name || 'image').replace(/\.[^.]+$/, '') || 'image';
    return { dataUrl, base64, mimeType: 'image/jpeg', name: `${baseName}.jpg` };
  };

  const applyAttachmentFromFile = async (file: File) => {
    // SVG is excluded on purpose: raster-only previews guarantee the canvas re-encode below
    // is the single sanitisation point for every attached image.
    const isImage = file.type.startsWith('image/') && !/svg/i.test(file.type);
    const isDocument = !isImage && isDocumentFile(file);
    if (!isImage && !isDocument) {
      alert('يمكنك إرفاق صورة (PNG، JPEG، WebP، GIF) أو مستند (PDF, DOCX, TXT, CSV, MD, JSON أو ملفات الكود).');
      return;
    }
    if (isImage) {
      if (file.size > 15 * 1024 * 1024) {
        alert('حجم الصورة كبير. الحد الأقصى 15 ميجابايت.');
        return;
      }
      try {
        const compressed = await compressImageFile(file);
        setAttachment({ ...compressed, isPdf: false });
      } catch {
        // A corrupt or unsupported image must never be attached as raw bytes.
        alert('تعذّر قراءة الصورة. تأكد أنها غير تالفة وبصيغة مدعومة ثم أعد المحاولة.');
      }
      return;
    }
    if (file.size > MAX_DOC_BYTES) {
      alert('حجم المستند كبير. الحد الأقصى 20 ميجابايت.');
      return;
    }
    setAttachmentBusy(true);
    try {
      const text = await extractDocumentText(file);
      if (!text) {
        alert('لم أجد نصاً قابلاً للقراءة في هذا الملف. إن كان PDF ممسوحاً ضوئياً فجرّب نسخة نصية أو صورة منه.');
        return;
      }
      setAttachment({
        dataUrl: '',
        base64: '',
        mimeType: file.type || 'application/octet-stream',
        name: file.name,
        isPdf: false,
        docText: text,
        docChars: text.length,
      });
    } catch {
      alert('تعذّر قراءة المستند. تأكد أن الملف غير تالف وبصيغة مدعومة ثم أعد المحاولة.');
    } finally {
      setAttachmentBusy(false);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    void applyAttachmentFromFile(file);
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const item = Array.from(e.clipboardData.items).find(
      (it) => it.kind === 'file' && it.type.startsWith('image/') && !/svg/i.test(it.type),
    );
    const pasted = item?.getAsFile();
    if (!pasted) return;
    e.preventDefault();
    const ext = (pasted.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const named = pasted.name ? pasted : new File([pasted], `screenshot-${Date.now()}.${ext}`, { type: pasted.type });
    void applyAttachmentFromFile(named);
  };

  // ---------- Typewriter ----------
  const stopTyper = (id: string) => {
    const timer = typerRef.current[id];
    if (timer) {
      window.clearInterval(timer);
      delete typerRef.current[id];
    }
  };

  const setRevealing = (id: string | null) => {
    revealingIdRef.current = id;
    setRevealingId(id);
  };

  // Stops the animated reveal but keeps everything shown so far (no snap to full text).
  const stopReveal = () => {
    const id = revealingIdRef.current;
    if (!id) return;
    stopTyper(id);
    setRevealing(null);
  };

  const startTypewriter = (id: string, text: string) => {
    const previous = revealingIdRef.current;
    if (previous) stopTyper(previous);
    stopTyper(id);
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length === 0) return;
    let shown = 0;
    setRevealCounts((p) => ({ ...p, [id]: 0 }));
    setRevealing(id);
    const timer = window.setInterval(() => {
      shown = Math.min(words.length, shown + 1);
      if (shown >= words.length) {
        stopTyper(id);
        setRevealCounts((p) => {
          const next = { ...p };
          delete next[id];
          return next;
        });
        if (revealingIdRef.current === id) setRevealing(null);
      } else {
        setRevealCounts((p) => ({ ...p, [id]: shown }));
      }
    }, 30);
    typerRef.current[id] = timer;
  };

  const displayedContent = (m: Message): string => {
    const count = revealCounts[m.id];
    if (m.role !== 'assistant' || typeof count !== 'number') return m.content;
    const words = m.content.split(/\s+/).filter(Boolean);
    return words.slice(0, Math.max(1, count)).join(' ');
  };

  // ---------- Chat + image pipeline ----------
  // Every /api/chat, /api/image and /api/guardian call goes through here: the token is
  // resolved (and refreshed in the background when near expiry) immediately before the
  // request, and a 401 triggers one refresh-and-resend. A session-less or rejected
  // request surfaces the friendly Arabic notice instead of the server's raw 401.
  const postChat = async (
    body: unknown,
    opts?: { timeoutMs?: number; retries?: number; retryDelayMs?: number; signal?: AbortSignal },
  ): Promise<{ text?: string; intent?: string; error?: string; agentTeamSections?: AgentTeamSection[]; tutorFlashcards?: { q: string; a: string }[]; tutorQuiz?: { q: string; options: string[]; answerIndex: number }[] }> => {
    const result = await postJson<{
      text?: string;
      intent?: string;
      error?: string;
      agentTeamSections?: AgentTeamSection[];
    }>(apiUrl('/api/chat'), body, {
      ...opts,
      getToken: getRequestToken,
    });
    if (!result.ok) {
      if (isAuthRequired(result.status, result.data)) {
        await expireSessionToLogin();
        throw authRequiredError();
      }
      throw new Error(
        (result.data && typeof result.data.error === 'string' && result.data.error
          ? result.data.error
          : friendlyStatusMessage(result.status)),
      );
    }
    return result.data;
  };

  // Explicit generation gate: auto-image (imageMode off) only fires on a clear
  // picture request ("صمم صورة", "ارسم لي", "generate a sunset picture"…) or an
  // explicit regeneration. Weak everyday verbs (حول/اعمل/سوي/انشي…, make/create)
  // and bare visual-scene nouns alone no longer hijack ordinary chat like
  // "حول الموضوع إلى نقاط" or "اعمل جدول مهام" into the image path.
  const hasExplicitImageRequest = (text: string): boolean => {
    const normalized = normalizeArabic(text);
    const explicitAr = /(صمم|ارسم|انشي|ولد|اصنع|اعمل|سو|سوي|خلي|ختلق|تخيل|رسم|صورة|صوره|لوحة|لوحه|شعار|بوستر|رسمه|خلفية|خلفيه|رسمة|دزاين|تصميم).{0,40}(صورة|صوره|رسم|رسمه|لوحة|لوحه|شعار|بوستر|خلفية|خلفيه|رسمة|صورة|صور|تصميم)/;
    const explicitEn = /\b(generate|create|design|draw|make|render|illustrate)\b.{0,60}\b(image|picture|photo|illustration|poster|wallpaper|logo|drawing|artwork)\b/i;
    return explicitAr.test(normalized) || explicitEn.test(text);
  };

  const detectIntent = (text: string, forceImage = false): 'IMAGE' | 'CHAT' => {
    // imageMode is a manual UI toggle only — it never forces an ordinary chat
    // message into the image path. A message reaches IMAGE only via an explicit
    // generation/edit request (forceImage) or a clear picture keyword.
    if (forceImage) return 'IMAGE';
    if (hasStrongImageKeyword(text)) return 'IMAGE';
    // Bare scene nouns without a create verb stay chat ("ما هو منظر الغروب؟"
    // was already guarded; "غروب الشمس جميل" is conversation, not a request).
    if ((AR_VISUAL_SCENE.test(text) || EN_VISUAL_SCENE.test(text)) && hasExplicitImageRequest(text)) {
      return 'IMAGE';
    }
    // Weak verbs only count when paired with an explicit picture noun/verb.
    return hasWeakImageKeyword(text) && hasExplicitImageRequest(text) ? 'IMAGE' : 'CHAT';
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
    if (!text || enhancing || enhanceLockRef.current) return;
    enhanceLockRef.current = true;
    setEnhancing(true);
    // Silent fallback: if the enhance request is slow or fails, append the selected style
    // plus quality tags locally so the user can send the prompt right away.
    const style = IMAGE_STYLES.find((s) => s.id === imageStyle);
    const qualityTags = ['8k resolution', 'cinematic lighting', 'ultra detailed', 'masterpiece'];
    const styleParts = (style?.prompt ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    const tags = Array.from(new Set([...styleParts, ...qualityTags])).join(', ');
    const fallback = `${text.replace(/[,\s]+$/, '')}, ${tags}`;
    try {
      const data = await postChat({ mode: 'enhance', text }, { timeoutMs: 15_000, retries: 0 });
      const enhanced = typeof data?.text === 'string' ? data.text.trim() : '';
      setInput(enhanced || fallback);
    } catch {
      setInput(fallback);
    } finally {
      requestAnimationFrame(() => textareaRef.current?.focus());
      enhanceLockRef.current = false;
      setEnhancing(false);
    }
  };

  // Cloudflare flux-2-klein-4b requires input images strictly below 512x512
  // ("All input images must be smaller than 512x512 pixels"). Downscale the
  // largest side to 512 so the request is never rejected on dimensions.
  const resizeForEdit = async (base64: string): Promise<string> => {
    try {
      const source = base64.startsWith('data:') ? base64 : `data:image/jpeg;base64,${base64}`;
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('تعذّر قراءة الصورة.'));
        el.src = source;
      });
      const scale = Math.min(1, 512 / Math.max(image.naturalWidth, image.naturalHeight));
      const width = Math.max(1, Math.round(image.naturalWidth * scale));
      const height = Math.max(1, Math.round(image.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return base64;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(image, 0, 0, width, height);
      // Bounded JPEG ladder: a 512px frame at 0.92 is already tiny, but photo
      // noise can still push past Vercel's 4.5MB body cap on pathological
      // inputs — step quality down until the payload fits with margin.
      const MAX_EDIT_B64 = 3_000_000;
      let out = canvas.toDataURL('image/jpeg', 0.92).split(',')[1] || base64;
      if (out.length > MAX_EDIT_B64) out = canvas.toDataURL('image/jpeg', 0.75).split(',')[1] || out;
      if (out.length > MAX_EDIT_B64) out = canvas.toDataURL('image/jpeg', 0.6).split(',')[1] || out;
      return out;
    } catch {
      return base64;
    }
  };

  const generateImageMessage = async (userText: string, editImage?: string): Promise<Message> => {
    const size = IMAGE_SIZES.find((s) => s.id === imageSize) ?? IMAGE_SIZES[0];
    const style = !editImage && imageMode ? IMAGE_STYLES.find((s) => s.id === imageStyle) : undefined;
    let base = userText;
    if (style) {
      // Append only style parts the prompt doesn't already contain, so an enhanced prompt
      // (which already carries quality tags) never repeats the same style twice.
      const lower = base.toLowerCase();
      const missing = style.prompt
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .filter((part) => !lower.includes(part.toLowerCase()));
      if (missing.length > 0) base = `${base}, ${missing.join(', ')}`;
    }
    let prompt = base;
    if (hasArabic(base)) prompt = await translatePrompt(base);

    setStatusText(editImage ? 'جارٍ تعديل الصورة...' : 'جارٍ توليد الصورة...');
    const editSource = editImage ? await resizeForEdit(editImage) : '';
    // The image engine lives behind /api/image. With a clean base64 image
    // (<=512px side, size-capped below) the server switches to image-to-image
    // editing on the engine chosen in the model picker.
    const payload = editSource
      ? { prompt, image: editSource, width: size.width, height: size.height, model: imageModel }
      : { prompt, width: size.width, height: size.height, model: imageModel };
    type ImageResult = {
      image?: unknown;
      imageUrl?: unknown;
      url?: unknown;
      result?: { image?: unknown };
      data?: { image?: unknown; imageUrl?: unknown };
      error?: unknown;
    };
    // Never fire /api/image without a live token: refresh first (15s budget for
    // slow links). If the refresh token itself is dead, drop to the login
    // screen with a clear notice instead of surfacing the server's raw 401.
    if (!(await ensureValidAccessToken())) {
      await expireSessionToLogin();
      return {
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'assistant',
        content: 'انتهت صلاحية الجلسة، يرجى تسجيل الدخول مجدداً ثم أعد المحاولة.',
        timestamp: Date.now(),
      };
    }
    let result = await postJson<ImageResult>('/api/image', payload, {
      timeoutMs: 300_000,
      retries: 0,
      getToken: getRequestToken,
    });
    // 401 despite the gate (token revoked server-side / clock skew): refresh
    // once and resend with the fresh token; a second 401 means the session is
    // unrecoverable — clear it and show the login screen.
    if (!result.ok && result.status === 401) {
      const refreshed = await refreshAuthSession(vaultPinRef.current, 15_000);
      if (refreshed) {
        const fresh = await readStoredSession(vaultPinRef.current);
        if (fresh) authAccessToken = fresh.access_token;
        result = await postJson<ImageResult>('/api/image', payload, {
          timeoutMs: 300_000,
          retries: 0,
          getToken: getRequestToken,
        });
      }
      if (!result.ok && result.status === 401) {
        await expireSessionToLogin();
        return {
          id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          role: 'assistant',
          content: 'انتهت صلاحية الجلسة، يرجى تسجيل الدخول مجدداً ثم أعد المحاولة.',
          timestamp: Date.now(),
        };
      }
    }
    const { ok, status, data } = result;
    if (!ok) {
      const notice =
        data && typeof data.error === 'string' && data.error
          ? data.error
          : (editImage
            ? `تعذّر تعديل الصورة (HTTP ${status}). جرّب وصفاً أقصر أو صورة أصغر ثم أعد المحاولة.`
            : `تعذّر إنشاء الصورة (HTTP ${status}). تحقق من اتصالك وأعد المحاولة.`);
      return {
        id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'assistant',
        content: notice,
        timestamp: Date.now(),
      };
    }
    const pick = (value: unknown): string => (typeof value === 'string' ? value : '');
    const imgSrc =
      pick(data?.imageUrl) ||
      pick(data?.image) ||
      pick(data?.url) ||
      pick(data?.result?.image) ||
      pick(data?.data?.imageUrl) ||
      pick(data?.data?.image);
    if (!imgSrc) {
      const notice =
        typeof data?.error === 'string' && data.error
          ? data.error
          : 'لم يصل رابط صورة من الخادم. أعد المحاولة.';
      throw new Error(notice);
    }

    // Show the image immediately: small data URLs are stored as-is, only remote URLs and
    // oversized payloads go through the canvas re-encode before being kept.
    const needsRecompress = /^https?:/i.test(imgSrc) || imgSrc.length > 900_000;
    if (needsRecompress) setStatusText('جارٍ ضغط الصورة وحفظها...');
    const stored = needsRecompress ? await compressImage(imgSrc, 0.85) : imgSrc;

    return {
      id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role: 'assistant',
      content: editImage ? 'تم تعديل الصورة بناءً على طلبك' : 'تم إنشاء الصورة بناءً على وصفك',
      image: stored,
      imagePrompt: prompt,
      timestamp: Date.now(),
    };
  };

  const requestChat = async (
    history: Message[],
    att: Attachment | null,
    signal?: AbortSignal,
  ): Promise<{ text: string; agentTeamSections: AgentTeamSection[]; tutorFlashcards: { q: string; a: string }[]; tutorQuiz: { q: string; options: string[]; answerIndex: number }[] }> => {
    const messages = history.slice(-12).map((m) => ({ role: m.role, content: m.content }));
    const docText = att?.docText;
    if (docText && messages.length > 0) {
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      if (lastUser) {
        lastUser.content = `${lastUser.content}\n\n[محتوى المستند المرفق «${att!.name}» — ${att!.docChars || docText.length} حرف]\n${docText}`;
      }
    }
    const longRunning = tutorMode || agentTeam || webSearch;
    const data = await postChat(
      {
        messages,
        attachment:
          att && !att.docText && att.base64
            ? { mimeType: att.mimeType, data: att.base64, name: att.name }
            : undefined,
        webSearch,
        agentTeam,
        tutorMode,
        settings: currentUser
          ? { tone: currentUser.settings.assistantTone, customInstructions: currentUser.settings.customInstructions, persona: activePersona.instruction }
          : undefined,
      },
      longRunning
        ? { timeoutMs: 65_000, retryDelayMs: 1_500, signal }
        : { signal },
    );
    const reply = data && typeof data.text === 'string' ? data.text.trim() : '';
    if (!reply) throw new Error('لم يصل رد من الخادم. أعد المحاولة.');
    // Defensive guard: never pass undefined/malformed sections to the card — an empty
    // array is safe and keeps the UI from crashing on server drift.
    const sections = Array.isArray(data?.agentTeamSections)
      ? data.agentTeamSections.filter(
          (s) => s && typeof s.stage === 'string' && typeof s.title === 'string' && typeof s.content === 'string',
        )
      : [];
    const cards = Array.isArray(data?.tutorFlashcards)
      ? data.tutorFlashcards.filter((c) => c && typeof c.q === 'string' && typeof c.a === 'string')
      : [];
    const quiz = Array.isArray(data?.tutorQuiz)
      ? data.tutorQuiz.filter((q) => q && typeof q.q === 'string' && Array.isArray(q.options) && typeof q.answerIndex === 'number')
      : [];
    return { text: reply, agentTeamSections: sections, tutorFlashcards: cards, tutorQuiz: quiz };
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
    setStatusText(webSearch && isLiveInfoQuery(question) ? 'يبحث في الإنترنت...' : 'يفكر...');
    // A previous in-flight generation must not survive an abort/restart: cancel it so
    // Stop generation can only kill one request at a time.
    generationAbortRef.current?.abort();
    const abortController = new AbortController();
    generationAbortRef.current = abortController;
    const signal = abortController.signal;
    try {
      const imageAttachment = att && !att.isPdf && !att.docText ? att : null;
      // An attached image plus an explicit edit verb becomes image-to-image editing;
      // images without an edit verb and all documents go to the chat. A previous
      // picture in the conversation is never auto-edited: the user must attach it
      // again (or click "عدّل هذه الصورة") and ask for an edit explicitly.
      const editRequest = Boolean(imageAttachment) && hasImageEditIntent(question);
      const intent =
        (att && !imageAttachment) || (imageAttachment && !editRequest)
          ? 'CHAT'
          : detectIntent(question, forceImage || editRequest);
      if (intent === 'IMAGE') {
        setStatusText(editRequest ? 'جارٍ تعديل الصورة... قد يستغرق الأمر لحظات' : 'جارٍ إنشاء الصورة... قد يستغرق الأمر لحظات');
        const botMsg = await generateImageMessage(
          question,
          imageAttachment ? imageAttachment.base64 : undefined,
        );
        appendMsg(sessionId, botMsg);
        return botMsg.content;
      }
      const { text: reply, agentTeamSections: sections, tutorFlashcards: cards, tutorQuiz: quiz } = await requestChat(history, att, signal);
      if (agentTeam && sections.length > 0) {
        setAgentTeamSections(sections);
        setAgentTeamOpen(true);
      }
      if (tutorMode) {
        setTutorFlashcards(cards);
        setTutorQuiz(quiz);
        setTutorQuizAnswers(quiz.map(() => -1));
        setTutorOpen(true);
      }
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
      if (abortController.signal.aborted) {
        // Stop generation: drop the turn silently, no error bubble.
        return '';
      }
      const message = err instanceof Error ? err.message : 'حاول مرة أخرى';
      const errMsg: Message = {
        id: `err-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role: 'assistant',
        content: `خطأ: ${sanitizeText(message)}`,
        timestamp: Date.now(),
      };
      appendMsg(sessionId, errMsg);
      return '';
    } finally {
      if (generationAbortRef.current === abortController) generationAbortRef.current = null;
      setIsLoading(false);
      setStatusText('');
    }
  };

  const sendMessage = async (rawText: string, att: Attachment | null): Promise<string> => {
    if (!currentUser) return '';
    stopReveal();
    const question = sanitizeText(rawText).trim() || 'حلّل هذا الملف من فضلك.';
    const userMsg: Message = {
      id: `usr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role: 'user',
      content: question,
      image: att && !att.isPdf && !att.docText ? att.dataUrl : undefined,
      fileName: att && (att.docText || att.isPdf) ? att.name : undefined,
      docChars: att?.docChars,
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

  // يوقف طلب الشات الجارٍ (وكل الأقواس المتفرعة مثل فريق الوكلاء / المدرّس الذكي)
  // ويغلق مؤشر التفكير دون إضافة رسالة خطأ للمستخدم.
  const stopGeneration = useCallback(() => {
    generationAbortRef.current?.abort();
    generationAbortRef.current = null;
    setIsLoading(false);
    setStatusText('');
  }, []);

  const handleSend = async () => {
    if (isLoading || attachmentBusy || !currentUser || sendLockRef.current) return;
    const trimmed = input.trim();
    if (!trimmed && !attachment) return;
    sendLockRef.current = true;
    const att = attachment;
    setInput('');
    setAttachment(null);
    const draftId = editDraftId;
    setEditDraftId(null);
    setIsLoading(true);
    setStatusText('يفكر...');
    try {
      if (draftId) {
        await editDraftInPlace(draftId, trimmed, att);
      } else {
        await sendMessage(trimmed, att);
      }
    } finally {
      sendLockRef.current = false;
    }
  };

  // يعدل الرسالة المختارة في مكانها داخل سجل المحادثة: يحذف الرسالة نفسها وكل ما
  // تلاها من ردود، ويستبدلها برسالة مستخدم بمحتوى الصندوق، ثم يعيد توليد رد الذكاء
  // الاصطناعي من تلك النقطة بدلاً من مجرد نسخ النص إلى صندوق الكتابة.
  const editDraftInPlace = async (draftId: string, text: string, att: Attachment | null) => {
    const list = displayedMessages;
    const idx = list.findIndex((m) => m.id === draftId);
    if (idx < 0) return;
    const keep = list.slice(0, idx);
    const question = sanitizeText(text).trim() || 'حلّل هذا الملف من فضلك.';
    const userMsg: Message = {
      id: `usr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      role: 'user',
      content: question,
      image: att && !att.isPdf && !att.docText ? att.dataUrl : undefined,
      fileName: att && (att.docText || att.isPdf) ? att.name : undefined,
      docChars: att?.docChars,
      timestamp: Date.now(),
    };
    const history = [...keep, userMsg];
    let sessionId = activeSessionId;

    if (isTempChat) {
      setTempMessages(history);
    } else if (sessionId) {
      const sid = sessionId;
      updateCurrentUser((u) => ({
        ...u,
        sessions: u.sessions.map((s) => (s.id === sid ? { ...s, messages: history, updatedAt: Date.now() } : s)),
      }));
    }

    await runAssistantReply(sessionId, history, att);
  };

  const regenerate = async (assistantId: string) => {
    if (isLoading || !currentUser || sendLockRef.current) return;
    const list = displayedMessages;
    const idx = list.findIndex((m) => m.id === assistantId);
    if (idx < 1) return;
    const history = list.slice(0, idx);
    if (history.length === 0 || history[history.length - 1].role !== 'user') return;
    const wasImage = Boolean(list[idx].image);
    sendLockRef.current = true;

    try {
      stopTyper(assistantId);
      setRevealCounts((p) => {
        const next = { ...p };
        delete next[assistantId];
        return next;
      });
      if (revealingIdRef.current === assistantId) setRevealing(null);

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
    } finally {
      sendLockRef.current = false;
    }
  };

  // Put a previously sent message's content back into the input box so the user can
  // edit and resend it. Works for both user messages (re-edit) and assistant replies
  // (quote/reword). Cleared automatically on any new send.
  const editMessage = (m: Message) => {
    stopReveal();
    setInput(m.content);
    setEditDraftId(m.id);
    setShowScrollDown(false);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  // Google Play AI-content policy: every AI-generated message/image gets a report action
  // wired to /api/report, which stores the flag (message id, reason, user, timestamp)
  // in ai_content_reports for moderator review.
  const submitContentReport = async (messageId: string, reason: string, details: string) => {
    const res = await fetch(apiUrl('/api/report'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authAccessToken ? { Authorization: `Bearer ${authAccessToken}` } : {}),
      },
      body: JSON.stringify({
        messageId,
        sessionId: isTempChat ? null : activeSessionId,
        contentType: reportTarget?.image ? 'image' : 'text',
        reason,
        details: details || undefined,
      }),
    });
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!res.ok) throw new Error(data?.error || friendlyStatusMessage(res.status));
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

  // Pin a generated/conversation image as the edit attachment so the next message
  // becomes an image-to-image edit against it (the server then routes to
  // flux-2-klein-4b). The text box is focused with the cursor ready to type the edit.
  const pinImageForEdit = (src: string) => {
    const dataUrl = src.startsWith('data:') ? src : `data:image/jpeg;base64,${src}`;
    const base64 = dataUrl.includes(',') ? dataUrl.slice(dataUrl.indexOf(',') + 1) : src;
    const mimeMatch = dataUrl.match(/^data:([^;,]+)/i);
    setAttachment({
      dataUrl,
      base64,
      mimeType: mimeMatch?.[1] || 'image/jpeg',
      name: 'صورة المحادثة',
      isPdf: false,
    });
    requestAnimationFrame(() => textareaRef.current?.focus());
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
    // Re-key the vault immediately: the effect below rewrites the whole local profile and
    // the session tokens with the new PIN-derived AES-GCM key.
    setVaultPin(value);
    vaultPinRef.current = value;
    setIsUnlocked(true);
    writeVaultMeta({ pinRequired: true });
    if (sessionCache) await writeStoredSession(sessionCache, value);
    setPinDraft('');
    alert('تم حفظ رمز القفل وإعادة تشفير البيانات المحلية بالمفتاح الجديد.');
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

  const runSmartAction = async (action: SmartAction) => {
    if (isLoading || !currentUser) return;
    const att = attachment;
    const typed = input.trim();
    if (!att && !typed) return;
    const composed = att
      ? `${action.instruction}\n(طُبّق ذلك على الملف المرفق: ${att.name})`
      : `${action.instruction}\n\n${typed}`;
    setInput('');
    setAttachment(null);
    setIsLoading(true);
    setStatusText('يفكر...');
    await sendMessage(composed, att);
  };

  const copyPrompt = async (prompt: string, id: string) => {
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1600);
    } catch {
      alert('تعذّر النسخ إلى الحافظة.');
    }
  };

  const promptInstall = async () => {
    if (!installEvent) return;
    try {
      await installEvent.prompt();
      const choice = await installEvent.userChoice;
      if (choice.outcome === 'accepted') setInstallEvent(null);
    } catch {}
  };

  const exportPdf = () => {
    const messages = displayedMessages;
    if (messages.length === 0) {
      alert('لا توجد محادثة لتصديرها بعد.');
      return;
    }
    const title = (activeSession?.title || (isTempChat ? 'دردشة مؤقتة' : 'محادثة Velox AI')).slice(0, 120);
    const blocks = messages.map((m) => {
      const who = m.role === 'user' ? 'أنت' : 'Velox AI';
      const when = new Date(m.timestamp).toLocaleString('ar', { dateStyle: 'medium', timeStyle: 'short' });
      const safeImage = safeImageDataUrl(m.image);
      const image = safeImage
        ? `<img src="${safeImage}" alt="" />${m.imagePrompt ? `<p class="prompt" dir="ltr">${escapeHtml(m.imagePrompt)}</p>` : ''}`
        : '';
      const file = m.fileName ? `<p class="file">ملف: ${escapeHtml(m.fileName)}</p>` : '';
      return `<section class="msg ${m.role}">
        <header><span class="who">${who}</span><time>${when}</time></header>
        <div class="body">${escapeHtml(m.content)}</div>
        ${file}
        ${image}
      </section>`;
    }).join('');
    const html = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(title)} — Velox AI</title>
<style>
  @page { margin: 16mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body { margin: 0; color: #1a1a1a; background: #fff; font-family: "IBM Plex Sans Arabic", "Segoe UI", Tahoma, sans-serif; font-size: 12.5pt; line-height: 1.9; }
  .doc-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; border-bottom: 2px solid #2563EB; padding-bottom: 10px; margin-bottom: 22px; }
  .doc-head h1 { font-size: 17pt; margin: 0; }
  .doc-head .brand { font-size: 11pt; font-weight: 700; color: #059669; }
  .doc-head .meta { font-size: 9.5pt; color: #666; margin-top: 2px; }
  .msg { margin: 0 0 18px; padding: 12px 16px; border-radius: 12px; break-inside: avoid; }
  .msg.user { background: #f4f4f4; border-inline-start: 3px solid #9ca3af; }
  .msg.assistant { border: 1px solid #e5e5e5; background: #fbfbfb; }
  .msg header { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 6px; }
  .who { font-weight: 700; font-size: 10.5pt; color: #059669; }
  .msg.user .who { color: #374151; }
  time { font-size: 8.5pt; color: #888; }
  .body { white-space: pre-wrap; word-wrap: break-word; }
  .file { font-size: 10pt; color: #555; margin: 6px 0 0; }
  img { display: block; max-width: 100%; max-height: 320px; width: auto; margin-top: 10px; border-radius: 10px; border: 1px solid #e5e5e5; }
  .prompt { direction: ltr; text-align: left; font-family: "JetBrains Mono", Consolas, monospace; font-size: 8.5pt; color: #777; margin: 6px 0 0; }
  .doc-foot { margin-top: 24px; border-top: 1px solid #e5e5e5; padding-top: 8px; font-size: 9pt; color: #999; text-align: center; }
</style>
</head>
<body>
  <div class="doc-head">
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="meta">${escapeHtml(currentUser?.name || '')} · ${new Date().toLocaleDateString('ar', { dateStyle: 'full' })}</div>
    </div>
    <div class="brand">Velox AI</div>
  </div>
  ${blocks}
  <div class="doc-foot">تم التصدير من Velox AI — استخدم خيار «حفظ كـ PDF» في نافذة الطباعة.</div>
</body>
</html>`;
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;border:0;opacity:0;pointer-events:none;';
    document.body.appendChild(frame);
    const frameDoc = frame.contentDocument;
    if (!frameDoc) {
      frame.remove();
      alert('تعذّر تجهيز نسخة الطباعة. حاول مرة أخرى.');
      return;
    }
    frameDoc.open();
    frameDoc.write(html);
    frameDoc.close();
    window.setTimeout(() => {
      try {
        frame.contentWindow?.focus();
        frame.contentWindow?.print();
      } finally {
        window.setTimeout(() => frame.remove(), 1500);
      }
    }, 600);
  };

  if (!vaultReady) {
    return (
      <div dir="rtl" className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[var(--bg-main)] p-4 text-[var(--text-main)]">
        <VeloxLogo size={44} />
        <p className="text-xs text-[var(--text-muted)]">جارٍ فك تشفير البيانات المحلية...</p>
      </div>
    );
  }

  if (vaultLocked) {
    return (
      <div dir="rtl" className="flex min-h-screen items-center justify-center bg-[var(--bg-main)] p-4 text-[var(--text-main)]">
        <div className="w-full max-w-sm space-y-4 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)] p-6 text-center">
          <div className="flex justify-center"><VeloxLogo size={44} /></div>
          <h2 className="inline-flex items-center justify-center gap-1.5 text-lg font-bold text-[var(--text-strong)]">
            <Icon icon={Lock} className="h-4 w-4" /> القفل المحلي
          </h2>
          <p className="text-[11px] text-[var(--text-muted)]">
            محادثاتك ورموز جلستك مشفّرة بـ AES-GCM 256. أدخل رمز PIN لفك القفل.
          </p>
          <input
            type="password"
            maxLength={6}
            inputMode="numeric"
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void handleVaultUnlock()}
            className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] px-4 py-2 text-center text-[var(--text-main)] focus:outline-none focus:ring-1 focus:ring-[#38BDF8]/50"
          />
          {vaultError && <p className="text-xs text-red-500 dark:text-red-400">{vaultError}</p>}
          {pinLockRemaining > 0 && (
            <p className="inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
              <Icon icon={Lock} className="h-4.5 w-4.5" /> الإدخال مقفل — انتظر {pinLockRemaining} ثانية.
            </p>
          )}
          <button
            onClick={() => void handleVaultUnlock()}
            disabled={pinLockRemaining > 0 || vaultBusy}
            className="w-full rounded-xl bg-[#2563EB] py-2 text-sm text-white hover:bg-[#1D4ED8] disabled:opacity-50"
          >
            {vaultBusy ? 'جارٍ التحقق...' : 'فك القفل'}
          </button>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <div dir="rtl" style={{ background: '#05070E' }} className="relative flex min-h-dvh flex-col overflow-hidden text-[var(--text-main)]">
        <div className="relative w-full shrink-0 overflow-hidden">
          <img src="velox-robot.svg" alt="" aria-hidden="true" draggable={false} className="velox-robot-float block h-[52dvh] max-h-[520px] min-h-[300px] w-full object-cover object-top" />
          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[#111522] to-transparent" />
        </div>
        <div className="auth-sheet relative z-10 -mt-6 flex flex-1 flex-col px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-5">
          <div className="mx-auto w-full max-w-sm space-y-4">
            <div className="space-y-1.5 text-center">
              <h1 className="font-display text-[22px] font-bold leading-tight text-[var(--text-strong)]">{authMode === 'login' ? 'تسجيل الدخول' : 'إنشاء حساب جديد'}</h1>
              <p className="text-xs leading-relaxed text-[var(--text-muted)]">مرحباً بك في Velox AI — مساعدك الذكي للمحادثة وتوليد الصور</p>
            </div>
            <form onSubmit={handleAuth} className="space-y-3">
            {/* fields first; Google button rendered after the divider below */}
            <label className="auth-field flex items-center gap-2.5 px-4 py-3">
              <Icon icon={Envelope} className="h-4.5 w-4.5 shrink-0 text-[var(--text-dim)]" />
              <input
                type="text"
                placeholder="البريد الإلكتروني أو اسم المستخدم"
                value={nameInput}
                onChange={(e) => setNameInput(e.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <button type="button" onClick={() => setShowPassword((v) => !v)} title={showPassword ? 'إخفاء كلمة المرور' : 'إظهار كلمة المرور'} className="shrink-0 text-[var(--text-dim)] transition-colors hover:text-[var(--text-main)]">
                <span className={showPassword ? 'opacity-50' : ''}><Icon icon={Lock} className="h-4.5 w-4.5" /></span>
              </button>
            </label>
            <label className="auth-field flex items-center gap-2.5 px-4 py-3">
              <Icon icon={Lock} className="h-4.5 w-4.5 shrink-0 text-[var(--text-dim)]" />
              <input
                type={showPassword ? 'text' : 'password'}
                placeholder="كلمة المرور"
                value={passInput}
                onChange={(e) => setPassInput(e.target.value)}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
            </label>
            {authError && <p className="text-xs text-red-500 dark:text-red-400">{authError}</p>}
            {authMode === 'login' && (
              <a href="/delete-account" className="block text-left text-xs text-[#0284C7]/70 hover:text-[#38BDF8] dark:text-[#38BDF8]/70 dark:hover:text-[#7DD3FC]">نسيت كلمة المرور؟</a>
            )}
            {loginLockRemaining > 0 && (
              <p className="inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
                <Icon icon={Lock} className="h-4.5 w-4.5" /> الدخول مقفل — انتظر {loginLockRemaining} ثانية.
              </p>
            )}
            <button
              type="submit"
              disabled={loginLockRemaining > 0 || authBusy}
              className="w-full rounded-2xl bg-gradient-to-l from-[#2563EB] to-[#3B82F6] py-3 text-sm font-semibold text-white shadow-lg shadow-[#2563EB]/40 transition-all duration-200 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {authBusy ? 'جارٍ التحقق...' : authMode === 'login' ? 'تسجيل الدخول' : 'إنشاء حساب جديد'}
            </button>
            </form>
            <div className="flex items-center gap-3 text-[11px] text-[var(--text-dim)]" aria-hidden="true">
              <span className="h-px flex-1 bg-white/10" />
              <span>أو</span>
              <span className="h-px flex-1 bg-white/10" />
            </div>
            <button
              type="button"
              onClick={() => void handleGoogleSignIn()}
              disabled={googleBusy || authBusy}
              className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-white shadow-lg shadow-black/40 ring-1 ring-black/10 transition-all duration-200 hover:bg-slate-50 hover:scale-105 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <GoogleIcon size={26} />
              <span className="sr-only">{googleBusy ? 'جارٍ الاتصال بـ Google...' : 'المتابعة باستخدام Google'}</span>
            </button>
          {accounts.length > 0 && authMode === 'login' && (
            <div className="flex flex-wrap gap-2 border-t border-[var(--border-color)] pt-2">
              {accounts.map((acc) => (
                <button key={acc.id} onClick={() => setNameInput(acc.name)} className="rounded-lg bg-[var(--bg-elev)] px-3 py-1 text-xs text-[var(--text-soft)] hover:bg-[var(--bg-hover)]">{acc.name}</button>
              ))}
            </div>
          )}
          <button onClick={() => { setAuthMode(authMode === 'login' ? 'register' : 'login'); setAuthError(''); }} className="w-full pt-1 text-center text-xs text-[#0284C7] hover:text-[#38BDF8] dark:text-[#38BDF8] dark:hover:text-[#7DD3FC]">
            {authMode === 'login' ? 'إنشاء حساب جديد' : 'العودة لتسجيل الدخول'}
          </button>
          </div>
        </div>
      </div>
    );
  }

  if (currentUser.settings.pinCode && !isUnlocked) {
    return (
      <div dir="rtl" className="flex min-h-screen items-center justify-center bg-[var(--bg-main)] p-4 text-[var(--text-main)]">
        <div className="w-full max-w-sm space-y-4 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)] p-6 text-center">
          <div className="flex justify-center"><VeloxLogo size={44} /></div>
          <h2 className="inline-flex items-center justify-center gap-1.5 text-lg font-bold text-[var(--text-strong)]"><Icon icon={Lock} className="h-4 w-4" /> أدخل رمز PIN</h2>
          <input
            type="password"
            maxLength={6}
            inputMode="numeric"
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handlePinSubmit()}
            className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] px-4 py-2 text-center text-[var(--text-main)] focus:outline-none focus:ring-1 focus:ring-[#38BDF8]/50"
          />
          {pinLockRemaining > 0 && (
            <p className="inline-flex items-center gap-1 text-xs text-amber-600 dark:text-amber-400">
              <Icon icon={Lock} className="h-4.5 w-4.5" /> الإدخال مقفل — انتظر {pinLockRemaining} ثانية.
            </p>
          )}
          <div className="flex gap-2">
            <button onClick={handlePinSubmit} disabled={pinLockRemaining > 0} className="flex-1 rounded-xl bg-[#2563EB] py-2 text-sm text-white hover:bg-[#1D4ED8] disabled:opacity-50">فتح</button>
            <button onClick={() => { setShowLogoutConfirm(true); setSidebarOpen(false); }} className="rounded-xl bg-[var(--bg-elev)] px-4 py-2 text-xs text-[var(--text-soft)] hover:bg-[var(--bg-hover)]">خروج</button>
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
        !isTempChat && activeSessionId === s.id ? 'bg-[var(--bg-elev)] text-[var(--text-strong)]' : 'text-[var(--text-main)]/85 hover:bg-[var(--bg-elev)]'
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
          className="min-w-0 flex-1 rounded-md border border-[var(--border-color)] bg-[var(--bg-main)] px-2 py-0.5 text-xs text-[var(--text-main)] focus:outline-none"
        />
      ) : (
        <span className="inline-flex min-w-0 flex-1 items-center gap-1 truncate">
          {s.pinned && <Icon icon={PushPin} className="h-3 w-3 shrink-0 text-[#38BDF8]" />}
          <span className="truncate">{s.title}</span>
        </span>
      )}
      <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex" onClick={(e) => e.stopPropagation()}>
        <button title="إعادة تسمية" onClick={() => { setRenamingId(s.id); setRenameValue(s.title); }} className="rounded p-1 text-[var(--text-muted)] opacity-70 hover:opacity-100">
          <Icon icon={PencilSimple} className="h-4.5 w-4.5" />
        </button>
        <button title={s.pinned ? 'إلغاء التثبيت' : 'تثبيت'} onClick={() => updateCurrentUser((u) => ({ ...u, sessions: u.sessions.map((x) => (x.id === s.id ? { ...x, pinned: !x.pinned } : x)) }))} className="rounded p-1 text-[var(--text-muted)] opacity-70 hover:opacity-100">
          {s.pinned ? <Icon icon={PushPinSlash} className="h-4.5 w-4.5" /> : <Icon icon={PushPin} className="h-4.5 w-4.5" />}
        </button>
        <button title="حذف" onClick={() => { if (activeSessionId === s.id) setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: u.sessions.filter((x) => x.id !== s.id) })); }} className="rounded p-1 text-[var(--text-muted)] opacity-70 hover:text-red-500 hover:opacity-100">
          <Icon icon={Trash} className="h-4.5 w-4.5" />
        </button>
      </div>
    </div>
  );

  const sectionLabel = (text: string) => (
    <div className="px-2 pb-1 pt-3 text-[11px] font-medium text-[var(--text-dim)]">{text}</div>
  );

  return (
    <div dir="rtl" style={{ background: '#05070E' }} className="flex h-dvh overflow-hidden pt-[env(safe-area-inset-top,0px)] text-[var(--text-main)]">
      {sidebarOpen && <div className="fixed inset-0 z-30 bg-black/60 backdrop-blur-sm" onClick={() => setSidebarOpen(false)} />}
      <aside className={`fixed inset-y-0 right-0 z-40 flex w-[285px] max-w-[88vw] flex-col border-s border-white/10 shadow-2xl shadow-black/60 pb-[max(0.5rem,env(safe-area-inset-bottom,0px))] backdrop-blur-xl transition-transform duration-300 ease-out ${sidebarOpen ? 'translate-x-0' : 'translate-x-full'}`} style={{ background: 'linear-gradient(180deg,#0D1120,#070A13)' }}>
        <div className="flex items-center gap-2 px-4 pb-1 pt-4">
          <VeloxLogo size={30} />
          <span className="font-display text-[15px] font-semibold text-[var(--text-strong)]">Velox AI</span>
        </div>

        <div className="space-y-2 p-3">
          <button
            onClick={startNewChat}
            className="flex w-full items-center justify-between rounded-2xl border border-[#38BDF8]/30 bg-gradient-to-l from-[#2563EB]/25 to-[#4F46E5]/10 px-3.5 py-3 text-sm font-semibold text-[var(--text-main)] shadow-[0_0_18px_rgba(37,99,235,0.25)] transition-all duration-200 hover:shadow-[0_0_24px_rgba(37,99,235,0.35)]"
          >
            <span>محادثة جديدة</span>
            <DuotoneNewChat className="h-6 w-6 text-[#7DD3FC]" />
          </button>
          <button
            onClick={startTempChat}
            className={`flex w-full items-center gap-2 rounded-xl px-3 py-1.5 text-xs transition-colors ${isTempChat ? 'bg-amber-500/20 text-amber-600 dark:text-amber-300' : 'text-[var(--text-muted)] hover:bg-[var(--bg-elev)]'}`}
          >
            <Icon icon={Ghost} weight="fill" className="h-5 w-5 text-amber-300" />
            دردشة مؤقتة (بدون حفظ)
          </button>
          <button
            onClick={() => { setGalleryOpen(true); setSidebarOpen(false); }}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-sm text-[var(--text-main)] transition-colors hover:bg-[var(--bg-elev)]"
          >
            <Icon icon={ImageIcon} weight="fill" className="h-[22px] w-[22px] text-violet-400" />
            <span>معرض صوري</span>
            <span className="mr-auto rounded-full bg-violet-500/20 px-1.5 text-[10px] text-violet-300">{galleryImages.length}</span>
          </button>
          <button
            onClick={() => { setTasksOpen(true); setSidebarOpen(false); }}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2.5 text-sm text-[var(--text-main)] transition-colors hover:bg-[var(--bg-elev)]"
          >
            <DuotoneTasks className="h-[22px] w-[22px] text-[#38BDF8]" />
            <span>المهام المجدولة</span>
            <span className="mr-auto rounded-full bg-[#2563EB]/25 px-1.5 text-[10px] text-[#7DD3FC]">AI</span>
          </button>
          {installEvent && (
            <button
              onClick={() => void promptInstall()}
              className="flex w-full items-center gap-2 rounded-xl border border-sky-400/30 bg-sky-400/10 px-3 py-2 text-sm text-[#0284C7] dark:text-[#7DD3FC] transition-colors hover:bg-sky-400/25"
            >
              <Icon icon={DownloadSimple} className="h-4 w-4" />
              <span>تثبيت التطبيق</span>
            </button>
          )}
          <div className="relative">
            <Icon icon={MagnifyingGlass} className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-dim)]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="بحث في المحادثات"
              className="w-full rounded-lg bg-[var(--bg-elev)] py-1.5 pl-3 pr-8 text-xs text-[var(--text-main)] placeholder:text-[var(--text-dim)] focus:outline-none focus:ring-1 focus:ring-[var(--focus-ring)]"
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
            <p className="px-2 py-6 text-center text-xs text-[var(--text-dim)]">لا توجد محادثات بعد.</p>
          )}
        </div>

        <div className="space-y-1 border-t border-[var(--border-color)] p-2 pb-[max(1.25rem,calc(env(safe-area-inset-bottom,0px)+0.75rem))]">
          <div className="flex items-center justify-between px-2 py-1">
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-xs font-medium text-[var(--text-soft)]">
              <Icon icon={User} className="h-3.5 w-3.5 shrink-0" /> <span className="truncate">{currentUser.name}</span>
            </span>
            <button
              onClick={() => setSettingsOpen(true)}
              title="الإعدادات والأمان"
              className="tool-capsule h-9 w-9 bg-[var(--bg-elev)] text-[var(--text-soft)] shadow-sm transition-colors hover:bg-[var(--hover-tint)] hover:text-[var(--text-strong)]"
            >
              <DuotoneSettings className="h-[22px] w-[22px]" />
            </button>
          </div>
          <button
            onClick={() => { setShowLogoutConfirm(true); setSidebarOpen(false); }}
            className="inline-flex w-full items-center gap-1.5 rounded-lg px-3 py-1.5 text-left text-xs text-red-500 dark:text-red-400 transition-colors hover:bg-red-500/10"
          >
            <Icon icon={SignOut} className="h-4.5 w-4.5" /> تسجيل الخروج
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="app-header relative flex h-14 shrink-0 items-center gap-2 px-3 md:px-4">
          <div className="flex min-w-0 items-center gap-1.5">
            <button onClick={() => setSidebarOpen(true)} title="القائمة الجانبية" aria-label="القائمة الجانبية" className="tool-capsule h-9 w-9 border border-white/10 bg-white/[0.04] text-[var(--text-soft)] backdrop-blur transition-colors hover:bg-white/[0.08] md:hidden">
              <Icon icon={List} className="h-4.5 w-4.5" />
            </button>
            <VeloxLogo size={26} />
            <span className="truncate font-display text-[15px] font-bold text-white">Velox AI{isTempChat && <span className="text-amber-400"> · مؤقتة</span>}</span>
          </div>
          <div className="pointer-events-none absolute left-1/2 top-1/2 hidden -translate-x-1/2 -translate-y-1/2 sm:block">
            <span className="persona-pill inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium text-white/90">
              <Icon icon={Sparkle} className="h-3.5 w-3.5 text-[#38BDF8]" /> {activePersona.label}
            </span>
          </div>
          <div className="ms-auto flex items-center gap-1.5">
            <button onClick={exportPdf} title="تصدير المحادثة PDF" className="tool-capsule h-9 w-9 border border-white/10 bg-white/[0.04] text-[var(--text-soft)] backdrop-blur transition-colors hover:bg-white/[0.08]">
              <Icon icon={FileArrowDown} className="h-4 w-4" />
            </button>
            {currentUser.settings.pinCode && (
              <button onClick={lockVault} title="قفل الشاشة" className="tool-capsule h-9 w-9 border border-white/10 bg-white/[0.04] text-[var(--text-soft)] backdrop-blur transition-colors hover:bg-white/[0.08]">
                <Icon icon={Lock} className="h-4 w-4" />
              </button>
            )}
            <button onClick={() => setSidebarOpen((v) => !v)} title="القائمة الجانبية" aria-label="القائمة الجانبية" className="tool-capsule hidden h-9 w-9 border border-white/10 bg-white/[0.04] text-[var(--text-soft)] backdrop-blur transition-colors hover:bg-white/[0.08] md:inline-flex">
              <Icon icon={List} className="h-4.5 w-4.5" />
            </button>
          </div>
        </header>

        <div className="shrink-0 border-b border-[var(--border-subtle)] px-3 py-1.5">
          <div className="persona-row persona-pill no-scrollbar mx-auto flex max-w-3xl flex-wrap items-center gap-1 whitespace-nowrap overflow-x-auto px-1.5 py-1">
            <Icon icon={Sparkle} className="h-3.5 w-3.5 shrink-0 text-[var(--text-dim)]" />
            {PERSONAS.map((persona) => {
              const PersonaIcon = persona.icon;
              return (
                <button
                  key={persona.id}
                  onClick={() => setPersonaId(persona.id)}
                  title={persona.label}
                  className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                    personaId === persona.id
                      ? 'velox-icon-active border-[#38BDF8]/50 bg-[#2563EB]/25 text-[#0284C7] dark:text-[#7DD3FC]'
                      : 'border-transparent text-[var(--text-muted)] hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <Icon icon={PersonaIcon} className="h-4.5 w-4.5" />
                  {persona.label}
                </button>
              );
            })}
          </div>
        </div>

        <main ref={scrollRef} onScroll={handleChatScroll} className="flex-1 overflow-y-auto">
          <div className="chat-scroll-inner mx-auto flex min-h-full max-w-3xl flex-col px-4 pb-6 pt-4">
            {displayedMessages.length === 0 && !isLoading ? (
              <div className="welcome-wrap flex flex-1 flex-col items-center justify-center gap-3 py-8 text-center">
                <div className="relative flex items-center justify-center">
                  <div aria-hidden="true" className="plasma-orb flex h-[128px] w-[128px] items-center justify-center md:h-[148px] md:w-[148px]">
                    <VeloxLogo size={76} />
                  </div>
                </div>
                <h2 className="welcome-title font-display text-[26px] font-bold leading-tight text-[var(--text-strong)]">مرحباً، أنا Velox AI</h2>
                <p className="max-w-sm text-sm leading-relaxed text-[var(--text-muted)]">مساعدك الذكي المتكامل للمحادثة والإبداع</p>
                <div className="mt-2 grid w-full max-w-md grid-cols-2 gap-2.5">
                  {[
                    { icon: ImageIcon, label: 'أنشئ صورة', hint: 'صف أي مشهد وسيُرسَم فوراً بأسلوب احترافي', cls: 'col-span-2 border-white/10 text-white', iconCls: 'bg-white/[0.07] text-white', prompt: 'أنشئ صورة لـ ' },
                    { icon: Lightbulb, label: 'اشرح فكرة', hint: 'تبسيط أي موضوع معقد', cls: 'border-white/10 text-white', iconCls: 'bg-white/[0.07] text-white', prompt: 'اشرح لي ببساطة: ' },
                    { icon: Translate, label: 'ترجم وُلخّص', hint: 'نصوص ومستندات بأي لغة', cls: 'border-white/10 text-white', iconCls: 'bg-white/[0.07] text-white', prompt: 'لخّص وترجم لي هذا النص: ' },
                  ].map((c) => (
                    <button
                      key={c.label}
                      onClick={() => setInput(c.prompt)}
                      className={`welcome-card bento-card relative flex flex-col items-start gap-1.5 px-4 py-3.5 text-right ${c.cls}`}
                    >
                      <span className={`bento-icon-box ${(c as any).iconCls ?? 'bg-white/10 text-white'}`}><Icon icon={c.icon} className="h-5 w-5" /></span>
                      <span className="bento-arrow absolute end-3 top-3 text-white"><ArrowUpRightGlyph className="h-3.5 w-3.5" /></span>
                      <span className="text-sm font-semibold text-[var(--text-strong)]">{c.label}</span>
                      <span className="text-[11px] leading-snug text-[var(--text-muted)]">{c.hint}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-6">
                {visibleMessages.map((m) =>
                  m.role === 'user' ? (
                    <div key={m.id} data-mid={m.id} className="flex items-start gap-2.5 velox-msg-in">
                      <span className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/12 bg-white/[0.06] text-white/90"><Icon icon={User} className="h-4 w-4" /></span>
                      <div className="msg-user-bubble msg-bubble-dark max-w-[82%] whitespace-pre-wrap break-words rounded-[22px] rounded-ts-md px-4 py-3 text-[15px] leading-relaxed text-white/95">
                        {m.content}
                        {m.image && (
                          <img src={m.image} alt={m.fileName || 'مرفق'} className="mt-2 max-h-60 max-w-full rounded-xl border border-[var(--border-color)] object-contain" />
                        )}
                        {m.fileName && (
                          <div className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-lg bg-[var(--chip-bg)] px-2.5 py-1 text-xs text-[var(--text-main)]">
                            <Icon icon={FileText} weight="bold" className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate" dir="auto">{m.fileName}</span>
                            {typeof m.docChars === 'number' && m.docChars > 0 && (
                              <span className="shrink-0 text-[10px] text-[var(--text-muted)]">(‏{m.docChars} حرفاً)</span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div key={m.id} data-mid={m.id} className="flex items-start gap-3 velox-msg-in">
                      <VeloxLogo size={28} />
                      <div className="min-w-0 flex-1">
                        {m.image ? (
                          <>
                            <p className="mb-2 text-[15px] leading-relaxed text-[var(--text-main)]">{m.content}</p>
                            <div className="w-fit max-w-full overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)]">
                              <img src={m.image} alt={m.imagePrompt || 'صورة مولّدة'} className="block max-h-[480px] w-auto max-w-full object-contain" />
                              <div className="flex items-center justify-between gap-3 border-t border-[var(--border-color)] px-3 py-2">
                                <span dir="ltr" title={m.imagePrompt} className="truncate text-[11px] text-[var(--text-muted)]">{m.imagePrompt}</span>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <button
                                    onClick={() => pinImageForEdit(m.image!)}
                                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#2563EB] px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
                                  >
                                    <Icon icon={PencilSimple} className="h-4.5 w-4.5" /> عدّل هذه الصورة
                                  </button>
                                  <button
                                    onClick={() => downloadImage(m.image!, `velox-image-${m.id}`)}
                                    className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--inverse-bg)] px-2.5 py-1 text-xs font-semibold text-[var(--inverse-text)] transition-colors hover:opacity-90"
                                  >
                                    <Icon icon={DownloadSimple} className="h-4.5 w-4.5" /> تحميل
                                  </button>
                                </div>
                              </div>
                            </div>
                          </>
                        ) : (
                          <div className="msg-assistant-bubble msg-bubble-dark rounded-[24px] rounded-tl-md px-5 py-3.5 text-[15px] leading-relaxed text-[var(--text-main)]">
                            <MarkdownRenderer content={displayedContent(m)} />
                            {revealingId === m.id && (
                              <span aria-hidden="true" className="ml-0.5 inline-block animate-pulse text-[#38BDF8] align-middle">●</span>
                            )}
                          </div>
                        )}
                        <div className="mt-1.5 flex items-center gap-0.5">
                          <MsgAction onClick={() => copyMessage(m)} title="نسخ الرد">
                            {copiedId === m.id ? (
                              <>
                                <Icon icon={Check} className="h-3.5 w-3.5 text-[#38BDF8]" /> تم النسخ
                              </>
                            ) : (
                              <>
                                <Icon icon={Copy} className="h-4.5 w-4.5" /> نسخ
                              </>
                            )}
                          </MsgAction>
                          <MsgAction onClick={() => toggleSpeak(m)} title={speakingId === m.id ? 'إيقاف القراءة' : 'قراءة الرد صوتياً'}>
                            {speakingId === m.id ? (
                              <>
                                <Icon icon={Square} className="h-4.5 w-4.5" /> إيقاف
                              </>
                            ) : (
                              <>
                                <Icon icon={SpeakerHigh} className="h-4.5 w-4.5" /> استماع
                              </>
                            )}
                          </MsgAction>
                          <MsgAction onClick={() => regenerate(m.id)} title="إعادة التوليد">
                            <Icon icon={ArrowCounterClockwise} className="h-4.5 w-4.5" /> إعادة
                          </MsgAction>
                          <MsgAction onClick={() => editMessage(m)} title="تعديل الرسالة">
                            <Icon icon={PencilSimple} className="h-4.5 w-4.5" /> تعديل
                          </MsgAction>
                          <MsgAction
                            onClick={() => { if (!reportedIds.has(m.id)) setReportTarget(m); }}
                            title={reportedIds.has(m.id) ? 'تم الإبلاغ عن هذا المحتوى' : 'إبلاغ عن محتوى مسيء'}
                          >
                            <Icon icon={Flag} className="h-4.5 w-4.5" /> {reportedIds.has(m.id) ? 'بُلّغ عنه' : 'إبلاغ'}
                          </MsgAction>
                        </div>
                      </div>
                    </div>
                  ),
                )}
                {isLoading && (
                  <div className="flex items-start gap-3 velox-msg-in">
                    <VeloxLogo size={28} />
                    <div className="flex items-center gap-2 pt-1.5 text-xs text-[var(--text-muted)]">
                      <span className="flex gap-1">
                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--text-muted)] [animation-delay:-0.3s]" />
                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--text-muted)] [animation-delay:-0.15s]" />
                        <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-[var(--text-muted)]" />
                      </span>
                      <span className={`inline-flex items-center gap-1.5 animate-pulse ${statusText.includes('الإنترنت') ? 'text-[#0284C7] dark:text-[#7DD3FC]' : ''}`}>
                        {statusText.includes('الإنترنت') && <Icon icon={Globe} className="h-4.5 w-4.5" />}
                        {statusText || 'يفكر...'}
                      </span>
                    </div>
                  </div>
                )}
                <div ref={endRef} />
              </div>
            )}
          </div>
        </main>

        <footer className="relative shrink-0 px-3 pb-3 md:px-4 md:pb-4">
          {showScrollDown && (
            <button
              type="button"
              onClick={() => scrollChatToBottom('smooth')}
              title="الانتقال إلى آخر المحادثة"
              aria-label="الانتقال إلى آخر المحادثة"
              className="absolute -top-14 left-1/2 z-10 flex h-9 w-9 -translate-x-1/2 items-center justify-center rounded-full border border-[var(--border-color)] bg-[var(--bg-elev-2)] text-[var(--text-soft)] shadow-lg shadow-black/25 transition-colors hover:bg-[var(--hover-tint)] hover:text-[var(--text-strong)]"
            >
              <Icon icon={ArrowDown} className="h-4 w-4" />
            </button>
          )}
          <div className="mx-auto max-w-3xl">
            {!isLoading && (attachment || input.trim().length >= 400) && (
              <div className="mb-2 flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 px-1 text-[11px] text-[var(--text-dim)]">
                  <Icon icon={Sparkle} className="h-4 w-4" /> إجراءات سريعة
                </span>
                {SMART_ACTIONS.map((action) => {
                  const ActionIcon = action.icon;
                  return (
                    <button
                      key={action.id}
                      onClick={() => void runSmartAction(action)}
                      className="inline-flex items-center gap-1 rounded-full border border-sky-400/30 bg-sky-400/10 px-2.5 py-1 text-[11px] text-[#0284C7] dark:text-[#7DD3FC] transition-colors hover:bg-sky-400/25"
                    >
                      <Icon icon={ActionIcon} className="h-4 w-4" /> {action.label}
                    </button>
                  );
                })}
              </div>
            )}
            {attachmentBusy && (
              <div className="mb-2 inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] px-3 py-2 text-[11px] text-[var(--text-muted)]">
                <Icon icon={FileText} weight="bold" className="h-3.5 w-3.5 animate-pulse" /> جارٍ قراءة المستند واستخراج النص...
              </div>
            )}
            {imageMode && (
              <div className="mb-2 flex flex-col gap-1.5 rounded-2xl border border-[var(--border-color)] bg-[var(--bg-elev-2)] px-2.5 py-2 shadow-lg shadow-black/10">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex shrink-0 items-center gap-1 px-1 text-[11px] text-[var(--text-muted)]">
                    <Icon icon={ImageIcon} className="h-4 w-4" /> المقاس
                  </span>
                  {IMAGE_SIZES.map((size) => (
                    <button
                      key={size.id}
                      onClick={() => setImageSize(size.id)}
                      title={`${size.width} × ${size.height}`}
                      className={`shrink-0 rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                        imageSize === size.id
                          ? 'velox-icon-active border-[#38BDF8]/50 bg-[#2563EB]/25 text-[#0284C7] dark:text-[#7DD3FC]'
                          : 'border-[var(--border-color)] text-[var(--text-muted)] hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]'
                      }`}
                    >
                      {size.label}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-color)] pt-1.5">
                  <span className="inline-flex shrink-0 items-center gap-1 px-1 text-[11px] text-[var(--text-muted)]">
                    <Icon icon={Palette} weight="bold" className="h-4 w-4" /> النمط
                  </span>
                  {IMAGE_STYLES.map((style) => (
                    <button
                      key={style.id}
                      onClick={() => setImageStyle((cur) => (cur === style.id ? null : style.id))}
                      title={style.prompt}
                      className={`shrink-0 rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                        imageStyle === style.id
                          ? 'velox-icon-active border-[#38BDF8]/50 bg-[#2563EB]/25 text-[#0284C7] dark:text-[#7DD3FC]'
                          : 'border-[var(--border-color)] text-[var(--text-muted)] hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]'
                      }`}
                    >
                      {style.label}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-color)] pt-1.5">
                  <span className="inline-flex shrink-0 items-center gap-1 px-1 text-[11px] text-[var(--text-muted)]">
                    <Icon icon={Sparkle} className="h-4 w-4" /> المحرك
                  </span>
                  {IMAGE_MODELS.map((model) => (
                    <button
                      key={model.id}
                      onClick={() => setImageModel(model.id)}
                      title={model.hint}
                      className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                        imageModel === model.id
                          ? 'velox-icon-active border-[#38BDF8]/50 bg-[#2563EB]/25 text-[#0284C7] dark:text-[#7DD3FC]'
                          : 'border-[var(--border-color)] text-[var(--text-muted)] hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]'
                      }`}
                    >
                      {model.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {attachment && (
              <div className="mb-2 flex items-center gap-2">
                {attachment.docText ? (
                  <div className="inline-flex max-w-full items-center gap-2 rounded-xl border border-sky-400/30 bg-sky-400/10 px-3 py-2">
                    <span className="text-base leading-none">📄</span>
                    <div className="min-w-0">
                      <p className="truncate text-xs font-semibold text-[var(--text-main)]" dir="auto">{attachment.name}</p>
                      <p className="text-[10px] text-[var(--text-muted)]">
                        تم استخراج {attachment.docChars || attachment.docText.length} حرفاً
                      </p>
                    </div>
                  </div>
                ) : attachment.isPdf ? (
                  <div className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] px-3 py-2 text-xs text-[var(--text-main)]">
                    <Icon icon={FileText} weight="bold" className="h-4.5 w-4.5" /> {attachment.name}
                  </div>
                ) : (
                  <img src={attachment.dataUrl} alt="معاينة المرفق" className="h-16 w-16 rounded-xl border border-[var(--border-color)] object-cover" />
                )}
                <button onClick={() => setAttachment(null)} title="إلغاء المرفق" className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--bg-elev)] text-[var(--text-soft)] hover:bg-[var(--bg-hover)]">
                  <Icon icon={X} className="h-4.5 w-4.5" />
                </button>
              </div>
            )}
            {!imageMode && (
              <div className="mb-2 hidden min-h-[24px] items-center gap-2">
                <button
                  type="button"
                  onClick={() => setWebSearch((v) => !v)}
                  aria-pressed={webSearch}
                  title={webSearch ? 'إيقاف البحث في الإنترنت' : 'تفعيل البحث في الإنترنت'}
                  className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    webSearch
                      ? 'border-[#38BDF8]/40 bg-[#38BDF8]/10 text-[#0284C7] dark:text-[#7DD3FC] hover:bg-sky-400/25'
                      : 'border-[var(--border-color)] text-[var(--text-muted)] hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]'
                  }`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${webSearch ? 'animate-pulse bg-[#38BDF8]' : 'bg-gray-500'}`} />
                  <Icon icon={Globe} className="h-4.5 w-4.5" />
                  بحث الويب
                </button>
                {isLoading && statusText.includes('الإنترنت') ? (
                  <span className="animate-pulse text-[10px] text-[#0284C7] dark:text-[#7DD3FC]">يبحث في الإنترنت...</span>
                ) : webSearch ? (
                  <span className="hidden text-[10px] text-[var(--text-dim)] sm:inline">أحدث المعلومات من Google تلقائياً</span>
                ) : null}
              </div>
            )}
            <div className="composer-glow composer-capsule flex flex-col px-3 pb-2.5 pt-3 pb-[max(0.625rem,env(safe-area-inset-bottom))] gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept={`image/*,${Array.from(DOC_EXTENSIONS).map((ext) => `.${ext}`).join(',')}`}
                onChange={handleFileSelect}
                className="hidden"
              />
              {attachMenuOpen && (
                <div className="mb-2 grid grid-cols-4 gap-1.5 rounded-2xl border border-white/10 bg-black/30 p-2">
                  <button onClick={() => { fileInputRef.current?.click(); setAttachMenuOpen(false); }} title="إرفاق صورة أو مستند" className="flex flex-col items-center gap-1 rounded-xl px-2 py-2 text-[10px] text-[var(--text-soft)] transition-colors hover:bg-white/[0.06]"><Icon icon={Paperclip} className="h-5 w-5 text-[#38BDF8]" />مرفقات</button>
                  <button onClick={() => { setImageMode((v) => !v); setAttachMenuOpen(false); }} title="توليد / تعديل صورة" className={`flex flex-col items-center gap-1 rounded-xl px-2 py-2 text-[10px] transition-colors hover:bg-white/[0.06] ${imageMode ? 'text-violet-300' : 'text-[var(--text-soft)]'}`}><DuotoneImage className="h-5 w-5 text-violet-300" />صورة</button>
                  <button onClick={() => { void enhanceInputPrompt(); setAttachMenuOpen(false); }} disabled={enhancing || !input.trim()} title="تحسين النص" className="flex flex-col items-center gap-1 rounded-xl px-2 py-2 text-[10px] text-[var(--text-soft)] transition-colors hover:bg-white/[0.06] disabled:opacity-40"><Icon icon={Sparkle} className="h-5 w-5 text-amber-300" />تحسين</button>
                  <button onClick={() => { setPromptLibOpen(true); setAttachMenuOpen(false); }} title="مكتبة القوالب" className="flex flex-col items-center gap-1 rounded-xl px-2 py-2 text-[10px] text-[var(--text-soft)] transition-colors hover:bg-white/[0.06]"><Icon icon={BookOpen} className="h-5 w-5 text-cyan-300" />قوالب</button>
                </div>
              )}
              {editDraftId !== null && (
                <div className="mb-2 flex items-center gap-2 px-1 text-xs text-amber-300 dark:text-amber-400 bg-amber-500/10 rounded-lg border border-amber-500/20 px-2 py-1">
                  <Icon icon={PencilSimple} className="h-4 w-4" /> تعديل رسالة سابقة — أرسلها لتعديلها
                  <button
                    onClick={() => { setEditDraftId(null); setInput(''); }}
                    className="ml-auto rounded-md bg-amber-500/30 px-1.5 py-0.5 hover:bg-amber-500/50"
                    title="إلغاء التعديل"
                  >
                    إلغاء
                  </button>
                </div>
              )}
              <textarea
                ref={textareaRef}
                rows={2}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                onPaste={handlePaste}
                placeholder={imageMode ? 'صف الصورة التي تريد إنشاءها...' : 'اكتب رسالتك لـ Velox AI...'}
                className="max-h-48 min-h-[3.25rem] min-w-0 w-full resize-none bg-transparent px-1.5 py-2 text-[16px] leading-relaxed text-[var(--text-main)] placeholder:text-[var(--text-dim)] focus:outline-none"
              />
              <div className="composer-footer-bar mt-1.5 flex flex-wrap items-center justify-between gap-1.5 px-1 pb-1">
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => setAttachMenuOpen((v) => !v)}
                    title="إضافة مرفقات ومزايا"
                    aria-expanded={attachMenuOpen}
                    className="tool-capsule h-10 w-10 shrink-0 border border-white/12 bg-white/[0.05] text-white transition-all hover:bg-white/[0.1]"
                  >
                    <span className={`inline-flex transition-transform duration-200 ${attachMenuOpen ? 'rotate-45' : ''}`}><Icon icon={Plus} className="h-[22px] w-[22px]" /></span>
                  </button>
                  {!imageMode && (
                    <>
                      <button
                        type="button"
                        onClick={() => setWebSearch((v) => !v)}
                        aria-pressed={webSearch}
                        title={webSearch ? 'إيقاف البحث في الإنترنت' : 'تفعيل البحث في الإنترنت' }
                        className={`inline-flex h-10 items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition-colors ${webSearch ? 'border-[#38BDF8]/50 bg-[#2563EB]/25 text-[#7DD3FC]' : 'border-white/12 bg-white/[0.04] text-[var(--text-muted)] hover:bg-white/[0.08]'}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${webSearch ? 'animate-pulse bg-[#38BDF8]' : 'bg-gray-500'}`} />
                        <Icon icon={Globe} className="h-4 w-4" /> بحث الويب
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const next = !agentTeam;
                          setAgentTeam(next);
                          if (next) {
                            setTutorMode(false);
                            setTutorOpen(false);
                          }
                          setAgentTeamOpen(next);
                        }}
                        aria-pressed={agentTeam}
                        title={agentTeam ? 'إيقاف وضع فريق الوكلاء' : 'تفعيل فريق الوكلاء الذكي'}
                        className={`inline-flex h-10 items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition-colors ${agentTeam ? 'border-[#FBBF24]/50 bg-[#FBBF24]/20 text-[#FCD34D]' : 'border-white/12 bg-white/[0.04] text-[var(--text-muted)] hover:bg-white/[0.08]'}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${agentTeam ? 'animate-pulse bg-[#FBBF24]' : 'bg-gray-500'}`} />
                        <VeloxIcon icon={UserCircle} className="h-4 w-4" /> فريق الوكلاء
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const next = !tutorMode;
                          setTutorMode(next);
                          if (next) {
                            setAgentTeam(false);
                            setAgentTeamOpen(false);
                          }
                          setTutorOpen(next);
                        }}
                        aria-pressed={tutorMode}
                        title={tutorMode ? 'إيقاف وضع المدرس الذكي التفاعلي' : 'تفعيل المدرس الذكي التفاعلي'}
                        className={`inline-flex h-10 items-center gap-1.5 rounded-full border px-3 text-[12px] font-medium transition-colors ${tutorMode ? 'border-[#38BDF8]/50 bg-[#2563EB]/20 text-[#7DD3FC]' : 'border-white/12 bg-white/[0.04] text-[var(--text-muted)] hover:bg-white/[0.08]'}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${tutorMode ? 'animate-pulse bg-[#38BDF8]' : 'bg-gray-500'}`} />
                        <VeloxIcon icon={GraduationCap} className="h-4 w-4" /> المدرس الذكي
                      </button>
                    </>
                  )}
                  <button
                    onClick={() => setPromptLibOpen(true)}
                    title="مكتبة القوالب والبرومبتات"
                    className="tool-capsule h-10 w-10 shrink-0 bg-cyan-500/15 text-cyan-300 shadow-[0_0_14px_rgba(34,211,238,0.22)] transition-colors hover:bg-cyan-500/25"
                  >
                    <Icon icon={BookOpen} weight="fill" className="h-[22px] w-[22px]" />
                  </button>
                  <button
                    onClick={() => setImageMode((v) => !v)}
                    title={imageMode ? 'وضع إنشاء الصور مفعّل' : 'تبديل إنشاء صورة'}
                    className={`tool-capsule h-10 w-10 shrink-0 text-violet-300 shadow-[0_0_16px_rgba(167,139,250,0.35)] transition-colors ${
                      imageMode ? 'bg-violet-500/35' : 'bg-violet-500/15 hover:bg-violet-500/25'
                    }`}
                  >
                    <DuotoneImage className="h-[22px] w-[22px]" />
                  </button>
                  <button
                    onClick={enhanceInputPrompt}
                    disabled={enhancing || !input.trim()}
                    title={enhancing ? 'جارٍ تحسين البرومبت...' : 'تحسين البرومبت بالذكاء الاصطناعي'}
                    className={`tool-capsule h-10 w-10 shrink-0 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                      enhancing ? 'animate-pulse bg-amber-500/30 text-amber-300 shadow-[0_0_16px_rgba(245,158,11,0.4)]' : 'bg-amber-500/15 text-amber-300 shadow-[0_0_14px_rgba(245,158,11,0.22)] hover:bg-amber-500/25'
                    }`}
                  >
                    <Icon icon={Sparkle} weight="fill" className="h-[22px] w-[22px]" />
                  </button>
                </div>
                <div className="ms-auto flex items-center gap-1.5">
                  <button
                    onClick={toggleDictation}
                    title={dictating ? 'إيقاف الإملاء الصوتي' : 'إملاء صوتي'}
                    className={`tool-capsule h-10 w-10 shrink-0 transition-colors ${dictating ? 'bg-red-500 text-white shadow-[0_0_18px_rgba(239,68,68,0.55)]' : 'border border-white/12 bg-white/[0.05] text-white hover:bg-white/[0.1]'}`}
                  >
                    {dictating ? <Icon icon={Square} weight="fill" className="h-5 w-5" /> : <DuotoneMic className="h-[22px] w-[22px]" />}
                  </button>
                  <button
                    onClick={() => { stopSpeaking(); setSpeakingId(null); setLiveOpen(true); }}
                    title="محادثة صوتية مباشرة"
                    className="tool-capsule h-10 w-10 shrink-0 bg-[#2563EB] text-white shadow-[0_0_20px_rgba(37,99,235,0.65)] transition-all hover:bg-[#3B82F6]"
                  >
                    <Icon icon={PhoneCall} weight="fill" className="h-[22px] w-[22px]" />
                  </button>
                  {revealingId ? (
                    <button
                      onClick={stopReveal}
                      title="إيقاف العرض"
                      className="tool-capsule h-10 w-10 shrink-0 bg-red-600 text-white shadow-[0_0_18px_rgba(239,68,68,0.5)] transition-colors hover:bg-red-500"
                    >
                      <Icon icon={Square} weight="fill" className="h-5 w-5" />
                    </button>
                  ) : isLoading ? (
                    <button
                      onClick={stopGeneration}
                      title="إيقاف التوليد (Stop generation)"
                      className="tool-capsule h-10 w-10 shrink-0 bg-red-600 text-white shadow-[0_0_18px_rgba(239,68,68,0.5)] transition-colors hover:bg-red-500"
                    >
                      <Icon icon={Square} weight="fill" className="h-5 w-5" />
                    </button>
                  ) : (
                    <button
                      onClick={handleSend}
                      disabled={isLoading || attachmentBusy || (!input.trim() && !attachment)}
                      title="إرسال"
                      className="tool-capsule h-11 w-11 shrink-0 bg-gradient-to-br from-[#2563EB] to-[#3B82F6] text-white shadow-[0_0_22px_rgba(37,99,235,0.65)] transition-all hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-30"
                    >
                      <DuotoneSend className="h-[22px] w-[22px]" />
                    </button>
                  )}
                </div>
              </div>
            </div>
            <p className="mt-2 text-center text-[11px] text-[var(--text-dim)]">Velox AI قد يرتكب أخطاء. تحقّق من المعلومات المهمة.</p>
          </div>
        </footer>
      </div>

      {showLogoutConfirm && currentUser && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" onClick={() => setShowLogoutConfirm(false)}>
          <div className="glass-card glass-modal-dark w-full max-w-sm rounded-[24px] p-6 text-center shadow-2xl" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="تأكيد تسجيل الخروج">
            <div className="flex justify-center"><VeloxLogo size={48} /></div>
            <h2 className="mt-3 text-base font-bold text-[var(--text-strong)]">تسجيل الخروج</h2>
            <p className="mt-1.5 text-sm leading-relaxed text-[var(--text-muted)]">هل أنت متأكد أنك تريد تسجيل الخروج؟</p>
            <div className="mt-5 flex gap-2">
              <button onClick={() => setShowLogoutConfirm(false)} className="flex-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-elev)] px-4 py-2.5 text-sm text-[var(--text-main)] transition-colors hover:bg-[var(--hover-tint)]">إلغاء</button>
              <button onClick={handleSignOut} className="flex-1 rounded-full bg-gradient-to-l from-[#2563EB] to-[#4F46E5] px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-[#2563EB]/30 transition-all hover:brightness-110">تأكيد تسجيل الخروج</button>
            </div>
          </div>
        </div>
      )}
      {galleryOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 md:p-6" onClick={() => setGalleryOpen(false)}>
          <div
            className="flex max-h-[88vh] w-full max-w-3xl flex-col rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-color)] px-4 py-3">
              <h2 className="inline-flex items-center gap-2 text-base font-bold">
                <Icon icon={ImageIcon} className="h-4 w-4 text-[#38BDF8]" />
                معرض صوري <span className="text-xs font-normal text-[var(--text-dim)]">({galleryImages.length})</span>
              </h2>
              <button onClick={() => setGalleryOpen(false)} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
                <Icon icon={X} className="h-4 w-4" />
              </button>
            </div>
            <div className="overflow-y-auto p-3 md:p-4">
              {galleryImages.length === 0 ? (
                <p className="py-16 text-center text-sm text-[var(--text-dim)]">لم تولّد أي صورة بعد — فعّل وضع الصور واطلب صورة من محادثاتك.</p>
              ) : (
                <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
                  {galleryImages.map((img) => (
                    <div key={img.id} className="msg-bubble-dark overflow-hidden rounded-2xl">
                      <img src={img.src} alt={img.prompt} loading="lazy" className="block h-36 w-full object-cover" />
                      <div className="space-y-1.5 p-2">
                        <p dir="ltr" title={img.prompt} className="line-clamp-2 text-[10px] leading-relaxed text-[var(--text-muted)]">{img.prompt}</p>
                        <p className="truncate text-[10px] text-[var(--text-dim)]">{img.sessionTitle}</p>
                        <div className="flex gap-1">
                          <button
                            onClick={() => void downloadImage(img.src, `velox-gallery-${img.id}`)}
                            className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-[var(--inverse-bg)] py-1 text-[10px] font-semibold text-[var(--inverse-text)] transition-colors hover:opacity-90"
                          >
                            <Icon icon={DownloadSimple} className="h-4 w-4" /> تحميل
                          </button>
                          <button
                            onClick={() => void copyPrompt(img.prompt, img.id)}
                            className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-[var(--bg-elev)] py-1 text-[10px] text-[var(--text-soft)] transition-colors hover:bg-[var(--bg-hover)]"
                          >
                            {copiedId === img.id ? (
                              <>
                                <Icon icon={Check} className="h-4 w-4" /> تم النسخ
                              </>
                            ) : (
                              <>
                                <Icon icon={Copy} className="h-4 w-4" /> البرومبت
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {agentTeamOpen && (
        <Suspense fallback={null}>
          <AgentTeamCard
            sections={agentTeamSections}
            open={agentTeamOpen}
            onClose={() => setAgentTeamOpen(false)}
          />
        </Suspense>
      )}

      {tutorOpen && (
        <Suspense fallback={null}>
          <TutorInteractiveCard
            flashcards={tutorFlashcards}
            quiz={tutorQuiz}
            open={tutorOpen}
            onClose={() => setTutorOpen(false)}
          />
        </Suspense>
      )}

      {tasksOpen && <ScheduledTasksModal onClose={() => setTasksOpen(false)} />}

      {settingsOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: 10, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.22, ease: 'easeOut' }}
            className="glass-card max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto rounded-[24px] p-5 text-sm text-[var(--text-main)]"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-color)] pb-2">
              <h2 className="inline-flex items-center gap-2 text-base font-bold text-[var(--text-strong)]">
                <Icon icon={Gear} className="h-4 w-4" /> الإعدادات والأمان
              </h2>
              <button onClick={() => setSettingsOpen(false)} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
                <Icon icon={X} className="h-4 w-4" />
              </button>
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">مظهر التطبيق:</label>
              <div className="grid grid-cols-3 gap-1.5">
                {THEMES.map((theme) => {
                  const ThemeIcon = theme.icon;
                  const active = currentUser.settings.theme === theme.id;
                  return (
                    <button
                      key={theme.id}
                      type="button"
                      onClick={() => setThemeMode(theme.id)}
                      aria-pressed={active}
                      className={`flex flex-col items-center gap-1 rounded-xl border px-2 py-2.5 text-center transition-colors ${
                        active
                          ? 'border-[#38BDF8]/60 bg-[#38BDF8]/10 text-[#0284C7] dark:text-[#7DD3FC]'
                          : 'border-[var(--border-color)] bg-[var(--bg-elev)] text-[var(--text-muted)] hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]'
                      }`}
                    >
                      <Icon icon={ThemeIcon} className="h-4 w-4" />
                      <span className="text-[10px] font-medium leading-tight">{theme.label}</span>
                      <span className="text-[9px] leading-tight opacity-60">{theme.hint}</span>
                    </button>
                  );
                })}
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">التعليمات المخصصة:</label>
              <textarea
                rows={2}
                value={currentUser.settings.customInstructions}
                onChange={(e) => updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, customInstructions: e.target.value } }))}
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-xs text-[var(--text-main)] focus:outline-none"
              />
            </div>
            <div className="space-y-2 border-t border-[var(--border-color)] pt-3">
              <h3 className="text-xs font-bold text-[var(--text-strong)]">مفاتيح الذكاء الاصطناعي الخاصة (اختياري)</h3>
              <p className="text-[10px] text-[var(--text-muted)]">ضع مفتاحك المجاني الخاص من أي منصة (Gemini/Mistral/Groq/Cerebras) للعمل بلا قيود وبلا استهلاك حصة الخادم. تُحفظ محلياً في متصفحك فقط.</p>
              {['gemini','mistral','groq','cerebras'].map((prov)=>(
                <input key={prov} type="password" placeholder={prov.toUpperCase()+' API KEY'} defaultValue={localStorage.getItem('velox_user_'+prov+'_key')||''}
                  onBlur={(e)=>{const v=e.target.value.trim(); if(v) localStorage.setItem('velox_user_'+prov+'_key',v); else localStorage.removeItem('velox_user_'+prov+'_key');}}
                  className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-xs text-[var(--text-main)] focus:outline-none" />
              ))}
              <div className="flex gap-1">
                <button onClick={()=>{['gemini','mistral','groq','cerebras'].forEach(p=>{const el=document.querySelector('input[placeholder="'+p.toUpperCase()+' API KEY"]') as HTMLInputElement; if(el&&el.value.trim()) localStorage.setItem('velox_user_'+p+'_key',el.value.trim());});}} className="flex-1 rounded-lg bg-[#2563EB] py-1 text-xs text-white hover:bg-[#1D4ED8]">حفظ</button>
                <button onClick={()=>{['gemini','mistral','groq','cerebras'].forEach(p=>localStorage.removeItem('velox_user_'+p+'_key')); window.location.reload();}} className="rounded-lg bg-red-600/30 px-2 py-1 text-xs text-red-500 dark:text-red-300 hover:bg-red-600/40">مسح الكل</button>
              </div>
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-muted)]">رمز قفل PIN (مشفّر PBKDF2-SHA-512):</label>
              <input
                type="password"
                maxLength={6}
                inputMode="numeric"
                value={pinDraft}
                onChange={(e) => setPinDraft(e.target.value)}
                placeholder={currentUser.settings.pinCode ? 'مضبوط ✓ — أدخل رقماً جديداً' : 'اختياري'}
                className="mb-1 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-xs text-[var(--text-main)] focus:outline-none"
              />
              <div className="flex gap-1">
                <button onClick={savePinDraft} className="flex-1 rounded-lg bg-[#2563EB] py-1 text-xs text-white hover:bg-[#1D4ED8]">حفظ الرمز</button>
                {currentUser.settings.pinCode && (
                  <button
                    onClick={async () => {
                      updateCurrentUser((u) => ({ ...u, settings: { ...u.settings, pinCode: '' } }));
                      setIsUnlocked(true);
                      setPinInput('');
                      setVaultPin('');
                      vaultPinRef.current = '';
                      writeVaultMeta({ pinRequired: false });
                      if (sessionCache) await writeStoredSession(sessionCache, '');
                    }}
                    className="rounded-lg bg-red-600/30 px-2 py-1 text-xs text-red-500 dark:text-red-300 hover:bg-red-600/40"
                  >
                    إزالة
                  </button>
                )}
              </div>
            </div>
            <button
              onClick={() => setPrivacyOpen(true)}
              className="flex w-full items-center gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] px-3 py-2.5 text-right text-xs text-[var(--text-main)] transition-colors hover:bg-[var(--hover-tint)]"
            >
              <Icon icon={ShieldCheck} className="h-4 w-4 shrink-0 text-[#38BDF8]" />
              <span className="flex-1">
                <span className="block font-semibold">سياسة الخصوصية والأمان</span>
                <span className="block text-[10px] text-[var(--text-muted)]">كيف نحمي محادثاتك وبياناتك</span>
              </span>
            </button>
            <button
              onClick={() => setGuardianOpen(true)}
              className="flex w-full items-center gap-2 rounded-xl border border-[#38BDF8]/40 bg-[#38BDF8]/10 px-3 py-2.5 text-right text-xs text-[var(--text-main)] transition-colors hover:bg-[#38BDF8]/20"
            >
              <Icon icon="shieldAlert" className="h-4 w-4 shrink-0 text-[#38BDF8]" />
              <span className="flex-1">
                <span className="block font-semibold">🛡️ مراقب التطبيق الذكي</span>
                <span className="block text-[10px] text-[var(--text-muted)]">حالة النظام، سجل الأعطال، والإصلاح التلقائي</span>
              </span>
            </button>
            <div className="flex gap-2 border-t border-[var(--border-color)] pt-2">
              <button
                onClick={() => {
                  const a = document.createElement('a');
                  a.href = URL.createObjectURL(new Blob([JSON.stringify(currentUser)]));
                  a.download = 'velox-backup.json';
                  a.click();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600/20 px-3 py-1.5 text-xs text-blue-600 dark:text-blue-300 hover:bg-blue-600/30"
              >
                <Icon icon={DownloadSimple} className="h-4.5 w-4.5" /> تصدير نسخة
              </button>
              <button
                onClick={() => { if (confirm('حذف كل السجل؟')) { setActiveSessionId(null); updateCurrentUser((u) => ({ ...u, sessions: [] })); } }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600/20 px-3 py-1.5 text-xs text-red-500 dark:text-red-300 hover:bg-red-600/30"
              >
                <Icon icon={Trash} className="h-4.5 w-4.5" /> حذف السجل
              </button>
              <button onClick={() => setSettingsOpen(false)} className="mr-auto rounded-lg bg-[#2563EB] px-4 py-1.5 text-xs text-white hover:bg-[#1D4ED8]">تم</button>
            </div>
            <div className="border-t border-[var(--border-color)] pt-3">
              <label className="mb-1 block text-xs font-semibold text-[var(--text-strong)]">
                <Icon icon={Envelope} className="inline h-3.5 w-3.5" /> البريد الخارجي (اختياري)
              </label>
              <p className="mb-2 text-[10px] text-[var(--text-muted)]">
                {externalEmail
                  ? <>البريد المرتبط: <span className="text-[#0284C7] dark:text-[#7DD3FC]">{externalEmail}</span> {emailVerifiedAt && <span className="opacity-60">(موثّق)</span>}</>
                  : 'لم تربط بريداً خارجياً بعد. الربط يتيح استعادة كلمة المرور وحذف الحساب بدون تسجيل الدخول.'}
                {pendingEmail && <span className="block text-amber-500">بانتظار التوثيق: {pendingEmail}</span>}
              </p>
              <input
                type="email"
                value={emailLinkInput}
                onChange={(e) => setEmailLinkInput(e.target.value)}
                placeholder="بريدك الخارجي (مثل: user@gmail.com)"
                dir="ltr"
                className="mb-1 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-xs text-[var(--text-main)] focus:outline-none"
              />
              <input
                type="password"
                value={emailLinkPassword}
                onChange={(e) => setEmailLinkPassword(e.target.value)}
                placeholder="كلمة المرور الحالية للتأكيد"
                autoComplete="current-password"
                className="mb-1 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-xs text-[var(--text-main)] focus:outline-none"
              />
              {emailLinkMsg && <p className={`mb-1 text-[10px] ${emailLinkOk ? 'text-[#38BDF8]' : 'text-red-500'}`}>{emailLinkMsg}</p>}
              <button
                disabled={emailLinkBusy}
                onClick={async () => {
                  if (!emailLinkInput.trim() || !emailLinkPassword) { setEmailLinkMsg('أدخل البريد وكلمة المرور.'); setEmailLinkOk(false); return; }
                  if (!authAccessToken) { setEmailLinkMsg('انتهت الجلسة. سجّل الدخول من جديد.'); setEmailLinkOk(false); return; }
                  setEmailLinkBusy(true); setEmailLinkMsg('');
                  try {
                    const action = externalEmail ? 'change_email' : 'link_email';
                    const res = await fetch(apiUrl('/api/profile'), {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authAccessToken}` },
                      body: JSON.stringify({ action, email: emailLinkInput.trim().toLowerCase(), password: emailLinkPassword }),
                    });
                    const data = await res.json().catch(() => ({}));
                    if (res.ok && data.ok) {
                      setPendingEmail(emailLinkInput.trim().toLowerCase());
                      setEmailLinkMsg('تم إرسال رمز التحقق إلى البريد الجديد. تحقق من صندوق الوارد.');
                      setEmailLinkOk(true);
                      setEmailLinkInput(''); setEmailLinkPassword('');
                    } else {
                      setEmailLinkMsg(data.error || 'تعذّر إرسال رمز التحقق.'); setEmailLinkOk(false);
                    }
                  } catch { setEmailLinkMsg('تعذّر الاتصال بالخادم.'); setEmailLinkOk(false); }
                  setEmailLinkBusy(false);
                }}
                className="w-full rounded-lg bg-[#2563EB] py-1.5 text-xs text-white hover:bg-[#1D4ED8] disabled:opacity-50"
              >
                {emailLinkBusy ? 'جارٍ الإرسال...' : externalEmail ? 'تغيير البريد' : 'ربط البريد'}
              </button>
            </div>
            <div className="border-t border-red-500/30 pt-3">
              <button
                onClick={() => setDeleteAccountOpen(true)}
                className="flex w-full items-center gap-2 rounded-xl border border-red-500/40 bg-red-600/10 px-3 py-2.5 text-right text-xs text-red-600 transition-colors hover:bg-red-600/20 dark:text-red-300"
              >
                <Icon icon={Trash} className="h-4 w-4 shrink-0" />
                <span className="flex-1">
                  <span className="block font-semibold">حذف الحساب نهائياً</span>
                  <span className="block text-[10px] opacity-70">يحذف حسابك وكل بياناتك المرتبطة ولا يمكن التراجع عنه</span>
                </span>
              </button>
            </div>
          </motion.div>
        </div>
      )}

      {deleteAccountOpen && (
        <DeleteAccountModal
          onClose={() => setDeleteAccountOpen(false)}
          onDelete={handleDeleteAccount}
        />
      )}

      {guardianOpen && (
        <GuardianModal
          authAccessToken={authAccessToken}
          onClose={() => setGuardianOpen(false)}
          reduceMotion={reduceMotion}
        />
      )}

      {privacyOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4">
          <div className="max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)] p-5 text-sm text-[var(--text-main)]">
            <div className="flex items-center justify-between border-b border-[var(--border-color)] pb-2">
              <h2 className="inline-flex items-center gap-2 text-base font-bold text-[var(--text-strong)]">
                <Icon icon={ShieldCheck} className="h-4 w-4 text-[#38BDF8]" /> سياسة الخصوصية والأمان
              </h2>
              <button onClick={() => setPrivacyOpen(false)} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
                <Icon icon={X} className="h-4 w-4" />
              </button>
            </div>
            <p className="text-xs leading-relaxed text-[var(--text-muted)]">
              خصوصيتك وأمان بياناتك هما أولويتنا القصوى في Velox AI. توضح هذه السياسة كيف نتعامل مع محادثاتك ومعلوماتك.
            </p>
            <div className="space-y-2.5 text-xs leading-relaxed">
              <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] p-3">
                <p className="mb-1 inline-flex items-center gap-1.5 font-semibold text-[var(--text-strong)]">
                  <Icon icon={Lock} className="h-3.5 w-3.5 text-[#38BDF8]" /> تشفير كامل أثناء النقل (HTTPS)
                </p>
                <p className="text-[var(--text-muted)]">
                  تُنقل جميع محادثاتك ورسائلك عبر اتصال مشفّر بـ HTTPS (TLS)، ولا يسمح التطبيق بأي اتصال HTTP غير مشفّر، ما يحمي بياناتك من التنصّت أو الاعتراض.
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] p-3">
                <p className="mb-1 inline-flex items-center gap-1.5 font-semibold text-[var(--text-strong)]">
                  <Icon icon={User} className="h-3.5 w-3.5 text-[#38BDF8]" /> مصادقة سحابية معزولة لكل مستخدم
                </p>
                <p className="text-[var(--text-muted)]">
                  يتم تسجيل الدخول عبر مصادقة سحابية آمنة، وبيانات كل حساب معزولة تماماً عن بقية المستخدمين، ولا يمكن لأي مستخدم آخر الوصول إلى محادثاتك أو إعداداتك.
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] p-3">
                <p className="mb-1 inline-flex items-center gap-1.5 font-semibold text-[var(--text-strong)]">
                  <Icon icon={ShieldCheck} className="h-3.5 w-3.5 text-[#38BDF8]" /> لا بيع ولا إعلانات — ومعالجات تقنية موضحة
                </p>
                <p className="text-[var(--text-muted)]">
                  لا نبيع بياناتك ولا نستخدمها للإعلانات ولا نشاركها لأغراض تسويقية. لتقديم الخدمة فقط، تُرسل محادثاتك ومستنداتك وصورك إلى معالجات تقنية: Google Gemini للردود، وCloudflare لتوليد الصور، وPollinations كبديل احتياطي عند تعثّر الأساسي، وSupabase للمصادقة والتخزين، وVercel للاستضافة. عند تفعيل بحث الويب تُرسل استعلامات البحث فقط إلى DuckDuckGo وWikipedia وOpen-Meteo، وإذا ضبطت Webhook تُرسل نتيجة المهمة إلى رابطك أنت.
                </p>
              </div>
              <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev)] p-3">
                <p className="mb-1 inline-flex items-center gap-1.5 font-semibold text-[var(--text-strong)]">
                  <Icon icon={Lock} className="h-3.5 w-3.5 text-[#38BDF8]" /> حفظ محلي وسحابي — وحذف بيدك
                </p>
                <p className="text-[var(--text-muted)]">
                  تُحفظ محادثاتك محلياً في قبو مشفّر على جهازك، وتُزامَن سحابياً (بدون الصور الكبيرة) للوصول إليها من أجهزتك الأخرى. يمكنك حذف السجل محلياً من الإعدادات، أو حذف حسابك وكل بياناته المرتبطة نهائياً من «حذف الحساب نهائياً» هنا أو من صفحة حذف الحساب العامة. السياسة الكاملة: ‏<a href="/privacy" className="text-[#0284C7] underline dark:text-[#7DD3FC]">‏/privacy</a>‏.
                </p>
              </div>
            </div>
            <p className="text-[10px] leading-relaxed text-[var(--text-muted)]">
              تُحفظ محادثاتك محلياً مشفّرة، وتُزامَن نصوصها سحابياً لراحتك، ويمكنك حذف سجلها أو حسابك بالكامل في أي وقت من هذا القسم. باستخدامك التطبيق فإنك توافق على هذه السياسة.
            </p>
            <div className="flex justify-end border-t border-[var(--border-color)] pt-2">
              <button onClick={() => setPrivacyOpen(false)} className="rounded-lg bg-[#2563EB] px-4 py-1.5 text-xs text-white hover:bg-[#1D4ED8]">فهمت</button>
            </div>
          </div>
        </div>
      )}

      {reportTarget && (
        <ReportContentModal
          message={reportTarget}
          onClose={() => setReportTarget(null)}
          onSubmit={async (reason, details) => {
            await submitContentReport(reportTarget.id, reason, details);
            setReportedIds((prev) => new Set(prev).add(reportTarget.id));
          }}
        />
      )}

      {authOpen && currentUser && (
        <AuthPromptModal
          notice={authPromptNotice || AUTH_REQUIRED_MESSAGE}
          name={nameInput}
          pass={passInput}
          busy={authBusy}
          error={authError}
          googleBusy={googleBusy}
          lockRemaining={loginLockRemaining}
          onNameChange={setNameInput}
          onPassChange={setPassInput}
          onSubmit={handleAuth}
          onGoogle={() => void handleGoogleSignIn()}
          onSwitchToRegister={() => {
            setAuthOpen(false);
            setAuthMode('register');
          }}
          onClose={() => setAuthOpen(false)}
        />
      )}

      {promptLibOpen && (
        <PromptLibraryModal
          onClose={() => setPromptLibOpen(false)}
          onPick={(prompt) => {
            setInput((prev) => (prev.trim() ? `${prev.trim()}\n\n${prompt}` : prompt));
            setPromptLibOpen(false);
            requestAnimationFrame(() => textareaRef.current?.focus());
          }}
        />
      )}

      {liveOpen && (
        <LiveVoiceModal onClose={() => setLiveOpen(false)} onSend={(text) => sendMessage(text, null)} />
      )}

      {taskAlerts.length > 0 && (
        <div className="fixed top-4 left-1/2 z-[70] w-full max-w-lg -translate-x-1/2 space-y-2 px-4">
          {taskAlerts.map((alert) => (
            <div
              key={alert.id}
              className={`rounded-2xl border-2 p-4 shadow-2xl backdrop-blur-md ${
                alert.status === 'completed'
                  ? 'border-[#38BDF8]/50 bg-[#0B1220] text-[#E0F2FE]'
                  : 'border-red-400/50 bg-red-900/90 text-red-100'
              }`}
            >
              <div className="flex items-start gap-3 velox-msg-in">
                <div className={`mt-0.5 shrink-0 rounded-full p-1.5 ${
                  alert.status === 'completed' ? 'bg-[#2563EB]/25' : 'bg-red-500/20'
                }`}>
                  {alert.status === 'completed' ? (
                    <Icon icon={CheckCircle} className="h-5 w-5 text-[#38BDF8]" />
                  ) : (
                    <Icon icon={XCircle} className="h-5 w-5 text-red-400" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-bold">{alert.title}</p>
                  <p className={`mt-0.5 text-xs font-medium ${
                    alert.status === 'completed' ? 'text-[#7DD3FC]' : 'text-red-300'
                  }`}>
                    {alert.status === 'completed' ? 'اكتملت المهمة بنجاح' : 'فشل تنفيذ المهمة'}
                  </p>
                  {alert.result && (
                    <p className="mt-2 max-h-16 overflow-hidden whitespace-pre-wrap break-words text-[11px] leading-4 opacity-70">
                      {alert.result.slice(0, 300)}
                    </p>
                  )}
                </div>
                <button
                  onClick={() => setTaskAlerts((prev) => prev.filter((a) => a.id !== alert.id))}
                  className="shrink-0 rounded p-1 opacity-60 hover:opacity-100"
                >
                  <Icon icon={X} className="h-4 w-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {saveError && (
        <div className="fixed bottom-4 left-1/2 z-[70] w-full max-w-lg -translate-x-1/2 px-4">
          <div className="flex items-center gap-2 rounded-xl border border-red-400/50 bg-red-900/90 p-3 text-xs text-red-100 backdrop-blur-md">
            <Icon icon={XCircle} className="h-4 w-4 shrink-0" />
            <span className="flex-1">{saveError}</span>
            <button onClick={() => setSaveError('')} className="shrink-0 rounded p-0.5 opacity-60 hover:opacity-100">
              <Icon icon={X} className="h-4.5 w-4.5" />
            </button>
          </div>
        </div>
      )}


    </div>
  );
}

function DeleteAccountModal({
  onClose,
  onDelete,
}: {
  onClose: () => void;
  onDelete: (password: string) => Promise<void>;
}) {
  const [password, setPassword] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleDelete = async () => {
    if (busy) return;
    if (confirmText.trim() !== 'DELETE') {
      setError('اكتب DELETE كما هي للتأكيد.');
      return;
    }
    if (!confirm('حذف الحساب نهائياً؟ لا يمكن التراجع وستُمحى كل محادثاتك وبياناتك.')) return;
    setBusy(true);
    setError('');
    try {
      await onDelete(password);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'تعذّر حذف الحساب الآن. أعد المحاولة.');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[65] flex items-center justify-center bg-black/60 p-4">
      <div className="max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto rounded-2xl border border-red-500/40 bg-[var(--bg-panel)] p-5 text-sm text-[var(--text-main)]">
        <div className="flex items-center justify-between border-b border-[var(--border-color)] pb-2">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-red-500">
            <Icon icon={Trash} className="h-4 w-4" /> حذف الحساب نهائياً
          </h2>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon={X} className="h-4 w-4" />
          </button>
        </div>
        <p className="text-xs leading-relaxed text-[var(--text-muted)]">
          سيُحذف حسابك وجميع بياناته المرتبطة (المحادثات السحابية، المهام، الاشتراكات، البلاغات) نهائياً من الخادم ومن هذا الجهاز. لا يمكن استرجاع الحساب بعد الحذف.
        </p>
        <div>
          <label className="mb-1 block text-xs text-[var(--text-muted)]">أعد إدخال كلمة المرور للتأكيد:</label>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-xs text-[var(--text-main)] focus:outline-none"
          />
        </div>
        <div>
          <label className="mb-1 block text-xs text-[var(--text-muted)]">اكتب DELETE للتأكيد:</label>
          <input
            type="text"
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder="DELETE"
            dir="ltr"
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-left text-xs text-[var(--text-main)] focus:outline-none"
          />
        </div>
        {error && <p className="text-xs text-red-500 dark:text-red-300">{error}</p>}
        <div className="flex justify-end gap-2 border-t border-[var(--border-color)] pt-2">
          <button onClick={onClose} disabled={busy} className="rounded-lg bg-[var(--bg-elev)] px-3 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-main)]">إلغاء</button>
          <button
            onClick={() => void handleDelete()}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
          >
            {busy && <Icon icon={CircleNotch} className="h-3.5 w-3.5 animate-spin" />} حذف نهائي
          </button>
        </div>
      </div>
    </div>
  );
}

const REPORT_REASONS: Array<{ id: string; label: string }> = [
  { id: 'offensive', label: 'محتوى مسيء أو فظ' },
  { id: 'hateful', label: 'كراهية أو تمييز' },
  { id: 'sexual', label: 'محتوى جنسي غير لائق' },
  { id: 'violent', label: 'عنف أو محتوى صادم' },
  { id: 'misinformation', label: 'معلومات مضللة' },
  { id: 'spam', label: 'محتوى مزعج أو دعائي' },
  { id: 'privacy', label: 'ينتهك الخصوصية' },
  { id: 'copyright', label: 'حقوق نشر' },
  { id: 'other', label: 'سبب آخر' },
];

function ReportContentModal({
  message,
  onClose,
  onSubmit,
}: {
  message: Message;
  onClose: () => void;
  onSubmit: (reason: string, details: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('offensive');
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const handleSubmit = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit(reason, details.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'تعذّر إرسال البلاغ الآن. أعد المحاولة.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[65] flex items-center justify-center bg-black/60 p-4">
      <div className="max-h-[90vh] w-full max-w-md space-y-3 overflow-y-auto rounded-2xl border border-[var(--border-color)] bg-[var(--bg-panel)] p-5 text-sm text-[var(--text-main)]">
        <div className="flex items-center justify-between border-b border-[var(--border-color)] pb-2">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-[var(--text-strong)]">
            <Icon icon={Flag} className="h-4 w-4 text-red-500" /> إبلاغ عن محتوى مسيء
          </h2>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon={X} className="h-4 w-4" />
          </button>
        </div>
        <p className="text-xs leading-relaxed text-[var(--text-muted)]">
          سيراجع فريقنا هذا المحتوى المولّد ويتخذ الإجراء المناسب. لا حاجة لذكر اسمك.
        </p>
        <div>
          <label className="mb-1 block text-xs text-[var(--text-muted)]">سبب البلاغ:</label>
          <div className="grid grid-cols-2 gap-1.5">
            {REPORT_REASONS.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => setReason(r.id)}
                aria-pressed={reason === r.id}
                className={`rounded-lg border px-2.5 py-1.5 text-right text-[11px] transition-colors ${
                  reason === r.id
                    ? 'border-red-500/50 bg-red-500/15 text-red-600 dark:text-red-300'
                    : 'border-[var(--border-color)] bg-[var(--bg-elev)] text-[var(--text-muted)] hover:bg-[var(--hover-tint)] hover:text-[var(--text-main)]'
                }`}
              >
                {r.label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="mb-1 block text-xs text-[var(--text-muted)]">تفاصيل إضافية (اختياري):</label>
          <textarea
            rows={3}
            value={details}
            onChange={(e) => setDetails(e.target.value.slice(0, 1000))}
            placeholder="اشرح باختصار لماذا هذا المحتوى مسيء…"
            className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-elev)] p-2 text-xs text-[var(--text-main)] focus:outline-none"
          />
        </div>
        {error && <p className="text-xs text-red-500 dark:text-red-300">{error}</p>}
        <div className="flex justify-end gap-2 border-t border-[var(--border-color)] pt-2">
          <button onClick={onClose} className="rounded-lg bg-[var(--bg-elev)] px-3 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-main)]">إلغاء</button>
          <button
            onClick={() => void handleSubmit()}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
          >
            {busy && <Icon icon={CircleNotch} className="h-3.5 w-3.5 animate-spin" />} إرسال البلاغ
          </button>
        </div>
      </div>
    </div>
  );
}
