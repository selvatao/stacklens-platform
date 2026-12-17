import { useMemo, useState } from "react";
import { Check, Copy, ListTree } from "lucide-react";
import { Button } from "@/components/ui/button";
import { parseStackTrace, type StackFrame } from "@shared/stack-trace";

/**
 * The stack trace inside an error's saved text, one frame per line. Frames from the application's own code
 * stand out; runtime and library frames are dimmed. Renders nothing when the text has no trace.
 */
export function StackTraceView({ text }: { text?: string | null }) {
  const trace = useMemo(() => parseStackTrace(text), [text]);
  const [copied, setCopied] = useState(false);
  if (!trace) return null;

  const own = trace.frames.filter((f) => f.own).length;
  const copy = async () => {
    const body = [trace.headline, ...trace.frames.map((f) => `    ${f.text}${f.code ? `\n        ${f.code}` : ""}`)].join("\n");
    try {
      await navigator.clipboard.writeText(body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked: nothing to do, the trace is on screen.
    }
  };

  return (
    <div className="mt-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
          <ListTree className="h-4 w-4" aria-hidden="true" />
          Stack trace · {trace.frames.length} frame{trace.frames.length === 1 ? "" : "s"}
          {own > 0 && `, ${own} in your code`}
          {trace.order === "recent-last" && " · most recent call last"}
        </p>
        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={copy}>
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy trace"}
        </Button>
      </div>
      <div className="overflow-x-auto rounded-lg border bg-muted/40 font-mono text-xs">
        {trace.headline && (
          <div className="border-b px-3 py-2 text-sm font-semibold text-destructive break-words">{trace.headline}</div>
        )}
        <ol className="py-1">
          {trace.frames.map((f, i) => (
            <FrameRow key={i} f={f} />
          ))}
        </ol>
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">
        Highlighted frames are your code; dimmed ones are the runtime or libraries.
      </p>
    </div>
  );
}

function FrameRow({ f }: { f: StackFrame }) {
  const where = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}${f.column ? `:${f.column}` : ""}` : f.text;
  return (
    <li
      className={`border-l-2 px-3 py-1 ${
        f.own ? "border-primary bg-primary/5 text-foreground" : "border-transparent text-muted-foreground"
      }`}
    >
      <span className="whitespace-nowrap">
        {f.fn && <span className={f.own ? "font-semibold" : ""}>{f.fn}</span>}
        {f.fn && <span className="opacity-60"> · </span>}
        <span>{where}</span>
        {f.own && (
          <span className="ml-2 rounded bg-primary/10 px-1.5 py-0.5 font-sans text-[10px] font-medium text-primary">your code</span>
        )}
      </span>
      {f.code && <div className="whitespace-pre pl-4 opacity-80">{f.code}</div>}
    </li>
  );
}
