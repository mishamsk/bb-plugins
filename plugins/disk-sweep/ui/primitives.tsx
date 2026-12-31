// Owner: C. Small themed building blocks shared by the page's views.
import { useId, useState, type ReactNode } from "react";
import { Icon } from "../components/ui/icon.tsx";
import { cn } from "../lib/utils.ts";

export type Tone = "neutral" | "calm" | "warning" | "critical" | "info";

/**
 * Lets unbroken text (hashes, long paths, branch names) wrap anywhere, so it never sets a minimum
 * width wider than a phone screen. Inherited: set once on the page root and on portaled dialogs.
 */
export const wrapAnywhere = "[overflow-wrap:anywhere]";

const toneText: Record<Tone, string> = {
  neutral: "text-muted-foreground",
  calm: "text-success",
  warning: "text-warning-text",
  critical: "text-destructive-text",
  info: "text-foreground",
};

export function Panel({ children, className, labelledBy, as: As = "section" }: { children: ReactNode; className?: string; labelledBy?: string; as?: "section" | "div" | "aside" }) {
  return <As aria-labelledby={labelledBy} className={cn("rounded-xl border border-border bg-card", className)}>{children}</As>;
}

/**
 * A `?` button and the explanation it shows on click, for text that never changes. Place the two
 * parts where the layout needs them. Anything about the current state belongs in plain view.
 */
export function useHelp(about: string, children: ReactNode): { open: boolean; button: ReactNode; text: ReactNode } {
  const [open, setOpen] = useState(false);
  const id = useId();
  return {
    open,
    button: <button type="button" aria-label={`About ${about}`} aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}
      className={cn("relative inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border text-[11px] font-medium leading-none text-muted-foreground after:absolute after:-inset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", open && "bg-state-active text-foreground")}>?</button>,
    text: <div id={id} hidden={!open} className="max-w-prose space-y-1.5 text-xs text-muted-foreground">{children}</div>,
  };
}

export function Eyebrow({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn("text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground", className)}>{children}</p>;
}

export function Tag({ children, tone = "neutral", className }: { children: ReactNode; tone?: Tone; className?: string }) {
  return <span className={cn("inline-flex max-w-full items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium leading-4",
    tone === "calm" && "border-success/30 bg-success/10 text-success",
    tone === "warning" && "border-warning/40 bg-warning/10 text-warning-text",
    tone === "critical" && "border-destructive/40 bg-surface-destructive text-destructive-text",
    tone === "info" && "border-border bg-surface-recessed text-foreground",
    tone === "neutral" && "border-border bg-surface-recessed text-muted-foreground",
    className)}>{children}</span>;
}

export function Banner({ title, children, tone = "warning", icon, action }: { title: ReactNode; children?: ReactNode; tone?: Exclude<Tone, "neutral">; icon?: string; action?: ReactNode }) {
  const glyph = icon ?? (tone === "critical" ? "CircleAlert" : tone === "calm" ? "CircleCheck" : tone === "info" ? "Info" : "TriangleAlert");
  return <div role={tone === "critical" ? "alert" : "status"} className={cn("flex flex-wrap items-start gap-3 rounded-xl border px-4 py-3 text-sm",
    tone === "critical" && "border-destructive/40 bg-surface-destructive",
    tone === "warning" && "border-warning/40 bg-warning/5",
    tone === "calm" && "border-success/30 bg-success/5",
    tone === "info" && "border-border bg-surface-recessed")}>
    <Icon name={glyph} className={cn("mt-0.5 size-4 shrink-0", toneText[tone])} />
    <div className="min-w-0 flex-1 space-y-1">
      <p className={cn("font-medium", toneText[tone])}>{title}</p>
      {children ? <div className="text-xs text-muted-foreground">{children}</div> : null}
    </div>
    {action ? <div className="shrink-0">{action}</div> : null}
  </div>;
}

export function Stat({ label, value, hint, tone = "info" }: { label: string; value: ReactNode; hint?: ReactNode; tone?: Tone }) {
  return <div className="min-w-0 space-y-1 border-l-2 border-border pl-3">
    <Eyebrow>{label}</Eyebrow>
    <p className={cn("font-mono text-xl font-semibold tabular-nums leading-tight", tone === "info" ? "text-foreground" : toneText[tone])}>{value}</p>
    {hint ? <div className="text-xs text-muted-foreground">{hint}</div> : null}
  </div>;
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <code className={cn("break-all font-mono text-xs text-foreground", className)}>{children}</code>;
}

/** A horizontal bar of byte segments; widths are shares of `total`. */
export function Meter({ total, segments, label }: { total: number; segments: { key: string; bytes: number; className: string; label: string }[]; label: string }) {
  return <div role="img" aria-label={label} className="flex h-3 w-full gap-px overflow-hidden rounded-full bg-surface-recessed">
    {total > 0 ? segments.filter(segment => segment.bytes > 0).map(segment =>
      <span key={segment.key} title={segment.label} className={cn("h-full", segment.className)} style={{ width: `${Math.max(0.5, (segment.bytes / total) * 100)}%` }} />) : null}
  </div>;
}

export function Spinner({ className }: { className?: string }) {
  return <Icon name="LoaderCircle" className={cn("size-4 shrink-0 motion-safe:animate-spin", className)} />;
}
