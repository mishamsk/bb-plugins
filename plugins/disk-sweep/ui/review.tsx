// Owner: C. Selection totals, the exact dry run, confirmation and the run outcome.
import { useState } from "react";
import { Button } from "../components/ui/button.tsx";
import { Checkbox } from "../components/ui/checkbox.tsx";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog.tsx";
import { Icon } from "../components/ui/icon.tsx";
import { cn } from "../lib/utils.ts";
import type { Item, Operation, Refusal, Report, Run, Step } from "../src/shared/model.ts";
import { limits } from "../src/shared/settings.ts";
import {
  commandLine, estimateText, formatBytes, gainText, formatDuration, formatSigned, outcomeFreed, runSummary, type PlanView, type SelectionTotals, type Sum,
} from "./logic.ts";
import { Banner, Eyebrow, Mono, Panel, Spinner, Stat, Tag } from "./primitives.tsx";

// ── Selection summary ─────────────────────────────────────────────────────────────────────────

function SumLines({ sum }: { sum: Sum }) {
  const rows: [string, string][] = [];
  if (sum.exactBytes > 0) rows.push(["Exact", formatBytes(sum.exactBytes)]);
  if (sum.aboutBytes > 0) rows.push(["About", formatBytes(sum.aboutBytes)]);
  if (sum.upToBytes > 0) rows.push(["Up to", formatBytes(sum.upToBytes)]);
  if (sum.unknownCount > 0) rows.push(["Unknown gain", `${sum.unknownCount} item${sum.unknownCount === 1 ? "" : "s"}`]);
  if (rows.length === 0) return <p className="text-xs text-muted-foreground">No byte estimate</p>;
  return <dl className="space-y-1 text-sm">
    {rows.map(([label, value]) => <div key={label} className="flex items-baseline justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt><dd className="font-mono tabular-nums text-foreground">{value}</dd>
    </div>)}
  </dl>;
}

export function SelectionSummary({ totals, count, canDryRun, dryRunBlocker, busy, error, onDryRun, onClear }: {
  totals: SelectionTotals; count: number; canDryRun: boolean; dryRunBlocker: string | null; busy: boolean; error: string | null;
  onDryRun: () => void; onClear: () => void;
}) {
  return <Panel as="aside" className="space-y-4 p-4" labelledBy="disk-sweep-selection">
    <div className="flex items-baseline justify-between gap-2">
      <h2 id="disk-sweep-selection" className="text-base font-semibold text-foreground">Selection</h2>
      <span className="font-mono text-sm tabular-nums text-muted-foreground" aria-live="polite">{count} selected</span>
    </div>
    {count === 0 ? <p className="text-xs text-muted-foreground">Nothing is selected. Tick rows or use a shortcut; nothing is selected for you.</p> : <>
      <div className="space-y-1.5">
        <Eyebrow>Can apply · {totals.apply.count}</Eyebrow>
        <SumLines sum={totals.apply} />
      </div>
      {totals.preview.count > 0 ? <div className="space-y-1.5">
        <Eyebrow>Preview only · {totals.preview.count}</Eyebrow>
        <SumLines sum={totals.preview} />
      </div> : null}
      {totals.covered > 0 || totals.contested > 0 ? <ul className="space-y-1 text-xs text-muted-foreground">
        {totals.covered > 0 ? <li>{totals.covered} inside another selection, counted once.</li> : null}
        {totals.contested > 0 ? <li className="text-warning-text">{totals.contested} share paths with another selection; their bytes are left out as unknown.</li> : null}
      </ul> : null}
      <p className="text-[11px] text-muted-foreground">Kinds are never added together. Estimates come from the scan; the dry run states each operation exactly.</p>
    </>}
    {totals.overLimit ? <Banner tone="warning" title={`At most ${limits.maxSelections} selections per dry run`} /> : null}
    {error ? <Banner tone="critical" title="Dry run failed">{error}</Banner> : null}
    <div className="flex flex-col gap-2">
      <Button onClick={onDryRun} disabled={!canDryRun || busy}>{busy ? <Spinner /> : <Icon name="ClipboardList" />}Dry run {count > 0 ? count : ""}</Button>
      {dryRunBlocker && count > 0 ? <p className="text-xs text-muted-foreground">{dryRunBlocker}</p> : null}
      {count > 0 ? <Button variant="ghost" size="sm" onClick={onClear} disabled={busy}>Clear selection</Button> : null}
    </div>
  </Panel>;
}

/** Narrow screens: the summary sits at the bottom of the viewport. */
export function SelectionBar({ count, totals, canDryRun, busy, onDryRun }: { count: number; totals: SelectionTotals; canDryRun: boolean; busy: boolean; onDryRun: () => void }) {
  if (count === 0) return null;
  const headline = totals.apply.exactBytes + totals.apply.aboutBytes > 0 ? `≈ ${formatBytes(totals.apply.exactBytes + totals.apply.aboutBytes)}` : totals.apply.upToBytes > 0 ? `up to ${formatBytes(totals.apply.upToBytes)}` : "gain unknown";
  return <div className="sticky bottom-2 z-10 flex items-center gap-3 rounded-xl border border-border bg-card/95 px-3 py-2 shadow-lg backdrop-blur @min-[60rem]:hidden">
    <span className="min-w-0 flex-1 text-sm text-foreground"><b className="font-mono tabular-nums">{count}</b> selected<span className="text-muted-foreground"> · {headline}</span></span>
    <Button size="sm" onClick={onDryRun} disabled={!canDryRun || busy}>{busy ? <Spinner /> : null}Dry run</Button>
  </div>;
}

// ── Dry run review ────────────────────────────────────────────────────────────────────────────

export function PlanReview({ view, report, busy, error, onApply, onDiscard, onDryRunAgain }: {
  view: PlanView; report: Report | null; busy: boolean; error: string | null;
  onApply: (acknowledged: string[]) => void; onDiscard: () => void; onDryRunAgain: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const { plan } = view;
  const items = new Map((report?.items ?? []).map(item => [item.id, item]));
  const blocker = view.expired ? "This dry run expired. Run it again to review the current state."
    : view.staleScan ? "This dry run belongs to an older scan."
    : view.selectionChanged ? "The selection changed after this dry run. Run it again to apply the new selection."
    : plan.operations.length === 0 ? "Nothing in this dry run can be applied." : null;
  return <Panel className="space-y-5 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-plan">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="space-y-1">
        <Eyebrow>Dry run · nothing has changed yet</Eyebrow>
        <h2 id="disk-sweep-plan" className="text-lg font-semibold text-foreground">Review {plan.operations.length} operation{plan.operations.length === 1 ? "" : "s"}</h2>
        <p className="text-xs text-muted-foreground">Exactly what Apply runs, after rechecking each item. Changed or busy items are skipped.</p>
      </div>
      <Tag tone={view.expired ? "critical" : view.secondsLeft < 60 ? "warning" : "neutral"}>
        <Icon name="Timer" className="size-3" />{view.expired ? "Expired" : `Valid for ${formatDuration(view.secondsLeft * 1000)}`}
      </Tag>
    </div>

    <div className="grid gap-4 @min-[32rem]:grid-cols-2 @min-[56rem]:grid-cols-4">
      <Stat label="Exact" value={formatBytes(plan.totals.exactBytes)} />
      <Stat label="About" value={formatBytes(plan.totals.aboutBytes)} />
      <Stat label="Up to" value={formatBytes(plan.totals.upToBytes)} hint="The tool decides what it removes" />
      <Stat label="Unknown gain" value={plan.totals.unknownCount} hint="operations" />
    </div>

    {plan.operations.length > 0 ? <ol className="space-y-3">
      {plan.operations.map((operation, index) => <OperationCard key={operation.id} index={index + 1} operation={operation} item={items.get(operation.itemId)} />)}
    </ol> : null}
    {view.previews.length > 0 ? <RefusalList title="Preview only · never applied" refusals={view.previews} items={items} /> : null}
    {view.refused.length > 0 ? <RefusalList title="Excluded from this plan" refusals={view.refused} items={items} tone="warning" /> : null}

    {error ? <Banner tone="critical" title="Apply did not start">{error}</Banner> : null}
    {blocker ? <Banner tone={view.expired || view.staleScan ? "warning" : "info"} title={blocker} /> : null}
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
      <Button variant="destructive" disabled={busy || blocker !== null} onClick={() => setConfirming(true)}>
        <Icon name="Trash2" />Apply {plan.operations.length} operation{plan.operations.length === 1 ? "" : "s"}…
      </Button>
      {view.selectionChanged || view.expired ? <Button variant="outline" disabled={busy} onClick={onDryRunAgain}><Icon name="RefreshCw" />Dry run again</Button> : null}
      <Button variant="ghost" disabled={busy} onClick={onDiscard}>Discard dry run</Button>
    </div>
    <ConfirmDialog open={confirming} onOpenChange={setConfirming} operations={plan.operations} busy={busy}
      onConfirm={acknowledged => { setConfirming(false); onApply(acknowledged); }} />
  </Panel>;
}

function OperationCard({ index, operation, item }: { index: number; operation: Operation; item: Item | undefined }) {
  return <li className="space-y-3 rounded-lg border border-border p-3 @min-[40rem]:p-4">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-medium text-foreground"><span className="mr-2 font-mono text-muted-foreground">{String(index).padStart(2, "0")}</span>{operation.title}</p>
        {item ? <p className="text-xs text-muted-foreground">{item.label}</p> : null}
      </div>
      <span className="font-mono text-sm tabular-nums text-foreground">{gainText(operation.gain)}</span>
    </div>
    <p className="text-sm text-muted-foreground">{operation.effects}</p>
    <ol className="space-y-2" aria-label="Steps">
      {operation.steps.map((step, stepIndex) => <li key={stepIndex}><StepSpec step={step} /></li>)}
    </ol>
    {operation.extraConfirm ? <p className="flex items-start gap-1.5 text-xs text-warning-text"><Icon name="TriangleAlert" className="mt-0.5 size-3 shrink-0" />Needs a second confirmation: {operation.extraConfirm}</p> : null}
    <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer select-none hover:text-foreground">Measured paths and fingerprint</summary>
      <ul className="mt-1 space-y-0.5">{operation.measurePaths.map(path => <li key={path}><Mono>{path}</Mono></li>)}</ul>
      <p className="mt-1">Fingerprint <Mono>{operation.fingerprint}</Mono> · digest <Mono>{operation.digest}</Mono></p>
    </details>
  </li>;
}

/** Every step verbatim: no ellipses, nothing truncated. */
export function StepSpec({ step }: { step: Step }) {
  const box = "whitespace-pre-wrap break-all rounded-md bg-surface-recessed px-3 py-2 font-mono text-xs leading-relaxed text-foreground";
  if (step.type === "command") {
    const env = Object.entries(step.command.env);
    return <div className="space-y-1">
      <Eyebrow>Command</Eyebrow>
      <pre className={box}>{commandLine(step.command.argv)}</pre>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs">
        <dt className="text-muted-foreground">Working directory</dt><dd><Mono>{step.command.cwd}</Mono></dd>
        <dt className="text-muted-foreground">Environment</dt><dd>{env.length === 0 ? <span className="text-muted-foreground">No changes to the machine's tool environment</span>
          : env.map(([key, value]) => <div key={key}><Mono>{key}={value}</Mono></div>)}</dd>
        <dt className="text-muted-foreground">Time limit</dt><dd className="text-foreground">{formatDuration(step.command.timeoutMs)}</dd>
      </dl>
    </div>;
  }
  if (step.type === "remove") {
    return <div className="space-y-1">
      <Eyebrow>Remove {step.paths.length} path{step.paths.length === 1 ? "" : "s"} inside <Mono className="normal-case tracking-normal">{step.root}</Mono></Eyebrow>
      <pre className={cn(box, "max-h-64 overflow-auto")}>{step.paths.join("\n")}</pre>
      <p className="text-[11px] text-muted-foreground">Symlinks are removed, not followed; nothing on another filesystem is touched.</p>
    </div>;
  }
  const target = Object.entries(step.target);
  return <div className="space-y-1">
    <Eyebrow>bb action · {step.action}</Eyebrow>
    <p className="text-sm text-foreground">{step.description}</p>
    {target.length > 0 ? <pre className={box}>{target.map(([key, value]) => `${key}: ${value}`).join("\n")}</pre> : null}
  </div>;
}

function RefusalList({ title, refusals, items, tone = "neutral" }: { title: string; refusals: Refusal[]; items: Map<string, Item>; tone?: "neutral" | "warning" }) {
  return <div className="space-y-2">
    <Eyebrow className={tone === "warning" ? "text-warning-text" : undefined}>{title} · {refusals.length}</Eyebrow>
    <ul className="divide-y divide-border rounded-lg border border-border">
      {refusals.map(refusal => <li key={`${refusal.itemId}#${refusal.actionId}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2 text-xs">
        <span className="font-medium text-foreground">{items.get(refusal.itemId)?.label ?? refusal.itemId}</span>
        <Tag tone={refusal.status === "preview-only" ? "info" : "warning"}>{refusal.status}</Tag>
        <span className="basis-full text-muted-foreground">{refusal.reason}</span>
      </li>)}
    </ul>
  </div>;
}

export function ConfirmDialog({ open, onOpenChange, operations, busy, onConfirm }: {
  open: boolean; onOpenChange: (open: boolean) => void; operations: Operation[]; busy: boolean; onConfirm: (acknowledged: string[]) => void;
}) {
  const needed = operations.filter(operation => operation.extraConfirm !== null);
  const [acknowledged, setAcknowledged] = useState<Set<string>>(new Set());
  const ready = needed.every(operation => acknowledged.has(operation.id));
  const change = (open: boolean) => { if (!open) setAcknowledged(new Set()); onOpenChange(open); };
  return <Dialog open={open} onOpenChange={change}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>Apply {operations.length} operation{operations.length === 1 ? "" : "s"}?</DialogTitle>
        <DialogDescription>Each one is checked again first; changed or busy items are skipped. Removed files do not go to the Trash.</DialogDescription>
      </DialogHeader>
      <ol className="space-y-1 text-sm">
        {operations.map(operation => <li key={operation.id} className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 text-foreground">{operation.title}</span>
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{gainText(operation.gain)}</span>
        </li>)}
      </ol>
      {needed.length > 0 ? <fieldset className="space-y-2 rounded-lg border border-warning/40 bg-warning/5 p-3">
        <legend className="px-1 text-xs font-medium text-warning-text">Confirm each of these</legend>
        {needed.map(operation => <label key={operation.id} className="flex cursor-pointer items-start gap-2 text-xs text-foreground">
          <Checkbox checked={acknowledged.has(operation.id)} className="mt-0.5"
            onCheckedChange={value => setAcknowledged(current => { const next = new Set(current); if (value === true) next.add(operation.id); else next.delete(operation.id); return next; })} />
          <span><b className="font-medium">{operation.title}</b>: {operation.extraConfirm}</span>
        </label>)}
      </fieldset> : null}
      <DialogFooter className="gap-2">
        <Button variant="ghost" onClick={() => change(false)}>Cancel</Button>
        <Button variant="destructive" disabled={!ready || busy} onClick={() => onConfirm([...acknowledged])}>
          Apply {operations.length} operation{operations.length === 1 ? "" : "s"}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}

// ── Outcome ───────────────────────────────────────────────────────────────────────────────────

export function RunOutcome({ run, operations, now, onDismiss }: { run: Run; operations: Map<string, Operation>; now: number; onDismiss: (() => void) | null }) {
  const summary = runSummary(run);
  const running = run.state === "running";
  return <Panel className="space-y-4 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-run">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="space-y-1">
        <Eyebrow>{running ? "Applying" : "Outcome"}</Eyebrow>
        <h2 id="disk-sweep-run" className="flex items-center gap-2 text-lg font-semibold text-foreground" aria-live="polite">
          {running ? <Spinner /> : null}
          {running ? `Applying · ${run.outcomes.length} finished` : run.state === "done" ? "Finished" : run.state === "cancelled" ? "Cancelled" : "Stopped with an error"}
        </h2>
        <p className="text-xs text-muted-foreground">Started {new Date(run.startedAt).toLocaleTimeString()}{run.finishedAt ? ` · took ${formatDuration(run.finishedAt - run.startedAt)}` : ` · ${formatDuration(now - run.startedAt)} so far`}</p>
      </div>
      {onDismiss && !running ? <Button variant="ghost" size="sm" onClick={onDismiss}>Hide</Button> : null}
    </div>
    <div className="grid gap-4 @min-[32rem]:grid-cols-2 @min-[56rem]:grid-cols-4">
      <Stat label="Done" value={summary.done} tone={summary.done > 0 ? "calm" : "info"} />
      <Stat label="Skipped" value={summary.skipped} tone={summary.skipped > 0 ? "warning" : "info"} />
      <Stat label="Failed" value={summary.failed} tone={summary.failed > 0 ? "critical" : "info"} />
      <Stat label="Free space change" value={formatSigned(summary.freeChange)}
        hint={run.freeBefore !== null && run.freeAfter !== null ? `${formatBytes(run.freeBefore)} → ${formatBytes(run.freeAfter)}` : running ? "Measured when the run ends" : "Not measured"} />
    </div>
    <p className="text-xs text-muted-foreground">Measured change of the reviewed paths: <span className="font-mono text-foreground">{formatSigned(summary.measured)}</span>
      {summary.unmeasured > 0 ? ` · ${summary.unmeasured} not measured` : ""}. Free space can also change for unrelated reasons.</p>
    {run.outcomes.length > 0 ? <ul className="divide-y divide-border rounded-lg border border-border">
      {run.outcomes.map(outcome => {
        const operation = operations.get(outcome.operationId);
        const freed = outcomeFreed(outcome);
        return <li key={outcome.operationId} className="space-y-1 px-3 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Icon name={outcome.status === "done" ? "CircleCheck" : outcome.status === "skipped" ? "CircleMinus" : "CircleX"}
              className={cn("size-4 shrink-0", outcome.status === "done" ? "text-success" : outcome.status === "skipped" ? "text-warning-text" : "text-destructive-text")} />
            <span className="min-w-0 flex-1 text-sm text-foreground">{operation?.title ?? outcome.operationId}</span>
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {operation ? <>Estimated: {estimateText(operation.gain)} · </> : null}
              Measured: {freed === null ? "not measured" : freed >= 0 ? `${formatBytes(freed)} freed` : `grew ${formatBytes(-freed)}`}
            </span>
          </div>
          {outcome.reason ? <p className="pl-6 text-xs text-muted-foreground">{outcome.reason}</p> : null}
          {outcome.output ? <details className="pl-6 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none hover:text-foreground">Output</summary>
            <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-surface-recessed px-3 py-2 font-mono text-[11px] text-foreground">{outcome.output}</pre>
          </details> : null}
        </li>;
      })}
    </ul> : null}
    {!running ? <p className="text-xs text-muted-foreground">Scan again to see the machine as it is now. A new cleanup always needs a new dry run.</p> : null}
  </Panel>;
}
