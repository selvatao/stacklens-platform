import type { ReactNode } from "react";
import { ListChecks, Sparkles } from "lucide-react";

// Marks where advisory content came from, so people can tell AI-written text from StackLens's own
// rules and from recorded facts at a glance. AI content gets the violet treatment everywhere.

export type Provenance = "ai" | "rules";

export function ProvenancePill({ kind, model, label, className = "" }: { kind: Provenance; model?: string | null; label?: string; className?: string }) {
  if (kind === "ai") {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded-full bg-gradient-to-r from-violet-600 to-fuchsia-600 px-2 py-0.5 text-[11px] font-medium text-white shadow-sm ${className}`}
        title="Written by an AI model from the evidence StackLens gave it. Check it before acting."
      >
        <Sparkles className="h-3 w-3" />
        {label ?? "AI-generated"}{model ? <span className="font-normal opacity-90"> · {model}</span> : null}
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full bg-slate-200 px-2 py-0.5 text-[11px] font-medium text-slate-700 dark:bg-slate-700 dark:text-slate-100 ${className}`}
      title="Built by StackLens's own rules and runbooks: no AI model was involved."
    >
      <ListChecks className="h-3 w-3" />
      Rules-based
    </span>
  );
}

/** A framed card for advisory content: violet for AI, neutral for rules. */
export function InsightCard({ kind, model, icon, title, subtitle, actions, children, footer }: {
  kind: Provenance;
  model?: string | null;
  icon: ReactNode;
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const frame =
    kind === "ai"
      ? "border-violet-200 bg-gradient-to-br from-violet-50 via-white to-fuchsia-50/60 shadow-sm shadow-violet-100 dark:border-violet-900/70 dark:from-violet-950/50 dark:via-background dark:to-fuchsia-950/30 dark:shadow-none"
      : "border-border bg-muted/30";
  const accent = kind === "ai" ? "bg-gradient-to-b from-violet-500 to-fuchsia-500" : "bg-slate-300 dark:bg-slate-600";
  const iconTone = kind === "ai" ? "text-violet-600 dark:text-violet-300" : "text-muted-foreground";
  return (
    <section className={`relative overflow-hidden rounded-lg border ${frame}`}>
      <span className={`absolute inset-y-0 left-0 w-1 ${accent}`} aria-hidden />
      <div className="space-y-3 p-4 pl-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className={iconTone}>{icon}</span>
            <h3 className="text-sm font-semibold">{title}</h3>
            <ProvenancePill kind={kind} model={model} />
            {subtitle && <span className="text-xs text-muted-foreground">{subtitle}</span>}
          </div>
          {actions}
        </div>
        {children}
      </div>
      {footer && <div className={`border-t px-4 py-2 pl-5 ${kind === "ai" ? "border-violet-100 bg-violet-50/50 dark:border-violet-900/50 dark:bg-violet-950/30" : "bg-muted/40"}`}>{footer}</div>}
    </section>
  );
}

/** A small heading used inside cards and sections. */
export function Eyebrow({ children }: { children: ReactNode }) {
  return <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{children}</p>;
}
