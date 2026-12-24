export function getSpeechRecognition(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

export function isSpeechSynthesisSupported(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && 'SpeechSynthesisUtterance' in window;
}

export function stripMarkdownForSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' — كود برمجي — ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_~>|#{}[\]]/g, ' ')
    .replace(/---+/g, ' ')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);
}

function isArabic(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

let activeUtterance: SpeechSynthesisUtterance | null = null;

export function stopSpeaking(): void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  activeUtterance = null;
  window.speechSynthesis.cancel();
}

export function speakText(
  text: string,
  handlers: { onEnd?: () => void; onError?: () => void } = {}
): boolean {
  if (!isSpeechSynthesisSupported()) return false;
  window.speechSynthesis.cancel();
  const clean = stripMarkdownForSpeech(text);
  if (!clean) return false;

  const utterance = new SpeechSynthesisUtterance(clean);
  const arabic = isArabic(clean);
  utterance.lang = arabic ? 'ar-SA' : 'en-US';
  utterance.rate = arabic ? 0.95 : 1;
  utterance.pitch = 1;

  const voices = window.speechSynthesis.getVoices();
  const preferred = arabic
    ? voices.find((v) => /ar/i.test(v.lang) && /google/i.test(v.name))
      || voices.find((v) => /ar/i.test(v.lang) && /microsoft/i.test(v.name))
      || voices.find((v) => /ar/i.test(v.lang))
    : voices.find((v) => v.lang?.toLowerCase().startsWith('en') && /google/i.test(v.name))
      || voices.find((v) => v.lang?.toLowerCase().startsWith('en'));
  if (preferred) utterance.voice = preferred;

  activeUtterance = utterance;
  let finished = false;
  const finish = (handler?: () => void) => {
    if (finished) return;
    finished = true;
    if (activeUtterance === utterance) activeUtterance = null;
    handler?.();
  };

  utterance.onend = () => finish(handlers.onEnd);
  utterance.onerror = () => finish(handlers.onError);
  window.speechSynthesis.speak(utterance);
  return true;
}
