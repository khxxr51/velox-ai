import React, { useEffect, useRef, useState } from 'react';
import { getSpeechRecognition, speakText, stopSpeaking } from './lib/speech';

interface LiveVoiceModalProps {
  onClose: () => void;
  onSend: (text: string) => Promise<string>;
}

type Phase = 'starting' | 'listening' | 'thinking' | 'speaking' | 'error';

const PHASE_LABEL: Record<Phase, string> = {
  starting: 'جارٍ التحضير...',
  listening: 'أنا أسمعك... تكلّم الآن',
  thinking: 'أفكّر في ردّي...',
  speaking: 'أتحدّث الآن...',
  error: 'حدث خطأ',
};

const PHASE_ICON: Record<Phase, string> = {
  starting: '⏳',
  listening: '🎙️',
  thinking: '🧠',
  speaking: '🔊',
  error: '⚠️',
};

export function LiveVoiceModal({ onClose, onSend }: LiveVoiceModalProps) {
  const [phase, setPhase] = useState<Phase>('starting');
  const [interim, setInterim] = useState('');
  const [lastUser, setLastUser] = useState('');
  const [lastBot, setLastBot] = useState('');
  const [errorText, setErrorText] = useState('');

  const recognitionRef = useRef<SpeechRecognition | null>(null);
  const stoppedRef = useRef(false);
  const sendingRef = useRef(false);
  const finalTextRef = useRef('');
  const restartTimerRef = useRef<number | null>(null);
  const onSendRef = useRef(onSend);
  onSendRef.current = onSend;

  function clearRestart() {
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
  }

  function scheduleListen(delay: number) {
    if (stoppedRef.current) return;
    clearRestart();
    restartTimerRef.current = window.setTimeout(() => {
      restartTimerRef.current = null;
      listen();
    }, delay);
  }

  function listen() {
    if (stoppedRef.current || sendingRef.current) return;
    clearRestart();

    const Recognition = getSpeechRecognition();
    if (!Recognition) {
      setPhase('error');
      setErrorText('متصفحك لا يدعم التعرّف على الصوت. جرّب Chrome أو Edge على الحاسوب.');
      return;
    }

    try {
      recognitionRef.current?.abort();
    } catch {
      // ignore aborted recognizer
    }

    const recognition = new Recognition();
    recognitionRef.current = recognition;
    recognition.lang = 'ar-SA';
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    finalTextRef.current = '';
    setInterim('');
    setErrorText('');
    setPhase('listening');

    recognition.onresult = (event) => {
      let finalPart = '';
      let interimPart = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (result.isFinal) finalPart += result[0].transcript;
        else interimPart += result[0].transcript;
      }
      if (finalPart.trim()) {
        finalTextRef.current = `${finalTextRef.current} ${finalPart}`.trim();
        setInterim(finalTextRef.current);
      } else if (interimPart.trim()) {
        setInterim(interimPart.trim());
      }
    };

    recognition.onerror = (event) => {
      if (stoppedRef.current) return;
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        stoppedRef.current = true;
        setPhase('error');
        setErrorText('تم رفض إذن الميكروفون. اسمح بالوصول للميكروفون ثم أعد فتح المكالمة.');
      }
    };

    recognition.onend = () => {
      if (stoppedRef.current || sendingRef.current) return;
      const text = finalTextRef.current.trim();
      if (text) {
        void converse(text);
        return;
      }
      scheduleListen(500);
    };

    try {
      recognition.start();
    } catch {
      scheduleListen(700);
    }
  }

  async function converse(text: string) {
    if (stoppedRef.current) return;
    sendingRef.current = true;
    setPhase('thinking');
    setLastUser(text);
    setLastBot('');
    setInterim('');

    let reply = '';
    try {
      reply = await onSendRef.current(text);
    } catch {
      reply = '';
    }
    sendingRef.current = false;
    if (stoppedRef.current) return;

    if (!reply.trim()) {
      setPhase('error');
      setErrorText('تعذّر الحصول على رد. تحقّق من الاتصال أو إعدادات المفتاح ثم تكلّم مجدداً.');
      scheduleListen(2500);
      return;
    }

    setLastBot(reply);
    setPhase('speaking');
    const started = speakText(reply, {
      onEnd: () => {
        if (!stoppedRef.current) scheduleListen(300);
      },
      onError: () => {
        if (!stoppedRef.current) scheduleListen(300);
      },
    });
    if (!started) scheduleListen(300);
  }

  function endCall() {
    stoppedRef.current = true;
    clearRestart();
    try {
      recognitionRef.current?.abort();
    } catch {
      // ignore
    }
    stopSpeaking();
    onClose();
  }

  useEffect(() => {
    listen();
    return () => {
      stoppedRef.current = true;
      clearRestart();
      try {
        recognitionRef.current?.abort();
      } catch {
        // ignore
      }
      stopSpeaking();
    };
  }, []);

  const isListening = phase === 'listening';
  const isThinking = phase === 'thinking';
  const isSpeaking = phase === 'speaking';
  const ringColor = isListening
    ? 'bg-emerald-500/25'
    : isThinking
      ? 'bg-sky-500/25'
      : isSpeaking
        ? 'bg-violet-500/25'
        : 'bg-white/10';

  return (
    <div dir="rtl" className="fixed inset-0 z-[60] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-3xl border border-white/10 bg-[#101318] p-6 text-center text-slate-100 shadow-2xl">
        <div className="mb-6 flex items-center justify-between">
          <h2 className="text-base font-bold">📞 محادثة صوتية مباشرة</h2>
          <span className="text-xs text-slate-400">Velox Voice</span>
        </div>

        <div className="relative mx-auto flex h-44 w-44 items-center justify-center">
          {(isListening || isSpeaking || isThinking) && (
            <>
              <span className={`absolute h-40 w-40 rounded-full ${ringColor} animate-ping`} />
              <span className={`absolute h-32 w-32 rounded-full ${ringColor} animate-pulse`} />
            </>
          )}
          <div
            className={`relative flex h-28 w-28 items-center justify-center rounded-full border text-4xl transition-colors duration-300 ${
              isListening
                ? 'border-emerald-400/60 bg-emerald-500/15'
                : isThinking
                  ? 'border-sky-400/60 bg-sky-500/15'
                  : isSpeaking
                    ? 'border-violet-400/60 bg-violet-500/15'
                    : 'border-white/15 bg-white/5'
            }`}
          >
            {PHASE_ICON[phase]}
          </div>
        </div>

        <p className="mt-4 text-sm font-medium text-slate-200">{PHASE_LABEL[phase]}</p>
        {interim && <p className="mt-1 min-h-[1.25rem] text-xs text-emerald-300/90">{interim}</p>}
        {errorText && <p className="mt-2 text-xs leading-relaxed text-amber-300">{errorText}</p>}

        <div className="mt-4 space-y-2 text-right">
          {lastUser && (
            <div className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs text-slate-300">
              <span className="ml-1 text-emerald-400">أنت:</span>
              {lastUser}
            </div>
          )}
          {lastBot && (
            <div className="max-h-28 overflow-y-auto rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2 text-xs leading-relaxed text-slate-300">
              <span className="ml-1 text-sky-400">Velox:</span>
              {lastBot}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={endCall}
          className="mt-6 w-full rounded-2xl bg-red-600 px-4 py-3 text-sm font-bold text-white transition-colors hover:bg-red-500"
        >
          إنهاء المكالمة
        </button>
      </div>
    </div>
  );
}
