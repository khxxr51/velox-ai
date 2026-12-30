import { useState } from 'react';
import { Icon } from './Icons';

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

  const handleCopy = async (prompt: string, id: string) => {
    const copied = await copyPrompt(prompt, id);
    if (copied) {
      setCopiedId(copied);
      setTimeout(() => setCopiedId((cur) => (cur === copied ? null : cur)), 1600);
    } else {
      alert('تعذّر النسخ إلى الحافظة.');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card flex max-h-[88vh] w-full max-w-3xl flex-col rounded-[28px]"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-emerald-400/20 px-4 py-3">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-[var(--text-strong)]">
            <Icon icon="image" className="h-4 w-4 text-[#10B981]" />
            معرض صوري <span className="text-xs font-normal text-[var(--text-dim)]">({images.length})</span>
          </h2>
          <button onClick={onClose} title="إغلاق" className="rounded p-1 text-[var(--text-muted)] hover:text-[var(--text-strong)]">
            <Icon icon="x" className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto p-3 md:p-4">
          {images.length === 0 ? (
            <p className="py-16 text-center text-sm text-[var(--text-dim)]">لم تولّد أي صورة بعد — فعّل وضع الصور واطلب صورة من م conversationsتك.</p>
          ) : (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
              {images.map((img) => (
                <div key={img.id} className="overflow-hidden rounded-2xl border border-emerald-400/30 bg-emerald-500/10">
                  <img src={img.src} alt={img.prompt} loading="lazy" className="block h-36 w-full object-cover" />
                  <div className="space-y-1.5 p-2">
                    <p dir="ltr" title={img.prompt} className="line-clamp-2 text-[10px] leading-relaxed text-[var(--text-muted)]">{img.prompt}</p>
                    <p className="truncate text-[10px] text-[var(--text-dim)]">{img.sessionTitle}</p>
                    <div className="flex gap-1">
                      <button
                        onClick={() => void downloadImage(img.src, `velox-gallery-${img.id}`)}
                        className="inline-flex flex-1 items-center justify-center gap-1 rounded-md bg-emerald-500/20 py-1 text-[10px] font-semibold text-[#34d399] transition-colors hover:bg-emerald-500/30"
                      >
                        <Icon icon="download" className="h-4 w-4" /> تحميل
                      </button>
                      <button
                        onClick={() => void handleCopy(img.prompt, img.id)}
                        className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-emerald-400/30 bg-black/30 py-1 text-[10px] text-[var(--text-soft)] transition-colors hover:bg-emerald-500/20"
                      >
                        {copiedId === img.id ? (
                          <>
                            <Icon icon="check" className="h-4 w-4" /> تم النسخ
                          </>
                        ) : (
                          <>
                            <Icon icon="copy" className="h-4 w-4" /> البرومبت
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
  );
}