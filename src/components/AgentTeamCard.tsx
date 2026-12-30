import React, { useState } from 'react';
import { VeloxIcon, VeloxIcons, type VeloxIconType } from './VeloxIcon';
const Copy = VeloxIcons.Copy;
const Check = VeloxIcons.Check;
const XClose = VeloxIcons.X;
const NetworkIcon = VeloxIcons.Network;

interface AgentTeamCardProps {
  sections: AgentTeamSection[];
  open: boolean;
  onClose: () => void;
}

export interface AgentTeamSection {
  stage: 'researcher' | 'architect' | 'executor' | 'reviewer';
  title: string;
  content: string;
}

const STAGE_LABELS: Record<AgentTeamSection['stage'], { ar: string; en: string; color: string; icon: VeloxIconType }> = {
  researcher: { ar: 'الباحث', en: 'Researcher', color: 'text-[#34d399]', icon: VeloxIcons.Globe },
  architect: { ar: 'المهندس المعماري', en: 'Architect', color: 'text-[#34d399]', icon: VeloxIcons.Palette },
  executor: { ar: 'المنفذ', en: 'Executor', color: 'text-[#34d399]', icon: VeloxIcons.Code },
  reviewer: { ar: 'المدقق', en: 'Reviewer', color: 'text-[#34d399]', icon: VeloxIcons.Shield },
};

const STAGE_HINTS: Record<AgentTeamSection['stage'], string> = {
  researcher: 'جوع تحليل البيانات',
  architect: 'ullsية والتحويل',
  executor: 'أكواد والRUNش',
  reviewer: 'absence الجودة والأمان',
};

function copyText(text: string) {
  return navigator.clipboard.writeText(text);
}

function AgentTeamStage({ section }: { section: AgentTeamSection }) {
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);
  // Defensive: unknown stage values (e.g. server drift) must not crash the card.
  const style = STAGE_LABELS[section.stage] ?? STAGE_LABELS.reviewer;
  const hint = STAGE_HINTS[section.stage] ?? '';

  const handleCopy = async () => {
    const text = typeof section.content === 'string' ? section.content : String(section.content ?? '');
    await copyText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div key={section.stage} className="relative overflow-hidden rounded-xl border border-[#34d399]/30 bg-[#34d399]/10">
      {/* Connecting line from header */}
      <div className="absolute start-0 top-0 h-full w-0.5 bg-gradient-to-b from-[#34d399]/60 via-[#34d399]/20 to-transparent" />

      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center justify-between px-4 py-3 text-left transition-colors hover:bg-white/[0.03]"
      >
        <div className="flex items-center gap-2.5">
          <div className="flex h-10 w-10 items-center justify-center rounded-full border border-[#34d399]/40 bg-white/[0.08]">
            <VeloxIcon icon={style.icon} className="h-5 w-5 text-[#34d399]" />
          </div>
          <div>
            <div className={`text-sm font-semibold ${style.color}`}>{style.ar}</div>
            <div className="text-[10px] uppercase tracking-wider text-[var(--text-dim)]">
              {style.en} • {hint}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1 text-[10px] font-medium text-[#34d399]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#34d399]" /> نشط • منصل
          </span>
          <VeloxIcon icon={open ? 'arrowUp' : 'arrowDown'} className="h-4 w-4 text-[var(--text-dim)] transition-transform duration-200" />
        </div>
      </button>

      {open && (
        <div className="border-t border-[var(--border-color)] bg-[var(--bg-elev)] p-4">
          <div className="mb-3 whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--text-main)]">
            {section.content}
          </div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleCopy}
              disabled={copied}
              className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 hover:bg-white/[0.05]"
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

export function AgentTeamCard({ sections, open, onClose }: AgentTeamCardProps) {
  if (!open) return null;
  // Defensive: an undefined sections array must never crash the card.
  const sectionList = Array.isArray(sections) ? sections : [];

  return (
    <div
      className="fixed inset-0 z-[80] overflow-hidden bg-black/80 p-3 backdrop-blur-sm sm:p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="فريق الوكلاء الأربعة"
    >
      <div
        className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-[24px] border border-[#34d399]/40 bg-[#071a15]/95 shadow-2xl text-[var(--text-main)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-color)] px-4 py-3 sm:px-6 sm:py-4">
          <h2 className="flex items-center gap-2 text-base font-bold">
            <VeloxIcon icon={NetworkIcon} className="h-5 w-5 text-[#10B981]" />
            فريق الوكلاء الأربعة
            <span className="text-xs font-normal text-[var(--text-dim)]">(AI Agents)</span>
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق"
            title="إغلاق"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--text-dim)] transition-colors hover:bg-white/[0.08] hover:text-[var(--text-strong)]"
          >
            <VeloxIcon icon={XClose} className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 md:p-8">
          <p className="text-sm leading-relaxed text-[var(--text-dim)]">
            رد منظم من أربعة,mid متخصصين في تمريرة واحدة — دون استنزاف الحصة أربع مرات.
          </p>

          {/* Network diagram: 4 agents connected by lines */}
          <div className="relative">
            <div className="absolute inset-0 flex items-center justify-center">
              <svg className="h-full w-full" viewBox="0 0 400 200" preserveAspectRatio="none">
                <line x1="100" y1="50" x2="300" y2="50" stroke="#34d399" stroke-opacity="0.3" strokeWidth="1" />
                <line x1="100" y1="50" x2="200" y2="150" stroke="#34d399" stroke-opacity="0.3" strokeWidth="1" />
                <line x1="300" y1="50" x2="200" y2="150" stroke="#34d399" stroke-opacity="0.3" strokeWidth="1" />
              </svg>
            </div>
            <div className="relative grid grid-cols-2 gap-3 lg:grid-cols-4">
              {sectionList.length === 0 ? (
                <p className="col-span-full py-6 text-center text-sm text-[var(--text-dim)]">لا توجد نتائج فريق الوكلاء.</p>
              ) : (
                sectionList.map((section) => <AgentTeamStage key={section.stage} section={section} />)
              )}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-color)] bg-[var(--bg-elev)] px-4 py-3 sm:px-6">
          <div className="text-xs text-[var(--text-dim)]">
            {sectionList.length} مرحلة — تمريرة واحدة
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1.5 rounded-full bg-[#059669] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#14532d]"
          >
            إغلاق
          </button>
        </div>
      </div>
    </div>
  );
}