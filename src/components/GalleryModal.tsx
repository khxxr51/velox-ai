import { useState } from 'react';
import { Icon } from './Icons';
import { VeloxIcon, VeloxIcons } from './VeloxIcon';

const CameraIcon = VeloxIcons.Camera;
const TrashIcon = VeloxIcons.Trash;

// Shared gallery helpers + modal, extracted from App.tsx so the image viewer lives
// outside the 6k-line root component. `downloadImage` is a plain blob-download helper
// (falls back to opening the source in a new tab when the fetch is blocked).
export interface GalleryImage {
  id: string;
  src: string;
  prompt: string;
  sessionTitle: string;
  timestamp: number;
}

export async function downloadImage(src: string, baseName: string): Promise<void> {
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

export async function copyPrompt(prompt: string, id: string): Promise<string | null> {
  try {
    await navigator.clipboard.writeText(prompt);
    return id;
  } catch {
    return null;
  }
}

interface GalleryModalProps {
  images: GalleryImage[];
  onClose: () => void;
}

export function GalleryModal({ images, onClose }: GalleryModalProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | 'recent'>('all');

  const handleCopy = async (prompt: string, id: string) => {
    const copied = await copyPrompt(prompt, id);
    if (copied) {
      setCopiedId(copied);
      setTimeout(() => setCopiedId((cur) => (cur === copied ? null : cur)), 1600);
    } else {
      alert('تعذّر النسخ إلى الحافظة.');
    }
  };

  const visibleImages = filter === 'all' ? images : images.slice(0, 12);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        className="absolute inset-0 bg-black/70 backdrop-blur-sm"
        aria-hidden="true"
      />
      <div
        className="relative flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-[28px] border border-[#34d399]/40 bg-[#071a15]/95 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="معرض صوري"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-color)] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#34d399]/40 bg-[#34d399]/15 text-[#34d399]">
              <VeloxIcon icon={CameraIcon} className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-[var(--text-strong)]">معرض صوري</h2>
              <p className="text-[10px] text-[var(--text-dim)]">الصور المولدة بواسطة الذكاء الاصطناعي • Velox AI</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="إغلاق"
            title="إغلاق"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--text-dim)] transition-colors hover:bg-white/[0.08] hover:text-[var(--text-strong)]"
          >
            <VeloxIcon icon={VeloxIcons.X} className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5">
          {images.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-5 py-10 text-center">
              <div className="flex h-24 w-24 items-center justify-center rounded-2xl border border-[#34d399]/30 bg-[#34d399]/10">
                <VeloxIcon icon={CameraIcon} className="h-12 w-12 text-[#34d399]" />
              </div>
              <div className="space-y-1.5">
                <p className="text-sm text-[var(--text-muted)]">
                  لم تولّد أي صورة بعد — فقل وضيع الصورة واطلب صورة من م conversationsتك.
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center gap-2 rounded-full bg-[#059669] px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#064e3b]"
              >
                <VeloxIcon icon={VeloxIcons.Sparkle} className="h-4 w-4" />
                توليد أول صورة الآن
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setFilter('all')}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      filter === 'all'
                        ? 'bg-[#34d399]/25 text-[#34d399]'
                        : 'bg-[var(--bg-elev)] text-[var(--text-muted)] hover:bg-[var(--hover-tint)]'
                    }`}
                  >
                    معاينة الكل
                  </button>
                  <button
                    type="button"
                    onClick={() => setFilter('recent')}
                    className={`rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                      filter === 'recent'
                        ? 'bg-[#34d399]/25 text-[#34d399]'
                        : 'bg-[var(--bg-elev)] text-[var(--text-muted)] hover:bg-[var(--hover-tint)]'
                    }`}
                  >
                    تصفية حسب التاريخ
                  </button>
                </div>
                <span className="text-[11px] text-[var(--text-dim)]">
                  {visibleImages.length} صورة
                </span>
              </div>

              {/* Grid */}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
                {visibleImages.map((img) => (
                  <div key={img.id} className="overflow-hidden rounded-2xl border border-[#34d399]/30 bg-[#34d399]/10">
                    <img src={img.src} alt={img.prompt} loading="lazy" className="block h-36 w-full object-cover" />
                    <div className="space-y-1.5 p-2">
                      <p dir="ltr" title={img.prompt} className="line-clamp-2 text-[10px] leading-relaxed text-[var(--text-muted)]">
                        {img.prompt}
                      </p>
                      <p className="truncate text-[10px] text-[var(--text-dim)]">{img.sessionTitle}</p>
                      <div className="flex gap-1">
                        <button
                          onClick={() => void downloadImage(img.src, `velox-gallery-${img.id}`)}
                          className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-[#34d399]/20 py-1 text-[10px] font-semibold text-[#34d399] transition-colors hover:bg-[#34d399]/30"
                        >
                          <VeloxIcon icon={VeloxIcons.Download} className="h-4 w-4" /> تحميل
                        </button>
                        <button
                          onClick={() => void handleCopy(img.prompt, img.id)}
                          className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-[#34d399]/30 bg-black/30 py-1 text-[10px] text-[var(--text-soft)] transition-colors hover:bg-[#34d399]/20"
                        >
                          {copiedId === img.id ? (
                            <>
                              <VeloxIcon icon={VeloxIcons.Check} className="h-4 w-4" /> تم النسخ
                            </>
                          ) : (
                            <>
                              <VeloxIcon icon={VeloxIcons.Copy} className="h-4 w-4" /> البرومبت
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-color)] bg-[var(--bg-elev)] px-4 py-3">
          <div className="text-xs text-[var(--text-dim)]">
            {images.length} صورة مخزنة
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-elev)] px-4 py-1.5 text-xs font-medium text-[var(--text-soft)] transition-colors hover:bg-[var(--hover-tint)] hover:text-[var(--text-strong)]"
          >
            إغلاق
          </button>
        </div>
      </div>
    </div>
  );
}