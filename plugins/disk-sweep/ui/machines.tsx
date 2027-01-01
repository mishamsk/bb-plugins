// Owner: C. Manual machine choice and the Scan control. Nothing scans until the user presses Scan.
import { Button } from "../components/ui/button.tsx";
import { Icon } from "../components/ui/icon.tsx";
import { cn } from "../lib/utils.ts";
import type { Machine, MachineFreeSpace, MachineState } from "../src/shared/model.ts";
import { ago, formatBytes, formatDuration, freeSpaceText, isMacPlatform, platformName, scanView } from "./logic.ts";
import { Banner, Eyebrow, Panel, Spinner, Tag, useHelp } from "./primitives.tsx";

export function MachinePicker({ machines, loading, error, selected, onSelect, freeSpace, freeSpaceLoading, now }: {
  machines: Machine[] | undefined; loading: boolean; error: string | null; selected: string | null; onSelect: (id: string) => void;
  /** Last dysk reading per machine, read without a scan. */
  freeSpace: MachineFreeSpace[] | undefined; freeSpaceLoading: boolean; now: number;
}) {
  const spaceOf = new Map(freeSpace?.map(row => [row.machineId, row]));
  return <fieldset className="min-w-0 space-y-2">
    <legend className="mb-2 text-sm font-medium text-foreground">Machine</legend>
    {error ? <Banner tone="critical" title="Machines could not be listed">{error}</Banner> : null}
    {loading && !machines ? <p className="text-xs text-muted-foreground">Loading machines…</p> : null}
    {machines && machines.length === 0 ? <p className="text-xs text-muted-foreground">No machines are registered with bb.</p> : null}
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2 @min-[36rem]:grid-cols-2 @min-[64rem]:grid-cols-3">
      {machines?.map(machine => <label key={machine.id} className={cn(
        "flex min-h-14 min-w-0 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 transition-colors focus-within:ring-1 focus-within:ring-ring",
        selected === machine.id ? "border-foreground/60 bg-state-active" : "border-border hover:bg-state-hover",
      )}>
        <Icon name={isMacPlatform(machine.platform) ? "Laptop" : "Server"} className="size-5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">{machine.name}</span>
          {machine.name !== machine.id ? <span className="block truncate font-mono text-[11px] text-muted-foreground">{machine.id}</span> : null}
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span aria-hidden className={cn("inline-block size-1.5 rounded-full", machine.connected ? "bg-success" : "bg-muted-foreground/50")} />
            {machine.connected ? "Online" : "Offline"}{machine.platform ? ` · ${platformName(machine.platform)}` : ""}
          </span>
          <FreeSpaceLine row={spaceOf.get(machine.id)} loading={freeSpaceLoading} now={now} />
        </span>
        <input type="radio" name="disk-sweep-machine" value={machine.id} checked={selected === machine.id}
          onChange={() => onSelect(machine.id)} className="size-4 shrink-0 accent-foreground" />
      </label>)}
    </div>
  </fieldset>;
}


export function ScanControl({ buttonRef, machine, state, busy, now, onScan, onCancel }: {
  buttonRef: React.Ref<HTMLButtonElement>; machine: Machine | null; state: MachineState | null; busy: boolean; now: number; onScan: () => void; onCancel: () => void;
}) {
  const view = scanView(state);
  const report = state?.report ?? null;
  const running = view.kind === "running";
  const disabledReason = !machine ? "Choose a machine first." : !machine.connected ? "This machine is offline. Reconnect it to scan." : null;
  const help = useHelp("scanning", <>
    <p>Measures this machine's disk, caches, old versions, worktrees, thread storage, developer artifacts, Docker and Trash. Nothing is scanned automatically.</p>
    <p>Scanning deletes nothing you can select here, but asking each tool for its paths can let it write its own logs, and gt Worktrees may drop its own expired records.</p>
  </>);
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-3">
      {running
        ? <Button variant="outline" onClick={onCancel} disabled={busy}><Icon name="Square" />Cancel scan</Button>
        : <Button ref={buttonRef} className="scroll-my-4" onClick={onScan} disabled={busy || disabledReason !== null} aria-describedby="disk-sweep-scan-hint">
          <Icon name="ScanSearch" />{report ? "Scan again" : "Scan"}
        </Button>}
      <p id="disk-sweep-scan-hint" className="text-xs text-muted-foreground">
        {disabledReason ?? (report
          ? <>Last scan {ago(report.finishedAt, now)} · took {formatDuration(report.finishedAt - report.startedAt)}. A new scan discards the selection and any dry run.</>
          : "Not scanned yet")}
      </p>
      {help.button}
    </div>
    {help.text}
    {running ? <ScanProgress progress={view.progress} startedAt={view.startedAt} now={now} hasPrevious={view.hasPrevious} /> : null}
    {view.kind === "failed" ? <Banner tone="critical" title="The scan failed">{view.error ?? "No reason was given."}{view.hasPrevious ? " The results below are from the previous scan." : ""}</Banner> : null}
    {view.kind === "cancelled" ? <Banner tone="info" title="Scan cancelled">{view.hasPrevious ? "The results below are from the previous scan." : "Nothing was measured."}</Banner> : null}
  </div>;
}

function ScanProgress({ progress, startedAt, now, hasPrevious }: { progress: string | null; startedAt: number | null; now: number; hasPrevious: boolean }) {
  return <Panel as="div" className="space-y-2 px-4 py-3">
    <div role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-foreground">
      <Spinner className="text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{progress ?? "Starting the scan…"}</span>
      {startedAt ? <Tag>{formatDuration(now - startedAt)}</Tag> : null}
    </div>
    <div className="h-1 overflow-hidden rounded-full bg-surface-recessed" aria-hidden>
      <div className="h-full w-1/3 rounded-full bg-foreground/40 motion-safe:animate-pulse" />
    </div>
    {hasPrevious ? <Eyebrow>Results below are from the previous scan</Eyebrow> : null}
  </Panel>;
}

function FreeSpaceLine({ row, loading, now }: { row: MachineFreeSpace | undefined; loading: boolean; now: number }) {
  const details = [
    row?.readAt ? `Read by dysk ${ago(row.readAt, now)}` : null,
    row?.error ? `Last read failed: ${row.error}` : null,
    typeof row?.lowSpaceBytes === "number" ? `Low below ${formatBytes(row.lowSpaceBytes)}` : null,
  ].filter(Boolean).join(" · ");
  return <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground" title={details || undefined}>
    <span className="truncate tabular-nums">{freeSpaceText(row, loading)}</span>
    {row?.low ? <Tag tone="warning">Low space</Tag> : null}
  </span>;
}
