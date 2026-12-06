import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bot,
  Check,
  Copy,
  FileText,
  Languages,
  Loader2,
  Megaphone,
  RotateCcw,
  SendHorizontal,
  Square,
} from "lucide-react";
import { STUDIO_TOOLS, type ToolConfig, type ToolId } from "./types/studio";
import { MarkdownRenderer } from "./components/MarkdownRenderer";

const TOOL_ICONS: Record<ToolId, React.ComponentType<{ className?: string }>> = {
  summarizer: FileText,
  content: Megaphone,
  translator: Languages,
  assistant: Bot,
};

export default function App() {
  const [activeToolId, setActiveToolId] = useState<ToolId>("summarizer");
  const [selectedOptions, setSelectedOptions] = useState<Record<ToolId, string>>({
    summarizer: "bullets",
    content: "social_post",
    translator: "auto_translate",
    assistant: "general",
  });
  const [inputText, setInputText] = useState<string>("");
  const [outputText, setOutputText] = useState<string>("");
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedResult, setCopiedResult] = useState<boolean>(false);

  const abortControllerRef = useRef<AbortController | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeTool: ToolConfig = useMemo(
    () => STUDIO_TOOLS.find((t) => t.id === activeToolId) ?? STUDIO_TOOLS[0],
    [activeToolId]
  );

  const activeOption = selectedOptions[activeToolId] ?? activeTool.defaultOption;

  const stats = useMemo(() => {
    const trimmed = inputText.trim();
    const chars = inputText.length;
    const words = trimmed ? trimmed.split(/\s+/).length : 0;
    return { chars, words };
  }, [inputText]);

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const handleSelectTool = useCallback((toolId: ToolId) => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
      setIsGenerating(false);
    }
    setActiveToolId(toolId);
    setErrorMsg(null);
    setCopiedResult(false);
  }, []);

  const handleOptionChange = useCallback(
    (optionId: string) => {
      setSelectedOptions((prev) => ({
        ...prev,
        [activeToolId]: optionId,
      }));
    },
    [activeToolId]
  );

  const handleClearAll = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsGenerating(false);
    setInputText("");
    setOutputText("");
    setErrorMsg(null);
    setCopiedResult(false);
    textareaRef.current?.focus();
  }, []);

  const handleCopyResult = useCallback(async () => {
    if (!outputText.trim()) return;
    try {
      await navigator.clipboard.writeText(outputText);
      setCopiedResult(true);
      setTimeout(() => setCopiedResult(false), 2000);
    } catch {
      setErrorMsg("تعذّر النسخ تلقائياً. يمكنك تحديد النص ونسخه يدوياً.");
    }
  }, [outputText]);

  const handleStopGeneration = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsGenerating(false);
  }, []);

  const handleGenerate = useCallback(async () => {
    const trimmed = inputText.trim();
    if (!trimmed) {
      setErrorMsg("يرجى إدخال النص أو الطلب أولاً قبل الضغط على توليد النتيجة.");
      textareaRef.current?.focus();
      return;
    }

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsGenerating(true);
    setErrorMsg(null);
    setOutputText("");
    setCopiedResult(false);

    try {
      const response = await fetch("/api/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tool: activeToolId,
          input: trimmed,
          option: activeOption,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        let serverError = "تعذّر إتمام الطلب. يرجى المحاولة مرة أخرى.";
        try {
          const data = (await response.json()) as { error?: string };
          if (data?.error) serverError = data.error;
        } catch {
          // ignore JSON parse failure
        }
        setErrorMsg(serverError);
        setIsGenerating(false);
        return;
      }

      if (!response.body) {
        setErrorMsg("لم يتم استلام استجابة من الخادم.");
        setIsGenerating(false);
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";

        for (const eventChunk of events) {
          const lines = eventChunk.split("\n");
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            const payload = line.slice(6).trim();
            if (!payload) continue;
            try {
              const parsed = JSON.parse(payload) as {
                text?: string;
                done?: boolean;
                error?: string;
              };
              if (parsed.error) {
                setErrorMsg(parsed.error);
              } else if (parsed.text) {
                setOutputText((prev) => prev + parsed.text);
              }
            } catch {
              // ignore partial chunk parse issue
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        // User intentionally stopped or switched tool
      } else {
        setErrorMsg("تعذّر الاتصال بالخادم. يرجى التحقق من الاتصال والمحاولة مجدداً.");
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setIsGenerating(false);
    }
  }, [activeOption, activeToolId, inputText]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      if (!isGenerating) {
        void handleGenerate();
      }
    }
  };

  const applySample = (sampleText: string, sampleOption?: string) => {
    setInputText(sampleText);
    if (sampleOption) {
      handleOptionChange(sampleOption);
    }
    setErrorMsg(null);
    textareaRef.current?.focus();
  };

  const ActiveIcon = TOOL_ICONS[activeTool.id];

  return (
    <div className="min-h-screen flex flex-col bg-[#090C12] text-slate-100">
      {/* Top Header: Clean 1-row workspace bar */}
      <header className="sticky top-0 z-30 border-b border-white/[0.07] bg-[#090C12]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1360px] items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3 min-w-0">
            <span className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0">
              استوديو الذكاء
            </span>
            <span className="hidden sm:inline text-slate-600" aria-hidden="true">
              /
            </span>
            <span className="hidden sm:inline text-sm text-slate-400 truncate">
              {activeTool.name}
            </span>
          </div>

          <button
            type="button"
            onClick={handleClearAll}
            disabled={!inputText && !outputText && !errorMsg && !isGenerating}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-white/[0.1] bg-white/[0.03] px-4 py-2 text-xs sm:text-sm font-medium text-slate-200 transition-colors hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70"
          >
            <RotateCcw className="h-4 w-4" />
            <span>مسح الكل</span>
          </button>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[1360px] flex-1 flex-col gap-6 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
        {/* Top Tool Selector Bar (4 Main Tools) */}
        <section aria-label="اختيار أداة الذكاء الاصطناعي">
          <div className="grid grid-cols-2 gap-2.5 lg:grid-cols-4 lg:gap-3">
            {STUDIO_TOOLS.map((tool) => {
              const Icon = TOOL_ICONS[tool.id];
              const isActive = tool.id === activeToolId;
              return (
                <button
                  key={tool.id}
                  type="button"
                  onClick={() => handleSelectTool(tool.id)}
                  aria-pressed={isActive}
                  className={`group flex min-h-[56px] items-start gap-3 rounded-xl border p-3.5 text-right transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70 ${
                    isActive
                      ? "border-sky-500/50 bg-sky-500/[0.09] text-white"
                      : "border-white/[0.08] bg-[#10141F] text-slate-300 hover:border-white/[0.16] hover:bg-[#141A28] hover:text-white"
                  }`}
                >
                  <div
                    className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                      isActive
                        ? "border-sky-400/40 bg-sky-500/20 text-sky-300"
                        : "border-white/[0.08] bg-white/[0.03] text-slate-400 group-hover:text-slate-200"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="font-display text-sm font-semibold leading-snug truncate">
                      {tool.name}
                    </div>
                    <p className="mt-1 hidden text-xs leading-relaxed text-slate-400 lg:line-clamp-1">
                      {tool.description}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Main Studio Workspace: Input (Start/Right) & Output (End/Left) */}
        <section className="grid flex-1 grid-cols-1 gap-6 lg:grid-cols-12 items-stretch">
          {/* Input Panel */}
          <div className="flex flex-col rounded-2xl border border-white/[0.08] bg-[#10141F] lg:col-span-5">
            {/* Panel Header */}
            <div className="flex items-start justify-between gap-4 border-b border-white/[0.06] px-5 py-4">
              <div className="flex items-center gap-3 min-w-0">
                <ActiveIcon className="h-5 w-5 shrink-0 text-sky-400" />
                <div className="min-w-0">
                  <h1 className="font-display text-base font-semibold text-white">
                    {activeTool.name}
                  </h1>
                  <p className="mt-0.5 text-xs text-slate-400 leading-relaxed">
                    {activeTool.description}
                  </p>
                </div>
              </div>
            </div>

            {/* Tool-Specific Mode Options */}
            <div className="border-b border-white/[0.06] px-5 py-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {activeTool.options.map((opt) => {
                  const selected = activeOption === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => handleOptionChange(opt.id)}
                      className={`min-h-[34px] rounded-lg px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70 ${
                        selected
                          ? "bg-sky-600 text-white"
                          : "bg-white/[0.04] text-slate-300 hover:bg-white/[0.08] hover:text-white"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Large Textarea */}
            <div className="flex flex-1 flex-col p-5">
              <label htmlFor="studio-input" className="sr-only">
                أدخل النص أو الطلب
              </label>
              <textarea
                id="studio-input"
                ref={textareaRef}
                value={inputText}
                onChange={(e) => {
                  setInputText(e.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
                onKeyDown={handleKeyDown}
                placeholder={activeTool.placeholder}
                rows={9}
                className="min-h-[220px] w-full flex-1 resize-y rounded-xl border border-white/[0.08] bg-[#090C12] p-4 text-[15px] leading-[1.75] text-slate-100 placeholder:text-slate-500 transition-colors focus:border-sky-500/60 focus:outline-none focus:ring-2 focus:ring-sky-500/20"
              />

              {/* Metrics & Quick Sample Triggers */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                <div className="flex items-center gap-2 tabular-nums">
                  <span>{stats.words} كلمة</span>
                  <span aria-hidden="true">·</span>
                  <span>{stats.chars} حرف</span>
                </div>
                <span className="hidden sm:inline text-slate-500">
                  اختصار الإرسال: Ctrl + Enter
                </span>
              </div>

              {/* Error Banner */}
              {errorMsg && (
                <div
                  role="alert"
                  className="mt-4 flex items-start gap-2.5 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                  <p className="leading-relaxed">{errorMsg}</p>
                </div>
              )}

              {/* Primary CTA Row */}
              <div className="mt-5 flex items-center gap-3">
                {isGenerating ? (
                  <button
                    type="button"
                    onClick={handleStopGeneration}
                    className="inline-flex min-h-[46px] flex-1 items-center justify-center gap-2.5 rounded-xl border border-red-500/40 bg-red-500/15 px-6 py-3 text-sm font-semibold text-red-200 transition-colors hover:bg-red-500/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/70"
                  >
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>جاري التوليد...</span>
                    <span className="mx-1 text-red-300/60" aria-hidden="true">
                      |
                    </span>
                    <Square className="h-3.5 w-3.5 fill-current" />
                    <span>إيقاف</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleGenerate()}
                    className="inline-flex min-h-[46px] flex-1 items-center justify-center gap-2.5 rounded-xl bg-sky-600 px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-sky-500 active:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
                  >
                    <SendHorizontal className="h-4 w-4 rotate-180" />
                    <span>توليد النتيجة</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Output Panel */}
          <div className="flex flex-col rounded-2xl border border-white/[0.08] bg-[#10141F] lg:col-span-7">
            {/* Output Header Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.06] px-5 py-4">
              <div className="flex items-center gap-2.5">
                <h2 className="font-display text-base font-semibold text-white">
                  النتيجة المولدة
                </h2>
                {isGenerating && (
                  <span className="inline-flex items-center gap-1.5 text-xs text-sky-400">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>تتم الكتابة الآن</span>
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleCopyResult()}
                  disabled={!outputText.trim()}
                  className="inline-flex min-h-[38px] items-center gap-2 rounded-lg border border-white/[0.1] bg-white/[0.04] px-3.5 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-white/[0.09] hover:text-white disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70"
                >
                  {copiedResult ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      <span className="text-emerald-300">تم النسخ</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      <span>نسخ النتيجة</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={handleClearAll}
                  disabled={!inputText && !outputText && !errorMsg && !isGenerating}
                  className="inline-flex min-h-[38px] items-center gap-2 rounded-lg border border-white/[0.1] bg-transparent px-3.5 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-white disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>مسح الكل</span>
                </button>
              </div>
            </div>

            {/* Output Content Canvas */}
            <div className="flex flex-1 flex-col p-5 sm:p-6">
              {outputText ? (
                <div className="flex-1">
                  <MarkdownRenderer content={outputText} />
                </div>
              ) : isGenerating ? (
                <div className="space-y-3 py-2" aria-label="جاري تحميل النتيجة">
                  <div className="h-4 w-2/3 animate-pulse rounded bg-white/[0.08]" />
                  <div className="h-4 w-full animate-pulse rounded bg-white/[0.06]" />
                  <div className="h-4 w-11/12 animate-pulse rounded bg-white/[0.06]" />
                  <div className="h-4 w-4/5 animate-pulse rounded bg-white/[0.05]" />
                </div>
              ) : (
                <div className="flex flex-1 flex-col justify-between gap-6 py-2">
                  <div>
                    <p className="text-sm leading-relaxed text-slate-300">
                      ستظهر هنا النتيجة المنسقة فور الضغط على{" "}
                      <span className="font-semibold text-white">توليد النتيجة</span>
                      . اختر الأداة المناسبة من الأعلى، وحدد الصيغة المطلوبة، ثم اكتب طلبك أو جرّب أحد الأمثلة الجاهزة أدناه:
                    </p>
                  </div>

                  <div className="space-y-2.5">
                    <p className="text-xs font-medium text-slate-400">
                      أمثلة سريعة لأداة {activeTool.name}:
                    </p>
                    <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                      {activeTool.samples.map((sample, index) => (
                        <button
                          key={index}
                          type="button"
                          onClick={() => applySample(sample.text, sample.optionId)}
                          className="flex flex-col items-start gap-1.5 rounded-xl border border-white/[0.08] bg-[#0B0E16] p-4 text-right transition-colors hover:border-sky-500/40 hover:bg-[#0E1320] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70"
                        >
                          <span className="text-xs font-semibold text-sky-300">
                            {sample.title}
                          </span>
                          <span className="line-clamp-2 text-xs leading-relaxed text-slate-400">
                            {sample.text}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
      </main>
    </div>
  );
}
