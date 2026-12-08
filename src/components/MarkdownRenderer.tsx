import React, { useState } from "react";
import { Check, Copy } from "lucide-react";

interface MarkdownRendererProps {
  content: string;
}

interface CodeBlockProps {
  language: string;
  code: string;
}

function CodeBlock({ language, code }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API fallback ignored if blocked
    }
  };

  return (
    <div
      dir="ltr"
      className="my-4 overflow-hidden rounded-xl border border-white/[0.08] bg-[#070A0F] text-left"
    >
      <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.02] px-4 py-2">
        <span className="font-mono text-xs text-slate-400">
          {language || "code"}
        </span>
        <button
          type="button"
          onClick={handleCopyCode}
          className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/70"
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5 text-emerald-400" />
              <span className="text-emerald-400">Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed text-slate-200">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderInline(text: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  const pattern = /(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index));
    }

    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      tokens.push(
        <code
          key={`inline-${key++}`}
          dir="ltr"
          className="mx-0.5 inline-block rounded bg-white/[0.08] px-1.5 py-0.5 font-mono text-[0.875em] text-sky-300"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      tokens.push(
        <strong key={`inline-${key++}`} className="font-semibold text-white">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      tokens.push(
        <em key={`inline-${key++}`} className="italic text-slate-200">
          {token.slice(1, -1)}
        </em>
      );
    } else if (token.startsWith("[")) {
      const link = /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token);
      if (link) {
        tokens.push(
          <a
            key={`inline-${key++}`}
            href={link[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-emerald-300 underline decoration-emerald-400/40 underline-offset-2 transition-colors hover:text-emerald-200"
          >
            {link[1]}
          </a>
        );
      } else {
        tokens.push(token);
      }
    }

    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex));
  }

  return tokens;
}

function renderMarkdownBlocks(markdown: string, keyPrefix: string): React.ReactNode[] {
  const lines = markdown.split("\n");
  const elements: React.ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
      elements.push(
        <hr
          key={`${keyPrefix}-hr-${blockKey++}`}
          className="my-5 border-t border-white/[0.08]"
        />
      );
      i++;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2];
      const sizeClass =
        level === 1
          ? "text-xl font-bold text-white mt-5 mb-2.5"
          : level === 2
            ? "text-lg font-semibold text-white mt-5 mb-2"
            : "text-base font-semibold text-sky-200 mt-4 mb-1.5";
      elements.push(
        <h3
          key={`${keyPrefix}-h-${blockKey++}`}
          className={`font-display leading-snug ${sizeClass}`}
        >
          {renderInline(headingText)}
        </h3>
      );
      i++;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      elements.push(
        <blockquote
          key={`${keyPrefix}-q-${blockKey++}`}
          className="my-3 rounded-lg border border-white/[0.08] bg-white/[0.02] px-4 py-3 text-[15px] leading-relaxed text-slate-300"
        >
          {renderInline(quoteLines.join(" "))}
        </blockquote>
      );
      continue;
    }

    if (/^[-*•]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*•]\s+/, ""));
        i++;
      }
      elements.push(
        <ul
          key={`${keyPrefix}-ul-${blockKey++}`}
          className="my-3 space-y-2 ps-5 text-[15px] leading-relaxed text-slate-200 list-disc marker:text-sky-400"
        >
          {items.map((item, idx) => (
            <li key={idx} className="ps-1">
              {renderInline(item)}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+[.)]\s+/, ""));
        i++;
      }
      elements.push(
        <ol
          key={`${keyPrefix}-ol-${blockKey++}`}
          className="my-3 space-y-2 ps-5 text-[15px] leading-relaxed text-slate-200 list-decimal marker:text-sky-400 marker:font-medium"
        >
          {items.map((item, idx) => (
            <li key={idx} className="ps-1">
              {renderInline(item)}
            </li>
          ))}
        </ol>
      );
      continue;
    }

    const paragraphLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^(#{1,4}\s+|[-*•]\s+|\d+[.)]\s+|>\s?|---+$|\*\*\*+$)/.test(
        lines[i].trim()
      )
    ) {
      paragraphLines.push(lines[i].trim());
      i++;
    }

    elements.push(
      <p
        key={`${keyPrefix}-p-${blockKey++}`}
        className="my-2.5 text-[15px] leading-[1.75] text-slate-200"
      >
        {renderInline(paragraphLines.join(" "))}
      </p>
    );
  }

  return elements;
}

export function MarkdownRenderer({ content }: MarkdownRendererProps) {
  const parts: Array<{ type: "text" | "code"; content: string; language?: string }> = [];
  const fenceRegex = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      parts.push({
        type: "text",
        content: content.slice(lastIndex, match.index),
      });
    }
    parts.push({
      type: "code",
      language: match[1] || "text",
      content: match[2].replace(/\n$/, ""),
    });
    lastIndex = fenceRegex.lastIndex;
  }

  if (lastIndex < content.length) {
    const remaining = content.slice(lastIndex);
    const unclosedFence = /^([\s\S]*?)```([a-zA-Z0-9_+-]*)\n([\s\S]*)$/.exec(
      remaining
    );
    if (unclosedFence) {
      if (unclosedFence[1]) {
        parts.push({ type: "text", content: unclosedFence[1] });
      }
      parts.push({
        type: "code",
        language: unclosedFence[2] || "text",
        content: unclosedFence[3],
      });
    } else {
      parts.push({ type: "text", content: remaining });
    }
  }

  return (
    <div className="space-y-1 break-words">
      {parts.map((part, idx) =>
        part.type === "code" ? (
          <CodeBlock
            key={`part-${idx}`}
            language={part.language ?? ""}
            code={part.content}
          />
        ) : (
          <React.Fragment key={`part-${idx}`}>
            {renderMarkdownBlocks(part.content, `part-${idx}`)}
          </React.Fragment>
        )
      )}
    </div>
  );
}
