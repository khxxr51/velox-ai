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
    .replace(/[*_~>|#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500);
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
  utterance.lang = 'ar-SA';
  utterance.rate = 1;
  utterance.pitch = 1;

  const arabicVoice = window.speechSynthesis.getVoices().find((voice) => voice.lang?.toLowerCase().startsWith('ar'));
  if (arabicVoice) utterance.voice = arabicVoice;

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
