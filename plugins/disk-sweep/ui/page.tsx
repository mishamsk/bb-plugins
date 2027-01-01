// Owner: C. Disk Sweep page. Talks to the server only through `uiContract` and refreshes on the
// `stateChannel` realtime signal. Nothing scans, plans or applies without a click.
import { experimental_useRpcQuery as useRpcQuery, useBbNavigate, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "../components/ui/button.tsx";
import { Icon } from "../components/ui/icon.tsx";
import { cn } from "../lib/utils.ts";
import { stateChannel, uiContract } from "../src/shared/contract.ts";
import type { Item, Machine, MachineFreeSpace, MachineState, Operation } from "../src/shared/model.ts";
import { limits } from "../src/shared/settings.ts";
import { DockerPanel } from "./docker.tsx";
import { ItemSections } from "./items.tsx";
import {
  adoptPlanSelection, applyArchivedShortcut, chooseAction, clearItems, isForceAction, overlaps, planView, reconcileSelection, scanView, selectView, selectionTotals, stateForVisit, toggleItem, toSelections,
  type ApplyRequest, type ArchivedShortcut, type SelectionMap, type StorageView,
} from "./logic.ts";
import { MachinePicker, ScanControl } from "./machines.tsx";
import { Overview } from "./overview.tsx";
import { Banner, wrapAnywhere } from "./primitives.tsx";
import { PlanReview, RunOutcome, SelectionBar, SelectionSummary } from "./review.tsx";

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function useNow(fast: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), fast ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [fast]);
  return now;
}

export function DiskSweepPage() {
  const rpc = useRpc<typeof uiContract>();
  const navigate = useBbNavigate();
  const machines = useRpcQuery({ contract: uiContract, method: "machines", input: null });
  // Free space from dysk, read without a scan; the server refreshes it in the background.
  const freeSpace = useRpcQuery({ contract: uiContract, method: "freeSpace", input: {} });
  const [machineId, setMachineId] = useState<string | null>(null);
  const [state, setState] = useState<MachineState | null>(null);
  const [stateError, setStateError] = useState<string | null>(null);
  const [busy, setBusy] = useState<null | "scan" | "dryRun" | "apply" | "discard">(null);
  const [actionError, setActionError] = useState<{ kind: "scan" | "dryRun" | "apply" | "discard"; text: string } | null>(null);
  const [choices, setSelection] = useState<SelectionMap>(new Map());
  // Refusals can refer to rows no longer in inventory. Reconcile only when editing again.
  const selection = useMemo(() => state?.plan ? choices : reconcileSelection(choices, state?.report ?? null), [choices, state?.plan, state?.report]);
  // Titles of the operations sent to Apply, for the outcome once the server drops the plan.
  const [applied, setApplied] = useState<Map<string, Operation>>(new Map());
  const [hiddenRun, setHiddenRun] = useState<string | null>(null);
  const current = useRef<string | null>(null);
  current.current = machineId;

  const revision = useRef(0);
  const visit = useRef<ReturnType<typeof stateForVisit> | null>(null);
  const selectMachine = (id: string) => {
    ++revision.current;
    visit.current = stateForVisit(Date.now());
    setMachineId(id); setState(null); setStateError(null); setActionError(null); setBusy(null);
    setSelection(new Map()); setApplied(new Map()); setHiddenRun(null);
  };
  const accept = useCallback((next: MachineState) => {
    if (!visit.current) return;
    setState(visit.current(next));
    setStateError(null);
  }, []);
  const load = useCallback(async (id: string) => {
    const request = ++revision.current;
    try {
      const next = await rpc.call("state", { machineId: id });
      if (request === revision.current && current.current === id) accept(next);
    } catch (error) {
      if (request === revision.current && current.current === id) setStateError(message(error));
    }
  }, [rpc, accept]);

  useEffect(() => {
    if (machineId) void load(machineId);
  }, [machineId, load]);

  useRealtime(stateChannel, payload => {
    const id = (payload as { machineId?: unknown } | null)?.machineId;
    if (machineId && (id === undefined || id === machineId)) void load(machineId);
  });

  // Fallback while a job runs, in case a realtime signal is missed. Reads state only.
  const active = state?.scan.state === "running" || state?.run?.state === "running";
  useEffect(() => {
    if (!active || !machineId) return;
    const timer = setInterval(() => void load(machineId), 4000);
    return () => clearInterval(timer);
  }, [active, machineId, load]);

  // Restore the held choices on entry, including refusals. Keep them when Back drops the token.
  const scanId = state?.report?.scanId ?? null;
  const token = state?.plan?.token ?? null;
  useLayoutEffect(() => { setSelection(new Map()); }, [scanId]);
  useLayoutEffect(() => {
    if (state?.plan) setSelection(current => adoptPlanSelection(current, state.plan, state.report, machineId));
    else setSelection(current => reconcileSelection(current, state?.report ?? null));
  }, [machineId, scanId, token]);

  const now = useNow(active);
  const machine = machines.data?.machines.find(entry => entry.id === machineId) ?? null;

  const run = async (kind: NonNullable<typeof busy>, call: () => Promise<MachineState | null>) => {
    if (!machineId) return;
    const entry = visit.current;
    const request = ++revision.current;
    setBusy(kind); setActionError(null);
    try {
      const next = await call();
      if (next && visit.current === entry) {
        // A realtime update may already have replaced the response (even consumed its token).
        if (request === revision.current) accept(next);
        else await load(machineId);
      }
    } catch (error) {
      if (visit.current === entry) {
        setActionError({ kind, text: message(error) });
        void load(machineId);
      }
    } finally { if (visit.current === entry) setBusy(null); }
  };

  const onScan = () => run("scan", () => rpc.call("startScan", { machineId: machineId! }));
  const onCancel = () => run("scan", () => rpc.call("cancelScan", { machineId: machineId! }));
  const onDryRun = () => run("dryRun", async () => {
    const report = state?.report;
    if (!report) return null;
    const plan = await rpc.call("dryRun", { machineId: machineId!, scanId: report.scanId, selections: toSelections(selection) });
    return state ? { ...state, plan } : null;
  });
  // Applies exactly the confirmed token on the confirmed machine, and only while that is still the
  // plan this page shows for the selected machine.
  const latest = useRef(state);
  latest.current = state;
  const onApply = (request: ApplyRequest) => run("apply", async () => {
    const plan = latest.current?.plan;
    if (current.current !== request.machineId || latest.current?.machineId !== request.machineId || plan?.token !== request.token || plan.operations.length !== request.confirmCount) {
      throw new Error("The dry run changed before Apply was sent. Review the current dry run and confirm again.");
    }
    setApplied(new Map(plan.operations.map(operation => [operation.id, operation])));
    return rpc.call("apply", request);
  });
  const onDiscard = () => {
    if (machineId && token) void run("discard", () => rpc.call("discardPlan", { machineId, token }));
  };

  return <DiskSweepView
    machines={machines.data?.machines} machinesLoading={machines.isLoading} machinesError={machines.error?.message ?? null}
    freeSpace={freeSpace.data?.machines} freeSpaceLoading={freeSpace.isLoading}
    machineId={machineId} machine={machine} onSelectMachine={selectMachine}
    state={state} stateError={stateError} busy={busy} actionError={actionError} now={now}
    selection={selection} setSelection={setSelection} applied={applied}
    hiddenRun={hiddenRun} onHideRun={setHiddenRun}
    onScan={onScan} onCancel={onCancel} onDryRun={onDryRun} onApply={onApply} onDiscard={onDiscard}
    onOpenThread={threadId => navigate.toThread(threadId)} />;
}

export type DiskSweepViewProps = {
  machines: Machine[] | undefined; machinesLoading: boolean; machinesError: string | null;
  freeSpace: MachineFreeSpace[] | undefined; freeSpaceLoading: boolean;
  machineId: string | null; machine: Machine | null; onSelectMachine: (id: string) => void;
  state: MachineState | null; stateError: string | null;
  busy: null | "scan" | "dryRun" | "apply" | "discard"; actionError: { kind: "scan" | "dryRun" | "apply" | "discard"; text: string } | null; now: number;
  selection: SelectionMap; setSelection: (update: (current: SelectionMap) => SelectionMap) => void;
  applied: Map<string, Operation>; hiddenRun: string | null; onHideRun: (runId: string) => void;
  onScan: () => void; onCancel: () => void; onDryRun: () => void; onApply: (request: ApplyRequest) => void; onDiscard: () => void;
  onOpenThread: (threadId: string) => void;
};

/** The whole page from plain props, so it renders the same with fixtures as with the server. */
export function DiskSweepView(props: DiskSweepViewProps) {
  const { state, selection, setSelection, busy, now } = props;
  const report = state?.report ?? null;
  const scan = scanView(state);
  const scanning = scan.kind === "running";
  const run = state?.run;
  const running = run?.state === "running";
  // The server retains the last run even across subsequent scans.
  const consumed = !!run && !!report && run.startedAt >= report.finishedAt && !state?.plan;
  const locked = scanning || running || (busy !== null && busy !== "discard") || consumed;
  const totals = useMemo(() => selectionTotals(report, selection), [report, selection]);
  const overlap = useMemo(() => overlaps(report?.items.filter(item => selection.has(item.id) && !isForceAction(selection.get(item.id)!)) ?? []), [report, selection]);
  const plan = state?.plan ? planView(state.plan, report, selection, props.machineId) : null;
  const dryRunBlocker = !report ? "Scan first." : scanning ? "Wait for the scan to finish." : running ? "Wait for the current run to finish."
    : consumed ? "Scan again before another dry run." : selection.size === 0 ? "Select at least one row." : selection.size > limits.maxSelections ? `Select at most ${limits.maxSelections}.` : null;
  const canDryRun = dryRunBlocker === null;
  const update = (change: (current: SelectionMap) => SelectionMap) => setSelection(change);
  const handlers = {
    onToggle: (item: Item, on: boolean) => update(current => toggleItem(current, item, on)),
    onAction: (item: Item, actionId: string) => update(current => chooseAction(current, item, actionId)),
    onSelectAll: (items: Item[], view?: StorageView) => update(current => selectView(current, items, view ?? "all")),
    onClear: (items: Item[]) => update(current => clearItems(current, items)),
    onShortcut: (shortcut: ArchivedShortcut) => { if (report) update(current => applyArchivedShortcut(current, report, shortcut)); },
    onOpenThread: props.onOpenThread,
  };
  const step = !props.machineId ? 1 : !report ? 2 : 3;
  // A recent result can outlive its report. A later scan takes precedence even if it failed.
  const showResult = run && !plan && !scanning && run.runId !== props.hiddenRun
    && run.startedAt >= (state?.scan.startedAt ?? 0) && (!report || consumed);
  const outcome = running || showResult ? run : null;
  const screen = plan?.plan.token ?? outcome?.runId ?? null;
  const inventory = useRef<HTMLDivElement>(null);
  const scanButton = useRef<HTMLButtonElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const returnTo = useRef<{ top: number; focus: HTMLElement | null } | null>(null);
  useLayoutEffect(() => {
    if (screen && detail.current) {
      if (!returnTo.current || outcome) returnTo.current = { top: 0, focus: outcome ? scanButton.current : null };
      detail.current.scrollTop = 0;
      detail.current.querySelector("h2")?.focus({ preventScroll: true });
    } else if (returnTo.current && inventory.current) {
      inventory.current.scrollTop = returnTo.current.top;
      const button = returnTo.current.focus;
      (button?.isConnected && !button.matches(":disabled") ? button : inventory.current).focus({ preventScroll: true });
      if (button === scanButton.current) button?.scrollIntoView({ block: "nearest" });
      returnTo.current = null;
    }
  }, [screen]);
  const dryRun = () => {
    returnTo.current = { top: inventory.current?.scrollTop ?? 0, focus: document.activeElement instanceof HTMLElement ? document.activeElement : null };
    props.onDryRun();
  };
  const viewport = cn("@container h-full min-w-0 w-full overflow-y-auto", wrapAnywhere);
  return <>
    {screen ? <div className="@container flex h-full min-w-0 w-full flex-col">
      {!running ? <div className="mx-auto flex w-full max-w-4xl shrink-0 flex-wrap items-center gap-2 px-3 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))] @min-[40rem]:px-6">
        <Button className="min-h-11 w-full @min-[32rem]:w-auto" variant={plan ? "outline" : "default"}
          disabled={!!plan && (busy !== null || scanning)}
          onClick={outcome ? () => props.onHideRun(outcome.runId) : props.onDiscard}>
          <Icon name="ArrowLeft" />{plan ? "Back to selection" : "Back to scan"}
        </Button>
        {plan ? <p className="text-xs text-muted-foreground">Discards this dry run and keeps your choices.</p> : null}
      </div> : null}
      <div ref={detail} className="min-h-0 flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
        <div className={cn("mx-auto w-full max-w-4xl space-y-4 px-3 pb-4 pt-2 @min-[40rem]:px-6", wrapAnywhere)}>
          {props.stateError ? <Banner tone="critical" title="Could not refresh this machine">{props.stateError}</Banner> : null}
          {plan ? <PlanReview key={plan.plan.token} view={plan} report={report} machineId={props.machineId} machine={props.machine}
            busy={busy !== null || running || scanning} error={props.actionError?.text ?? null}
            onApply={props.onApply} onDryRunAgain={canDryRun ? props.onDryRun : null} /> : null}
          {outcome ? <RunOutcome run={outcome} machine={props.machine} operations={props.applied} now={now} /> : null}
        </div>
      </div>
    </div> : null}
    <div ref={inventory} hidden={!!screen} tabIndex={-1} aria-label="Disk Sweep selection" className={viewport}>
      <div className="mx-auto w-full max-w-6xl space-y-5 px-4 pb-8 pt-5 @min-[40rem]:px-6">
        <header className="space-y-3">
          <div className="space-y-1">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">Disk Sweep</h1>
          </div>
          <Steps current={step} />
        </header>

        <section aria-label="Machine and scan" className="space-y-4 rounded-xl border border-border bg-card p-4 @min-[40rem]:p-5">
          <MachinePicker machines={props.machines} loading={props.machinesLoading} error={props.machinesError} selected={props.machineId} onSelect={props.onSelectMachine}
            freeSpace={props.freeSpace} freeSpaceLoading={props.freeSpaceLoading} now={now} />
          {props.machineId ? <ScanControl buttonRef={scanButton} machine={props.machine} state={state} busy={busy === "scan"} now={now} onScan={props.onScan} onCancel={props.onCancel} /> : null}
          {props.stateError ? <Banner tone="critical" title="Could not read this machine's state">{props.stateError}</Banner> : null}
          {props.actionError?.kind === "scan" ? <Banner tone="critical" title="The scan did not start">{props.actionError.text}</Banner> : null}
        </section>

        {consumed ? <Banner tone="info" title="Scan again before another dry run." /> : null}
        {props.machineId && !report && scan.kind !== "running" && !props.stateError && state ? <EmptyScan /> : null}

        {report ? <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 @min-[60rem]:grid-cols-[minmax(0,1fr)_19rem]">
          <div className="min-w-0 space-y-4">
            <Overview report={report} stale={scanning} />
            {report.docker ? <DockerPanel docker={report.docker} items={report.items} selection={selection} disabled={locked} onToggle={handlers.onToggle} /> : null}
            <ItemSections report={report} selection={selection} overlap={overlap} disabled={locked} handlers={handlers} />
          </div>
          <div className="space-y-4 @min-[60rem]:sticky @min-[60rem]:top-4">
            <SelectionSummary totals={totals} count={selection.size} canDryRun={canDryRun && !locked} dryRunBlocker={dryRunBlocker}
              busy={busy === "dryRun"} error={props.actionError?.kind === "dryRun" ? props.actionError.text : null}
              onDryRun={dryRun} onClear={() => setSelection(() => new Map())} />
          </div>
          <SelectionBar count={consumed ? 0 : selection.size} totals={totals} canDryRun={canDryRun && !locked} busy={busy === "dryRun"} onDryRun={dryRun} />
        </div> : null}
      </div>
    </div>
  </>;
}

/** The nav badge: machines below their low-space threshold by the last dysk reading, if any. */
export function useLowSpaceBadge() {
  const { data } = useRpcQuery({ contract: uiContract, method: "badge", input: null });
  const count = data?.count ?? 0;
  return count > 0 ? { count, tone: "warning" as const, label: `${count} machine${count === 1 ? "" : "s"} low on space` } : null;
}

function EmptyScan() {
  return <div className="rounded-xl border border-dashed border-border px-6 py-10 text-center">
    <p className="text-sm font-medium text-foreground">Ready to scan</p>
  </div>;
}

const stepNames = ["Machine", "Scan", "Select", "Dry run", "Apply"];

function Steps({ current }: { current: number }) {
  return <ol aria-label="Progress" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
    {stepNames.map((name, index) => {
      const number = index + 1;
      return <Step key={name} number={number} current={current} last={number === stepNames.length}>{name}</Step>;
    })}
  </ol>;
}

function Step({ number, current, last, children }: { number: number; current: number; last: boolean; children: ReactNode }) {
  const state = number < current ? "done" : number === current ? "current" : "next";
  return <li aria-current={state === "current" ? "step" : undefined} className="flex items-center gap-2">
    <span className={cn("grid size-5 place-items-center rounded-full border font-mono text-[10px]",
      state === "current" ? "border-foreground bg-foreground text-background" : state === "done" ? "border-foreground/40 text-foreground" : "border-border text-muted-foreground")}>{number}</span>
    <span className={state === "next" ? "text-muted-foreground" : "font-medium text-foreground"}>{children}</span>
    {last ? null : <span aria-hidden className="h-px w-4 bg-border @min-[40rem]:w-8" />}
  </li>;
}
