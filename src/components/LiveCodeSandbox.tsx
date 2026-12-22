import React, { useState, useCallback } from 'react';
import { VeloxIcon } from './VeloxIcon';

interface LiveCodeSandboxProps {
  code: string;
  language: string;
  open: boolean;
  onClose: () => void;
}

const isPreviewable = (language: string) => /^(html|svg|xml|javascript|js|jsx|ts|tsx|css|markdown|md)$/i.test(language);

export function LiveCodeSandbox({ code, language, open, onClose }: LiveCodeSandboxProps) {
  if (!open || !isPreviewable(language)) return null;

  const [fullscreen, setFullscreen] = useState(false);
  const [mobile, setMobile] = useState(false);

  const toggleFullscreen = useCallback(() => {
    setFullscreen((prev) => {
      const next = !prev;
      if (next) {
        document.documentElement.requestFullscreen?.();
      } else {
        document.exitFullscreen?.();
      }
      return next;
    });
  }, []);

  const htmlDoc = `
<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>معاينة حية — Velox AI</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, "Helvetica Neue", Arial, sans-serif; background: #070A0F; color: #e2e8f0; }
  iframe { width: 100%; height: 100%; border: 0; display: block; background: #070A0F; }
</style>
</head>
<body>
<iframe id="preview" sandbox="allow-scripts allow-same-origin allow-popups allow-forms"></iframe>
<script>
  (function() {
    try {
      const code = ${JSON.stringify(code)};
      const language = ${JSON.stringify(language)};
      const iframe = document.getElementById('preview');
      if (!iframe) return;
      const doc = iframe.contentDocument || iframe.contentWindow?.document;
      if (!doc) return;
      doc.open();
      doc.write(language === 'svg' ? code : code);
      doc.close();
    } catch (err) {
      // Never let a sandboxed preview crash the host page. A failed preview
      // is silently ignored — the code block itself remains readable.
    }
  })();
</script>
</body>
</html>
`.trim();

  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/90 p-4 md:p-6" onClick={onClose}>
      <div
        className="flex max-w-full h-full flex-col rounded-[24px] border border-[var(--border-color)] bg-[var(--bg-panel)] shadow-2xl overflow-hidden text-[var(--text-main)]"
        onClick={(e) => e.stopPropagation()}
        style={{ width: fullscreen ? '100vw' : '96vw', height: fullscreen ? '100vh' : '85vh' }}
      >
        {/* Toolbar */}
        <div className="flex items-center justify-between border-b border-[var(--border-color)] px-4 py-3 bg-[var(--bg-elev)] shrink-0">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-[var(--text-dim)]">معاينة حية</span>
            <span className="w-px h-3 bg-[var(--border-color)] mx-2" />
            <span className="text-xs text-[var(--text-muted)] dir-ltr">{language}</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setMobile((m) => !m)}
              aria-pressed={mobile}
              title="تبديل عرض الجوال / سطح المكتب"
              className="rounded-md px-2.5 py-1 text-xs font-medium transition-colors hover:bg-white/[0.05]"
            >
              {mobile ? 'سطح المكتب' : 'جوال'}
            </button>
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-pressed={fullscreen}
              title={fullscreen ? 'تصغير الشاشة' : 'ملء الشاشة'}
              className="rounded-md px-2.5 py-1 text-xs font-medium transition-colors hover:bg-white/[0.05]"
            >
              {fullscreen ? 'تصغير' : 'ملء الشاشة'}
            </button>
            <button
              type="button"
              onClick={onClose}
              title="إغلاق"
              className="rounded p-1.5 text-[var(--text-dim)] hover:text-[var(--text-strong)]"
            >
              <VeloxIcon icon="x" className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Preview frame */}
        <div className={`flex-1 relative overflow-hidden bg-[#070A0F] ${mobile ? 'max-w-md max-h-[65vh] mx-auto' : ''}`}>
          <iframe
            id="preview"
            srcDoc={htmlDoc}
            sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
            className="w-full h-full block"
            title="معاينة حية للكود"
          />
        </div>

        <p className="px-4 py-2 text-[10px] text-[var(--text-dim)] text-center">
          المعاينة تعمل داخل iframe معزول (sandbox) — لا يتم إرسال أي شيء للخادم، ولا تكلفة إضافية.
        </p>
      </div>
    </div>
  );
}
