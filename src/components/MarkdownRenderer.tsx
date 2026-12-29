import React, { lazy, memo, Suspense, useState } from "react";
import { VeloxIcon, VeloxIcons } from './VeloxIcon';

// The live-code preview mounts an iframe-based sandbox; it is only ever used by an
// explicit "معاينة حية" click, so it stays a separate chunk loaded on demand.
const LiveCodeSandbox = lazy(() =>
  import("./LiveCodeSandbox").then((m) => ({ default: m.LiveCodeSandbox })),
);

const ChartBar = VeloxIcons.Chart;
const Check = VeloxIcons.Check;
const Copy = VeloxIcons.Copy;
const File = VeloxIcons.FileText;
const Table = VeloxIcons.ListChecks;
const IconChart = VeloxIcons.Chart;
const Play = VeloxIcons.Play;

interface MarkdownRendererProps {
  content: string;
}

interface CodeBlockProps {
  language: string;
  code: string;
}

function CodeBlock({ language, code }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const isPreviewable = /^(html|svg|xml|javascript|js|jsx|ts|tsx|css)$/i.test(language ?? '');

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
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleCopyCode}
            className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#34d399]/70"
          >
            {copied ? (
              <>
                <VeloxIcon icon={Check} className="h-3.5 w-3.5 text-[#10B981]" />
                <span className="text-[#10B981]">Copied</span>
              </>
            ) : (
              <>
                <VeloxIcon icon={Copy} className="h-3.5 w-3.5" />
                <span>Copy</span>
              </>
            )}
          </button>
          {isPreviewable && (
            <button
              type="button"
              onClick={() => setPreviewOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#34d399]/70"
            >
              <VeloxIcon icon={Play} className="h-3.5 w-3.5" />
              <span>معاينة حية</span>
            </button>
          )}
        </div>
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed text-slate-200">
        <code>{code}</code>
      </pre>
      {previewOpen && (
        <Suspense fallback={null}>
          <LiveCodeSandbox code={code} language={language ?? 'html'} open={previewOpen} onClose={() => setPreviewOpen(false)} />
        </Suspense>
      )}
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
          className="mx-0.5 inline-block rounded bg-[var(--md-code-bg)] px-1.5 py-0.5 font-mono text-[0.875em] text-[var(--md-accent)]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      tokens.push(
        <strong key={`inline-${key++}`} className="font-semibold text-[var(--md-strong)]">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      tokens.push(
        <em key={`inline-${key++}`} className="italic text-[var(--md-text-muted)]">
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
            className="text-[#10B981] underline decoration-[#10B981]/40 underline-offset-2 transition-colors hover:text-[#10B981]"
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

// ---------- Markdown tables: CSV export + interactive bar chart ----------

interface TableBlockProps {
  headers: string[];
  rows: string[][];
  blockKey: string;
}

const AR_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const FA_DIGITS = "۰۱۲۳۴۵۶۷۸۹";

function parseNumber(raw: string): number | null {
  if (!raw) return null;
  let value = raw.trim();
  value = value.replace(/[٠-٩]/g, (d) => String(AR_DIGITS.indexOf(d)));
  value = value.replace(/[۰-۹]/g, (d) => String(FA_DIGITS.indexOf(d)));
  value = value.replace(/[٬,\s]/g, "");
  const match = /-?\d+(?:\.\d+)?/.exec(value);
  if (!match) return null;
  const num = Number(match[0]);
  return Number.isFinite(num) ? num : null;
}

function numericColumnsOf(headers: string[], rows: string[][]): number[] {
  const columns: number[] = [];
  for (let col = 1; col < headers.length; col++) {
    let numeric = 0;
    let filled = 0;
    for (const row of rows) {
      const cell = (row[col] ?? "").trim();
      if (!cell) continue;
      filled++;
      if (parseNumber(cell) !== null) numeric++;
    }
    if (filled > 0 && numeric / filled >= 0.6) columns.push(col);
  }
  return columns;
}

function stripMarkdownInline(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function toCsv(headers: string[], rows: string[][]): string {
  const escape = (value: string) => {
    let plain = stripMarkdownInline(value);
    // A cell starting with =, +, -, @ or a control char is executed as a formula by
    // Excel/Sheets, so it is prefixed with an apostrophe (CSV formula injection).
    if (/^[=+\-@\t\r]/.test(plain)) plain = `'${plain}`;
    return /[",\r\n]/.test(plain) ? `"${plain.replace(/"/g, '""')}"` : plain;
  };
  const lines = [headers, ...rows].map((row) => row.map(escape).join(","));
  // UTF-8 BOM keeps Arabic text readable when Excel opens the file directly.
  return `\uFEFF${lines.join("\r\n")}`;
}

function downloadCsv(headers: string[], rows: string[][]): void {
  const csv = toCsv(headers, rows);
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `velox-table-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function TableChart({
  headers,
  rows,
  numericColumns,
  activeColumn,
  onSelectColumn,
}: {
  headers: string[];
  rows: string[][];
  numericColumns: number[];
  activeColumn: number;
  onSelectColumn: (col: number) => void;
}) {
  const values = rows.map((row) => parseNumber(row[activeColumn] ?? "") ?? 0);
  const max = Math.max(...values.map((value) => Math.abs(value)), 1);
  const format = (value: number) =>
    new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value);

  return (
    <div className="border-b border-[var(--md-border)] bg-[var(--md-surface)] px-3 pb-3 pt-2.5">
      {numericColumns.length > 1 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] text-[var(--md-text-dim)]">العمود:</span>
          {numericColumns.map((col) => (
            <button
              key={col}
              type="button"
              onClick={() => onSelectColumn(col)}
              className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                col === activeColumn
                  ? "border-[#10B981]/50 bg-[#10B981]/20 text-[#34d399] dark:text-[#6ee7b7]"
                  : "border-[var(--md-border)] text-[var(--md-text-dim)] hover:bg-[var(--md-surface-2)]"
              }`}
            >
              {stripMarkdownInline(headers[col] ?? "")}
            </button>
          ))}
        </div>
      )}
      <div dir="ltr" className="flex items-end gap-2 overflow-x-auto pb-1" style={{ minHeight: 172 }}>
        {rows.map((row, index) => {
          const value = values[index];
          const height = Math.max(3, Math.round((Math.abs(value) / max) * 120));
          const label = stripMarkdownInline(row[0] ?? `#${index + 1}`);
          return (
            <div
              key={index}
              className="group flex min-w-[46px] flex-1 flex-col items-center justify-end gap-1"
              title={`${label}: ${format(value)}`}
            >
              <span className="text-[10px] font-medium text-[var(--md-text-muted)]">
                {format(value)}
              </span>
              <div
                className="w-full max-w-[64px] rounded-t-md bg-gradient-to-t from-[#059669]/80 to-[#10B981] transition-all duration-300 group-hover:from-[#10B981] group-hover:to-[#34D399] group-hover:shadow-lg group-hover:shadow-[#059669]/25"
                style={{ height }}
              />
              <span
                dir="auto"
                className="w-full max-w-[72px] truncate text-center text-[10px] text-[var(--md-text-dim)]"
                title={label}
              >
                {label}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function TableBlock({ headers, rows, blockKey }: TableBlockProps) {
  const [chartOpen, setChartOpen] = useState(false);
  const numericColumns = numericColumnsOf(headers, rows);
  const [activeColumn, setActiveColumn] = useState<number>(numericColumns[0] ?? 1);
  const column = numericColumns.includes(activeColumn) ? activeColumn : numericColumns[0] ?? 1;

  return (
    <div
      key={blockKey}
      className="my-4 overflow-hidden rounded-xl border border-[var(--md-border)] bg-[var(--md-surface)]"
    >
      <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--md-border)] px-2.5 py-1.5">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--md-text-dim)]">
          <VeloxIcon icon={Table} className="h-3.5 w-3.5" />
          جدول بيانات
        </span>
        <div className="mr-auto flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => downloadCsv(headers, rows)}
            title="تحميل الجدول كملف Excel متوافق (.csv بترميز UTF-8)"
            className="inline-flex items-center gap-1 rounded-md border border-[#10B981]/40 bg-[#10B981]/15 px-2 py-1 text-[11px] font-medium text-[#34d399] transition-colors hover:bg-[#10B981]/25 dark:text-[#6ee7b7]"
          >
            <VeloxIcon icon={File} className="h-3.5 w-3.5" />
            Excel
          </button>
          {numericColumns.length > 0 && (
            <button
              type="button"
              onClick={() => setChartOpen((open) => !open)}
              aria-pressed={chartOpen}
              title={chartOpen ? "إخفاء الرسم البياني" : "عرض البيانات كرسم بياني أعمدة"}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                chartOpen
                  ? "border-[#34d399]/50 bg-[#34d399]/20 text-[#34d399] dark:text-[#6ee7b7]"
                  : "border-[var(--md-border)] text-[var(--md-text-dim)] hover:bg-[var(--md-surface-2)]"
              }`}
            >
              <VeloxIcon icon={ChartBar} className="h-3.5 w-3.5" />
              رسم بياني
            </button>
          )}
        </div>
      </div>

      {chartOpen && numericColumns.length > 0 && (
        <TableChart
          headers={headers}
          rows={rows}
          numericColumns={numericColumns}
          activeColumn={column}
          onSelectColumn={setActiveColumn}
        />
      )}

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="bg-[var(--md-surface-2)]">
              {headers.map((header, index) => (
                <th
                  key={index}
                  className="whitespace-nowrap border-b border-[var(--md-border)] px-3 py-2 text-start text-xs font-semibold text-[var(--md-strong)]"
                >
                  {renderInline(header)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr
                key={rowIndex}
                className={rowIndex % 2 === 1 ? "bg-[var(--md-surface)]" : ""}
              >
                {headers.map((_, cellIndex) => (
                  <td
                    key={cellIndex}
                    className="whitespace-nowrap border-b border-[var(--md-border)] px-3 py-1.5 align-top text-[13px] text-[var(--md-text)]"
                  >
                    {renderInline(row[cellIndex] ?? "")}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function splitTableCells(line: string): string[] {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|")) value = value.slice(0, -1);
  return value.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const value = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const cells = value.split("|");
  return cells.length > 0 && cells.every((cell) => /^\s*:?-{1,}:?\s*$/.test(cell));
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

    // Markdown table: a header row containing pipes followed by a |---| separator row.
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = splitTableCells(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        const cells = splitTableCells(lines[i]);
        rows.push(headers.map((_, index) => cells[index] ?? ""));
        i++;
      }
      elements.push(
        <TableBlock
          key={`${keyPrefix}-table-${blockKey++}`}
          headers={headers}
          rows={rows}
          blockKey={`${keyPrefix}-t-${blockKey}`}
        />
      );
      continue;
    }

    if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
      elements.push(
        <hr
          key={`${keyPrefix}-hr-${blockKey++}`}
          className="my-5 border-t border-[var(--md-border)]"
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
          ? "text-xl font-bold text-[var(--md-strong)] mt-5 mb-2.5"
          : level === 2
            ? "text-lg font-semibold text-[var(--md-strong)] mt-5 mb-2"
            : "text-base font-semibold text-[var(--md-accent)] mt-4 mb-1.5";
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
          className="my-3 rounded-lg border border-[var(--md-border)] bg-[var(--md-surface)] px-4 py-3 text-[15px] leading-relaxed text-[var(--md-text-muted)]"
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
          className="my-3 space-y-2 ps-5 text-[15px] leading-relaxed text-[var(--md-text)] list-disc marker:text-[var(--md-accent)]"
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
          className="my-3 space-y-2 ps-5 text-[15px] leading-relaxed text-[var(--md-text)] list-decimal marker:text-[var(--md-accent)] marker:font-medium"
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
        className="my-2.5 text-[15px] leading-[1.75] text-[var(--md-text)]"
      >
        {renderInline(paragraphLines.join(" "))}
      </p>
    );
  }

  return elements;
}

function splitCodeFences(content: string): Array<{ type: "text" | "code"; content: string; language?: string }> {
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

  return parts;
}

// Memoized on the rendered text only: a keystroke in the composer re-renders the
// whole tree, but previous assistant bubbles keep the same content string and
// therefore skip their (expensive) Markdown re-parse entirely.
function MarkdownRendererBase({ content }: MarkdownRendererProps) {
  const parts = splitCodeFences(content);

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

export const MarkdownRenderer = React.memo(MarkdownRendererBase);
