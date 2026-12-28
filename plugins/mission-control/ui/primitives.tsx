import { experimental_copyToClipboard as copyToClipboard } from "@get-bb/plugin-sdk/app";
import { useEffect, useState, type ReactNode } from "react";
import type { CoordinatorStatus } from "../contract.ts";
import { Glyph, type GlyphName } from "./icons.tsx";
import { copyRef, cx } from "./format.ts";

export function SectionLabel({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return <div className="flex items-baseline justify-between gap-3 px-1 pb-2">
    <h2 className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">{children}</h2>
    {aside ? <div className="text-[11px] text-muted-foreground">{aside}</div> : null}
  </div>;
}

export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx("rounded-xl border border-border bg-card", className)}>{children}</div>;
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden className={cx("rounded-md bg-surface-recessed motion-safe:animate-pulse", className)} />;
}

export function SkeletonRows({ rows = 3 }: { rows?: number }) {
  return <div className="space-y-3 p-4" aria-label="Loading">
    {Array.from({ length: rows }, (_, index) => <Skeleton key={index} className={cx("h-5", index % 2 ? "w-2/3" : "w-full")} />)}
  </div>;
}

export function StatTile({ label, value, tone = "neutral", children }: {
  label: string; value: ReactNode; tone?: "neutral" | "critical" | "calm"; children?: ReactNode;
}) {
  return <section className={cx(
    "flex min-h-[7.5rem] flex-col justify-between gap-3 rounded-xl border p-4 transition-colors",
    tone === "critical" ? "border-destructive/40 bg-surface-destructive" : "border-border bg-card",
  )}>
    <h2 className={cx("text-[11px] font-medium uppercase tracking-[0.16em]", tone === "critical" ? "text-destructive-text" : "text-muted-foreground")}>{label}</h2>
    <div className={cx("font-semibold leading-none tracking-tight",
      typeof value === "number" ? "font-mono text-4xl tabular-nums" : "text-2xl",
      tone === "critical" ? "text-destructive" : tone === "calm" ? "text-success" : "text-foreground")}>{value}</div>
    {children ? <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">{children}</div> : null}
  </section>;
}

export function ErrorBanner({ title, children, tone = "critical" }: { title: string; children?: ReactNode; tone?: "critical" | "warning" }) {
  return <div role="status" className={cx("flex items-start gap-3 rounded-xl border px-4 py-3 text-sm",
    tone === "critical" ? "border-destructive/40 bg-surface-destructive text-destructive-text" : "border-warning/40 bg-surface-recessed text-warning-text")}>
    <Glyph name={tone === "critical" ? "alert" : "warning"} className="mt-0.5 size-4 shrink-0" />
    <div className="min-w-0 space-y-0.5"><p className="font-medium">{title}</p>{children ? <div className="text-xs opacity-90">{children}</div> : null}</div>
  </div>;
}

export function EmptyState({ icon, title, children }: { icon: GlyphName; title: string; children?: ReactNode }) {
  return <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
    <Glyph name={icon} className="size-6 text-muted-foreground" />
    <p className="text-sm font-medium text-foreground">{title}</p>
    {children ? <div className="max-w-sm text-xs text-muted-foreground">{children}</div> : null}
  </div>;
}

export function SetupCard({ title, settings, children }: { title: string; settings: string[]; children?: ReactNode }) {
  return <Panel className="p-5">
    <div className="flex items-start gap-3">
      <Glyph name="settings" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 space-y-3">
        <div>
          <p className="text-sm font-medium text-foreground">{title}</p>
          {children ? <div className="mt-1 text-xs text-muted-foreground">{children}</div> : null}
        </div>
        {settings.length > 0 ? <pre className="overflow-x-auto rounded-lg bg-surface-recessed px-3 py-2 font-mono text-xs leading-relaxed text-foreground">
          {settings.map(key => `bb plugin config mission-control set ${key} <value>`).join("\n")}
        </pre> : null}
      </div>
    </div>
  </Panel>;
}

export function IconButton({ icon, label, onClick, spinning, disabled }: {
  icon: GlyphName; label: string; onClick: () => void; spinning?: boolean; disabled?: boolean;
}) {
  return <button type="button" onClick={onClick} disabled={disabled} aria-label={label} title={label}
    className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
    <Glyph name={icon} className={cx("size-3.5", spinning && "motion-safe:animate-spin")} />
  </button>;
}

const COPY = { idle: { glyph: "copy", label: "Copy" }, copied: { glyph: "check", label: "Copied" }, failed: { glyph: "warning", label: "Could not copy" } } as const;

/**
 * Copies a qualified ref. It shows on hover of its `group/copy` ancestor or on keyboard focus, laid
 * over what follows the ref so nothing moves. `afterRef` is for a link that goes on after its
 * monospace ref: the button sits past the ref's characters, in a gap the link leaves.
 */
export function CopyButton({ refText, afterRef }: { refText: string; afterRef?: boolean }) {
  const [state, setState] = useState<keyof typeof COPY>("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 1500);
    return () => clearTimeout(timer);
  }, [state]);
  const { glyph, label } = COPY[state];
  return <button type="button" aria-label={`${label} ${refText}`} title={label} style={afterRef ? { left: `${refText.length}ch` } : undefined}
    onClick={event => { void copyRef(event, refText, copyToClipboard).then(setState); }}
    className={cx("absolute z-[1] inline-flex size-4 items-center justify-center rounded bg-card font-mono hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      afterRef ? "top-0" : "left-full top-1/2 -translate-y-1/2",
      state === "failed" ? "text-warning-text" : state === "copied" ? "text-success" : "text-muted-foreground",
      state === "idle" && "pointer-events-none opacity-0 group-hover/copy:pointer-events-auto group-hover/copy:opacity-100")}>
    <Glyph name={glyph} className="size-3" />
  </button>;
}

/** A ref, or the link or button that shows it, with its copy button beside it. */
export function CopyRef({ refText, children, className }: { refText: string; children?: ReactNode; className?: string }) {
  return <span className={cx("group/copy relative inline-block max-w-full", className)}>{children ?? refText}<CopyButton refText={refText} /></span>;
}

const MARKS: Record<CoordinatorStatus | "unstaffed", { glyph: string; className: string; label: string }> = {
  running: { glyph: "●", className: "text-success", label: "Running" },
  queued: { glyph: "◦", className: "text-muted-foreground", label: "Queued" },
  idle: { glyph: "◐", className: "text-muted-foreground", label: "Idle" },
  waiting: { glyph: "▲", className: "text-attention", label: "Waiting for input" },
  question: { glyph: "?", className: "text-muted-foreground", label: "Idle · possible question" },
  failed: { glyph: "✕", className: "text-destructive", label: "Failed" },
  offline: { glyph: "◌", className: "text-muted-foreground", label: "Host offline" },
  archived: { glyph: "◇", className: "text-warning", label: "Archived" },
  missing: { glyph: "◇", className: "text-warning", label: "Broken link" },
  unknown: { glyph: "?", className: "text-muted-foreground", label: "State unknown: bb could not be read" },
  unstaffed: { glyph: "○", className: "text-muted-foreground", label: "Unstaffed" },
};

export const statusLabel = (status: CoordinatorStatus | "unstaffed") => MARKS[status].label;

/** A status shape that reads without colour; only the running dot pulses. */
export function StatusMark({ status, className, still }: { status: CoordinatorStatus | "unstaffed"; className?: string; still?: boolean }) {
  const mark = MARKS[status];
  return <span aria-hidden className={cx("inline-flex w-3 shrink-0 justify-center text-[10px] leading-none", mark.className,
    status === "running" && !still && "motion-safe:animate-pulse", className)}>{mark.glyph}</span>;
}
