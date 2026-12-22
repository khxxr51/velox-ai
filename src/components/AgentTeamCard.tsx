import React, { useState } from 'react';
import { VeloxIcon, VeloxIcons } from './VeloxIcon';
const Copy = VeloxIcons.Copy;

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

const STAGE_LABELS: Record<AgentTeamSection['stage'], { ar: string; en: string; color: string }> = {
  researcher: { ar: 'الباحث', en: 'Researcher', color: 'text-[#38BDF8]' },
  architect: { ar: 'المهندس المعماري', en: 'Architect', color: 'text-[#A78BFA]' },
  executor: { ar: 'المنفذ', en: 'Executor', color: 'text-[#34D399]' },
  reviewer: { ar: 'المدقق', en: 'Reviewer', color: 'text-[#FBBF24]' },
};

const GRADIENT_COLORS: Record<AgentTeamSection['stage'], string> = {
  researcher: 'bg-[#38BDF8]/10 border-[#38BDF8]/20',
  architect: 'bg-[#A78BFA]/10 border-[#A78BFA]/20',
  executor: 'bg-[#34D399]/10 border-[#34D399]/20',
  reviewer: 'bg-[#FBBF24]/10 border-[#FBBF24]/20',
};

function copyText(text: string) {
  return navigator.clipboard.writeText(text);
}

function AgentTeamStage({ section, active }: { section: AgentTeamSection; active: boolean }) {
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);
  // Defensive: unknown stage values (e.g. server drift) must not crash the card.
  const style = STAGE_LABELS[section.stage] ?? STAGE_LABELS.reviewer;
  const gradient = GRADIENT_COLORS[section.stage] ?? GRADIENT_COLORS.reviewer;

  const handleCopy = async () => {
    const text = typeof section.content === 'string' ? section.content : String(section.content ?? '');
    await copyText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div key={section.stage} className={`my-3 overflow-hidden rounded-xl border ${gradient}`}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex items-center justify-between w-full px-4 py-3 text-left transition-colors hover:bg-white/[0.03]"
      >
        <div className="flex items-center gap-2">
          <div
            className={`h-8 w-8 rounded-full flex items-center justify-center border ${style.color} border-[1px] bg-white/[0.08]`}
          >
            <VeloxIcon
              icon={
                section.stage === 'researcher'
                  ? 'globe'
                  : section.stage === 'architect'
                    ? 'palette'
                    : section.stage === 'executor'
                      ? 'play'
                      : 'shield'
              }
              className="h-4 w-4"
            />
          </div>
          <div>
            <div className={`text-sm font-semibold ${style.color}`}>{style.ar}</div>
            <div className="text-[10px] text-[var(--text-dim)] uppercase tracking-wider">{style.en}</div>
          </div>
        </div>
        <VeloxIcon icon={open ? 'arrowUp' : 'arrowDown'} className="h-4 w-4 text-[var(--text-dim)] transition-transform duration-200" />
      </button>

      {open && (
        <div className="border-t border-[var(--border-color)] bg-[var(--bg-elev)] p-4">
          <div className="whitespace-pre-wrap break-words text-sm leading-relaxed text-[var(--text-main)] mb-3">
            {section.content}
          </div>
          <div className="flex justify-end gap-2">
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

export function AgentTeamCard({ sections, open, onClose }: AgentTeamCardProps) {
  if (!open) return null;
  // Defensive: an undefined sections array must never crash the card.
  const sectionList = Array.isArray(sections) ? sections : [];

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 p-4 md:p-8 backdrop-blur-sm" onClick={onClose}>
      <div
        className="flex max-w-4xl w-full flex-col rounded-[24px] border border-[var(--border-color)] bg-[var(--bg-panel)] shadow-2xl text-[var(--text-main)]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-6 py-4">
          <h2 className="flex items-center gap-2 text-base font-bold">
            <VeloxIcon icon="userCircle" className="h-5 w-5 text-[#38BDF8]" />
            فريق الوكلاء الذكي
          </h2>
          <button onClick={onClose} className="rounded p-1.5 text-[var(--text-dim)] hover:text-[var(--text-strong)]">
            <VeloxIcon icon="x" className="h-5 w-5" />
          </button>
        </div>
        <div className="overflow-y-auto p-6 md:p-8 space-y-4">
          <p className="text-sm text-[var(--text-dim)] leading-relaxed">
            رد منظم من أربعة وكلاء متخصصين في تمريرة واحدة — دون استنزاف الحصة أربع مرات.
          </p>
          {sectionList.map((section, i) => (
            <AgentTeamStage key={section.stage} section={section} active={i === 0} />
          ))}
        </div>
      </div>
    </div>
  );
}
