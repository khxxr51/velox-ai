import React, { useState } from 'react';
import { VeloxIcon, VeloxIcons } from './VeloxIcon';
const Copy = VeloxIcons.Copy;
const Check = VeloxIcons.Check;
const XClose = VeloxIcons.X;
const StudyIcon = VeloxIcons.Study;

interface TutorFlashcard { q: string; a: string; }
interface TutorQuizQuestion { q: string; options: string[]; answerIndex: number; }

interface TutorInteractiveCardProps {
  flashcards: TutorFlashcard[];
  quiz: TutorQuizQuestion[];
  open: boolean;
  onClose: () => void;
}

const CARD_COLOR = 'border-[#38BDF8]/20 bg-[#38BDF8]/10';
const QUIZ_COLOR = 'border-[#A78BFA]/20 bg-[#A78BFA]/10';

function copyText(text: string) {
  return navigator.clipboard.writeText(text);
}

function TutorCardStage({ section, active }: { section: TutorFlashcard; active: boolean }) {
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);

  const handleCopy = async () => {
    await copyText(`س: ${section.q}\nج: ${section.a}`);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div key={section.q} className={`my-3 overflow-hidden rounded-xl border ${CARD_COLOR}`}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex items-center justify-between w-full px-4 py-3 text-left transition-colors hover:bg-white/[0.03]"
      >
        <div className="flex items-center gap-2">
          <div className="h-8 w-8 rounded-full flex items-center justify-center border border-[#38BDF8]/20 bg-white/[0.08] text-[#38BDF8]">
            <VeloxIcon icon={StudyIcon} className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-semibold text-[#38BDF8]">بطاقة مراجعة</div>
            <div className="text-[10px] text-[var(--text-dim)] uppercase tracking-wider">Flashcard</div>
          </div>
        </div>
        <VeloxIcon icon={open ? 'arrowUp' : 'arrowDown'} className="h-4 w-4 text-[var(--text-dim)] transition-transform duration-200" />
      </button>

      {open && (
        <div className="border-t border-[var(--border-color)] bg-[var(--bg-elev)] p-4">
          <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--text-main)] mb-2">
            <span className="text-[#38BDF8] font-semibold">س: </span>{section.q}
          </div>
          <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--text-main)] mb-3">
            <span className="text-[#34D399] font-semibold">ج: </span>{section.a}
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleCopy}
              disabled={copied}
              className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed hover:bg-white/[0.05]"
            >
              <VeloxIcon icon={Copy} className="h-3.5 w-3.5" />
              {copied ? 'تم النسخ' : 'نسخ'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function TutorQuizStage({ question, index, selected, onSelect }: { question: TutorQuizQuestion; index: number; selected: number; onSelect: (i: number) => void }) {
  const [copied, setCopied] = useState(false);
  const isCorrect = selected === question.answerIndex;

  const handleCopy = async () => {
    const text = `س${index + 1}: ${question.q}\n${question.options.map((o, i) => `${String.fromCharCode(1571 + i)}) ${o}`).join('\n')}\nالإجابة: ${question.options[question.answerIndex]}`;
    await copyText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const optionLabel = (i: number) => String.fromCharCode(1571 + i); // أ, ب, ج, د

  return (
    <div key={index} className={`my-3 overflow-hidden rounded-xl border ${QUIZ_COLOR}`}>
      <div className="px-4 py-3 border-b border-[var(--border-color)] bg-white/[0.03]">
        <div className="flex items-center gap-2">
          <div className="h-8 w-8 rounded-full flex items-center justify-center border border-[#A78BFA]/20 bg-white/[0.08] text-[#A78BFA]">
            <VeloxIcon icon={Check} className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-semibold text-[#A78BFA]">سؤال الاختبار {index + 1}</div>
            <div className="text-[10px] text-[var(--text-dim)] uppercase tracking-wider">Quiz</div>
          </div>
        </div>
      </div>
      <div className="p-4">
        <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--text-main)] mb-3">
          <span className="text-[#A78BFA] font-semibold">س{index + 1}: </span>{question.q}
        </div>
        <div className="space-y-2">
          {question.options.map((opt, i) => {
            const chosen = selected === i;
            return (
              <button
                key={i}
                type="button"
                disabled={selected !== -1}
                onClick={() => onSelect(i)}
                aria-pressed={chosen}
                className={`flex items-center justify-between w-full px-3 py-2 rounded-lg text-left text-sm transition-colors border ${chosen
                  ? isCorrect
                    ? 'border-[#34D399] bg-[#34D399]/20 text-[#34D399]'
                    : 'border-[#EF4444] bg-[#EF4444]/20 text-[#EF4444]'
                  : 'border-white/12 bg-white/[0.04] text-[var(--text-main)] hover:bg-white/[0.06]'}`}
              >
                <span className="flex items-center gap-2">
                  <span className={chosen ? 'font-bold' : 'text-[var(--text-muted)]'}>{optionLabel(i)})</span>
                  <span>{opt}</span>
                </span>
                {chosen && (
                  <VeloxIcon icon={isCorrect ? 'check' : 'x'} className={`h-4 w-4 ${isCorrect ? 'text-[#34D399]' : 'text-[#EF4444]'}`} />
                )}
              </button>
            );
          })}
        </div>
      </div>
      <div className="border-t border-[var(--border-color)] p-3 bg-[var(--bg-elev)] flex justify-end gap-2">
        {selected !== -1 ? (
          <span className={`text-xs font-medium ${isCorrect ? 'text-[#34D399]' : 'text-[#EF4444]'}`}>
            {isCorrect ? 'إجابة صحيحة' : `الإجابة الصحيحة: ${optionLabel(question.answerIndex)}) ${question.options[question.answerIndex]}`}
          </span>
        ) : null}
        <button
          type="button"
          onClick={handleCopy}
          disabled={copied}
          className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed hover:bg-white/[0.05]"
        >
          <VeloxIcon icon={Copy} className="h-3.5 w-3.5" />
          {copied ? 'تم النسخ' : 'نسخ'}
        </button>
      </div>
    </div>
  );
}

export function TutorInteractiveCard({ flashcards, quiz, open, onClose }: TutorInteractiveCardProps) {
  if (!open) return null;
  const [quizAnswers, setQuizAnswers] = useState<number[]>(quiz.map(() => -1));

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 p-4 md:p-8 backdrop-blur-sm" onClick={onClose}>
      <div className="flex max-w-4xl w-full flex-col rounded-[24px] border border-[var(--border-color)] bg-[var(--bg-panel)] shadow-2xl text-[var(--text-main)]" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-6 py-4">
          <h2 className="flex items-center gap-2 text-base font-bold">
            <VeloxIcon icon={StudyIcon} className="h-5 w-5 text-[#38BDF8]" />
            المدرس الذكي التفاعلي
          </h2>
          <button onClick={onClose} className="rounded p-1.5 text-[var(--text-dim)] hover:text-[var(--text-strong)]">
            <VeloxIcon icon={XClose} className="h-5 w-5" />
          </button>
        </div>
        <div className="overflow-y-auto p-6 md:p-8 space-y-4">
          <p className="text-sm text-[var(--text-dim)] leading-relaxed">
            شرح تفاعلي مع بطاقات مراجعة واختبار سريع لتثبيت المعلومات في تمريرة واحدة.
          </p>

          <div className="border border-[var(--border-color)] rounded-xl overflow-hidden">
            <div className="border-b border-[var(--border-color)] bg-[#38BDF8]/10 px-4 py-3">
              <h3 className="text-sm font-semibold text-[#38BDF8]">بطاقات المراجعة ({flashcards.length})</h3>
            </div>
            <div className="p-4 space-y-3">
              {flashcards.length === 0 ? (
                <p className="text-sm text-[var(--text-dim)] text-center py-4">لم يتم توليد بطاقات مراجعة لهذا الموضوع.</p>
              ) : (
                flashcards.map((card, index) => <TutorCardStage key={index} section={card} active={index === 0} />)
              )}
            </div>
          </div>

          <div className="border border-[var(--border-color)] rounded-xl overflow-hidden mt-3">
            <div className="border-b border-[var(--border-color)] bg-[#A78BFA]/10 px-4 py-3">
              <h3 className="text-sm font-semibold text-[#A78BFA]">الاختبار السريع ({quiz.length})</h3>
            </div>
            <div className="p-4 space-y-3">
              {quiz.length === 0 ? (
                <p className="text-sm text-[var(--text-dim)] text-center py-4">لم يتم توليد أسئلة اختبار لهذا الموضوع.</p>
              ) : (
                quiz.map((q, i) => (
                  <TutorQuizStage
                    key={i}
                    question={q}
                    index={i}
                    selected={quizAnswers[i] ?? -1}
                    onSelect={(ans) => {
                      const next = [...quizAnswers];
                      next[i] = ans;
                      setQuizAnswers(next);
                    }}
                  />
                ))
              )}
            </div>
          </div>

          {quiz.length > 0 && (
            <div className="pt-4 border-t border-[var(--border-color)]">
              <p className="text-xs text-[var(--text-dim)]">انقر على خيار للإجابة. الإجابة تُحفظ تلقائياً عند الاختيار.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
