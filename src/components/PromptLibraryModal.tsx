import { useState } from 'react';
import { Icon } from './Icons';
import { VeloxIconType } from './VeloxIcon';

export interface PromptTemplate { id: string; category: string; title: string; prompt: string; }

export const PROMPT_CATEGORIES = ['تلخيص وترجمة', 'برمجة', 'دراسة وبحث', 'صور سينمائية', 'رسائل رسمية'] as const;

export const PROMPT_CATEGORY_ICONS: Record<string, VeloxIconType> = {
  'تلخيص وترجمة': 'sparkle',
  'برمجة': 'sparkle',
  'دراسة وبحث': 'sparkle',
  'صور سينمائية': 'sparkle',
  'رسائل رسمية': 'sparkle',
};

export const PROMPT_LIBRARY: PromptTemplate[] = [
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

interface PromptLibraryModalProps { onClose: () => void; onPick: (prompt: string) => void; }

export function PromptLibraryModal({ onClose, onPick }: PromptLibraryModalProps) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 md:p-6" onClick={onClose}>
      <div
        className="glass-modal-dark flex max-h-[88vh] w-full max-w-3xl flex-col rounded-[24px] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-4 py-3">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-[var(--text-strong)]">
            <Icon icon="sparkle" weight="bold" className="h-4 w-4 text-[#10B981]" />
            مكتبة القوالب والبرومبتات
            <span className="text-xs font-normal text-[var(--text-dim)]">({PROMPT_LIBRARY.length} قالباً)</span>
          </h2>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon="x" className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto p-3 md:p-4">
          {PROMPT_CATEGORIES.map((category) => {
            const CategoryIcon = PROMPT_CATEGORY_ICONS[category] ?? 'sparkle';
            return (
              <section key={category} className="mb-4 last:mb-0">
                <h3 className="mb-2 inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-muted)]">
                  <Icon icon={CategoryIcon} className="h-3.5 w-3.5 text-[#10B981]" />
                  {category}
                </h3>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {PROMPT_LIBRARY.filter((tpl) => tpl.category === category).map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      onClick={() => onPick(tpl.prompt)}
                      className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-elev-2)] p-3 text-right transition-colors hover:border-[#34d399]/50 hover:bg-[var(--hover-tint)]"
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
