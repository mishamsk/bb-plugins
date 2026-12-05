import type { DiskUsage, Filesystem, MachineDisk } from "../contract.ts";
import { ago, bytes, cx } from "./format.ts";
import { ErrorBanner, IconButton, Panel, SetupCard, Skeleton } from "./primitives.tsx";

const barTone = (percent: number) => percent >= 90 ? "bg-destructive" : percent >= 80 ? "bg-warning" : "bg-foreground/60";

export function DiskBar({ fs }: { fs: Filesystem }) {
  const [free, unit] = bytes(fs.availBytes);
  return <div className="space-y-1">
    <div className="flex items-baseline justify-between gap-3 text-[11px]">
      <span className="min-w-0 truncate font-mono text-muted-foreground" title={`${fs.mount}${fs.fsType ? ` · ${fs.fsType}` : ""}${fs.diskType ? ` · ${fs.diskType}` : ""}`}>{fs.mount}</span>
      <span className={cx("shrink-0 font-mono tabular-nums", fs.usedPercent >= 90 ? "text-destructive" : fs.usedPercent >= 80 ? "text-warning-text" : "text-muted-foreground")}>
        {Math.round(fs.usedPercent)}% · {free} {unit} free
      </span>
    </div>
    <div className="h-1.5 overflow-hidden rounded-full bg-surface-recessed" role="meter" aria-label={`${fs.mount} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={fs.usedPercent}>
      <div className={cx("h-full rounded-full", barTone(fs.usedPercent))} style={{ width: `${Math.min(100, fs.usedPercent)}%` }} />
    </div>
  </div>;
}

export function DiskCard({ machine, now, onRefresh, refreshing }: { machine: MachineDisk; now: number; onRefresh: () => void; refreshing: boolean }) {
  const busy = refreshing || machine.refreshing;
  const free = machine.filesystems.reduce((sum, fs) => sum + fs.availBytes, 0);
  const [freeValue, freeUnit] = bytes(free);
  const degraded = machine.status !== "ok";
  const hasData = machine.collectedAt !== null && machine.filesystems.length > 0;
  return <Panel className={cx("flex flex-col gap-3 p-4", degraded && "bg-surface-recessed")}>
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-foreground">{machine.label}</p>
        <p className="text-[11px] text-muted-foreground">
          {busy && !hasData ? "Collecting…" : machine.collectedAt ? `${degraded ? "data from " : ""}${ago(machine.collectedAt, now)}` : "no data yet"}
        </p>
      </div>
      <IconButton icon="refresh" label={`Refresh ${machine.label}`} onClick={onRefresh} spinning={busy} disabled={busy} />
    </div>
    {busy && !hasData ? <div className="space-y-3"><Skeleton className="h-8 w-24" /><Skeleton className="h-2 w-full" /></div> : null}
    {hasData ? <div className={cx("space-y-3", degraded && "opacity-60")}>
      <p className="flex items-baseline gap-1.5">
        <span className="font-mono text-3xl font-semibold leading-none tracking-tight tabular-nums text-foreground">{freeValue}</span>
        <span className="text-xs text-muted-foreground">{freeUnit} free</span>
      </p>
      <div className="space-y-2.5">{machine.filesystems.map(fs => <DiskBar key={fs.mount} fs={fs} />)}</div>
    </div> : null}
    {degraded ? <p className={cx("text-xs", machine.status === "unreachable" ? "text-muted-foreground" : "text-warning-text")}>
      <span className="font-medium">{machine.status === "unreachable" ? "Unreachable" : machine.status === "tool-missing" ? "Tool missing" : "Error"}</span>
      {machine.message ? ` · ${machine.message}` : null}
    </p> : null}
    {!busy && !hasData && !degraded ? <p className="text-xs text-muted-foreground">No local filesystems reported.</p> : null}
  </Panel>;
}

export function DiskPanel({ data, error, now, onRefreshMachine, onRetry, refreshingMachines }: {
  data: DiskUsage | undefined; error: string | null; now: number;
  onRefreshMachine: (label: string) => void; onRetry: () => void; refreshingMachines: ReadonlySet<string>;
}) {
  // Without data the read either failed or has not finished (a hidden page cancels it), never "nothing".
  if (!data && error) {
    return <div className="space-y-2">
      <ErrorBanner title="Disk usage could not be read">{error}</ErrorBanner>
      <button type="button" onClick={onRetry} className="text-xs font-medium text-foreground underline underline-offset-2">Retry</button>
    </div>;
  }
  if (!data) return <div className="grid gap-3 @min-[30rem]/disk:grid-cols-2"><Panel className="p-4"><Skeleton className="h-24" /></Panel><Panel className="p-4"><Skeleton className="h-24" /></Panel></div>;
  if (data.machines.length === 0) {
    return <SetupCard title="Add machines to watch disk space" settings={[]}>
      <p>Set <code className="font-mono text-foreground">diskMachines</code> to a JSON list of machines and their rex host labels.</p>
      {data.suggestions.length > 0 ? <p className="mt-2">Rex hosts here: {data.suggestions.map(label => <code key={label} className="mr-1.5 rounded bg-surface-recessed px-1 font-mono text-foreground">{label}</code>)}</p> : null}
      <pre className="mt-2 overflow-x-auto rounded-lg bg-surface-recessed px-3 py-2 font-mono text-xs text-foreground">{`bb plugin config mission-control set diskMachines '[{"label":"Laptop","rexHost":"${data.suggestions[0] ?? "laptop"}"}]'`}</pre>
    </SetupCard>;
  }
  return <div className="space-y-2">
    {data.error ? <ErrorBanner title="Disk usage could not be collected">{data.error}</ErrorBanner> : null}
    <div className="grid gap-3 @min-[30rem]/disk:grid-cols-2 @min-[52rem]/disk:grid-cols-3">
      {data.machines.map(machine => <DiskCard key={machine.label} machine={machine} now={now}
        refreshing={refreshingMachines.has(machine.label)} onRefresh={() => onRefreshMachine(machine.label)} />)}
    </div>
  </div>;
}
