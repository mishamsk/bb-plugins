// Owner: C. Main volume, Trash, local snapshots, uncovered space and scan coverage.
import { useMemo } from "react";
import { cn } from "../lib/utils.ts";
import type { Report } from "../src/shared/model.ts";
import { allocatedTotal, availableCleanup, compactSum, formatBytes, headline, type Available, groupLabel, scanProblems, sectionOrder } from "./logic.ts";
import { Banner, Eyebrow, Meter, Mono, Panel, Stat, Tag, useHelp } from "./primitives.tsx";

export function Overview({ report, stale }: { report: Report; stale: boolean }) {
  return <div className="space-y-4">
    <Coverage report={report} stale={stale} />
    <AvailablePanel report={report} />
    <VolumePanel report={report} />
    <UncoveredPanel report={report} />
  </div>;
}

function Coverage({ report, stale }: { report: Report; stale: boolean }) {
  const problems = scanProblems(report);
  if (stale) return <Banner tone="info" title="These results are from the previous scan">They stay visible until the new scan finishes. Select and dry run after it completes.</Banner>;
  if (!problems.partial) return null;
  return <Banner tone="warning" title="Partial results">
    <ul className="mt-1 space-y-1">
      {problems.sources.map(source => <li key={source.source}>
        <span className="font-medium text-foreground">{sectionOrder.find(section => section.id === source.source)?.title ?? groupLabel(source.source)}</span>
        {" "}· {source.state}{source.message ? `: ${source.message}` : ""}
      </li>)}
      {problems.tools.map(tool => <li key={tool.tool}>
        <span className="font-medium text-foreground">{tool.tool}</span> · {tool.state === "missing" ? "required but not found; set its path in the plugin's Machines setting" : tool.message ?? tool.state}
      </li>)}
      {report.volume === null ? <li>The main volume could not be read.</li> : null}
      {report.volume !== null && report.uncovered === null ? <li>Uncovered space could not be computed.</li> : null}
      {problems.errors.map((error, index) => <li key={index}>{error}</li>)}
    </ul>
  </Banner>;
}

const excludedText: Record<Available["excluded"][number]["key"], string> = {
  idle: "storage of idle open threads",
  individual: "to decide one by one",
  force: "need Force remove",
  blocked: "in use or protected",
  report: "report only",
};

function AvailablePanel({ report }: { report: Report }) {
  const available = useMemo(() => availableCleanup(report), [report]);
  const { total } = available;
  const { value, hint } = headline(total);
  const help = useHelp("available cleanup", <>
    <p>An estimate of what Select all eligible would free, whatever is selected now. "Up to" and ≤ mean the tool decides what it removes. Free space may change by less, for example while snapshots still hold the files.</p>
    <p>Rows listed as not in this estimate are never added to it. Idle threads are selected in the Idle view of Thread storage. Rows to decide one by one include worktrees you keep and unverified releases.</p>
  </>);
  return <Panel className="space-y-4 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-available">
    <div className="space-y-1">
      <div className="flex items-center gap-2"><h2 id="disk-sweep-available" className="text-base font-semibold text-foreground">Available cleanup</h2>{help.button}</div>
      <p className="font-mono text-3xl font-semibold tabular-nums leading-tight text-foreground">{value}</p>
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      {help.text}
    </div>
    {available.categories.length > 0 ? <dl className="space-y-1 text-sm">
      {available.categories.map(({ id, title, sum }) => <div key={id} className="flex flex-wrap items-baseline justify-between gap-x-3">
        <dt className="text-foreground">{title} <span className="text-xs text-muted-foreground">· {sum.count} row{sum.count === 1 ? "" : "s"}</span></dt>
        <dd className="font-mono tabular-nums text-foreground">{compactSum(sum)}</dd>
      </div>)}
    </dl> : <p className="text-sm text-muted-foreground">No routine cleanup is available now.</p>}
    {available.excluded.length > 0 || total.unknownCount > 0 ? <div className="space-y-1.5">
      <Eyebrow>Not in this estimate</Eyebrow>
      <ul className="space-y-1 text-xs text-muted-foreground">
        {total.unknownCount > available.overlapping ? <li>{total.unknownCount - available.overlapping} eligible without a size estimate</li> : null}
        {available.overlapping > 0 ? <li>{available.overlapping} eligible that partly overlap another row</li> : null}
        {available.excluded.map(entry => <li key={entry.key}><span className="font-mono tabular-nums text-foreground">{formatBytes(entry.bytes)}</span> · {entry.count} row{entry.count === 1 ? "" : "s"}: {excludedText[entry.key]}</li>)}
      </ul>
    </div> : null}
  </Panel>;
}

function VolumePanel({ report }: { report: Report }) {
  const { volume, snapshots, uncovered, extraCapacity: extra } = report;
  const extraShown = !!extra && extra.state !== "not-applicable";
  const trash = report.items.filter(item => item.source === "trash");
  const trashTotal = allocatedTotal(trash);
  const inventoried = uncovered?.inventoriedBytes ?? 0;
  const outside = uncovered?.uncoveredBytes ?? null;
  const help = useHelp("the main volume", <>
    <p>Available is what dysk reports for your user. Trash is report only: empty it in Finder or your file manager.</p>
    {extraShown ? <p>macOS may free is an estimate: what macOS says it could make available for important files, beyond Available. It can include cached files and the same space as the snapshots, changes between scans, and macOS decides when to free it. It is never added to Available or to the cleanup estimate.</p> : null}
    <p>The snapshot size is a lower bound: space only the snapshots hold. macOS can reclaim it, so it is not added to Available.</p>
  </>);
  return <Panel className="space-y-4 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-volume">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <div className="flex items-center gap-2"><h2 id="disk-sweep-volume" className="text-base font-semibold text-foreground">Main volume</h2>{help.button}</div>
      {volume ? <span className="text-xs text-muted-foreground"><Mono>{volume.mount}</Mono> · {volume.filesystem}</span> : null}
    </div>
    {help.text}
    {volume ? <>
      <Meter total={volume.totalBytes} label={`${formatBytes(volume.usedBytes)} used of ${formatBytes(volume.totalBytes)}`} segments={[
        { key: "inventoried", bytes: Math.min(inventoried, volume.usedBytes), className: "bg-foreground/70", label: `Inventoried ${formatBytes(inventoried)}` },
        { key: "outside", bytes: outside ?? Math.max(0, volume.usedBytes - inventoried), className: "bg-foreground/25", label: `Uncovered ${formatBytes(outside)}` },
      ]} />
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <LegendDot className="bg-foreground/70" label="Inventoried" />
        <LegendDot className="bg-foreground/25" label="Uncovered" />
        <LegendDot className="bg-surface-recessed ring-1 ring-border" label="Available" />
      </div>
      <div className={cn("grid gap-4 @min-[32rem]:grid-cols-2", extraShown ? "@min-[56rem]:grid-cols-3" : "@min-[56rem]:grid-cols-4")}>
        <Stat label="Used" value={formatBytes(volume.usedBytes)} hint={`of ${formatBytes(volume.totalBytes)}`} />
        <Stat label="Available" value={formatBytes(volume.availableBytes)} />
        {extraShown ? <Stat label="macOS may free" value={extra.bytes === null ? "Unavailable" : `≈ ${formatBytes(extra.bytes)}`} hint={extra.message} /> : null}
        <Stat label="Trash" value={trash.length === 0 ? "Not read" : trashTotal.unmeasured === trash.length ? "Unknown" : formatBytes(trashTotal.bytes)}
          hint={trash.length === 0 ? "No Trash was reported" : trashTotal.unmeasured > 0 ? `${trashTotal.unmeasured} unreadable, not counted` : undefined} />
        <SnapshotStat snapshots={snapshots} />
      </div>
    </> : <p className="text-sm text-muted-foreground">dysk could not read the volume holding the home folder.</p>}
  </Panel>;
}

function SnapshotStat({ snapshots }: { snapshots: Report["snapshots"] }) {
  if (snapshots.state === "not-applicable") return <Stat label="Local snapshots" value="—" hint="Not used on this platform" />;
  if (snapshots.state === "error") return <Stat label="Local snapshots" value="Unknown" tone="warning" hint={snapshots.message ?? "Could not be read"} />;
  const count = snapshots.count === null ? "Unknown count" : `${snapshots.count} snapshot${snapshots.count === 1 ? "" : "s"}`;
  if (snapshots.privateBytes === null) return <Stat label="Local snapshots" value="Unknown" hint={<>{count}. Size not readable{snapshots.message ? `: ${snapshots.message}` : ""}</>} />;
  return <Stat label="Local snapshots" value={`≥ ${formatBytes(snapshots.privateBytes)}`}
    hint={`${count} · lower bound`} />;
}

function LegendDot({ className, label }: { className: string; label: string }) {
  return <span className="inline-flex items-center gap-1.5"><span aria-hidden className={`inline-block size-2.5 rounded-sm ${className}`} />{label}</span>;
}

function UncoveredPanel({ report }: { report: Report }) {
  const { uncovered } = report;
  const help = useHelp("uncovered space", <p>Used space outside everything listed below. It is not a cleanup estimate; it is shown so nothing large stays hidden. Inventoried counts shared paths once.</p>);
  if (!uncovered) return null;
  const largestTop = uncovered.largest[0]?.bytes ?? 0;
  return <Panel className="space-y-4 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-uncovered">
    <div className="space-y-1">
      <div className="flex items-center gap-2"><h2 id="disk-sweep-uncovered" className="text-base font-semibold text-foreground">Uncovered space</h2>{help.button}</div>
      {help.text}
    </div>
    <div className="grid gap-4 @min-[32rem]:grid-cols-3">
      <Stat label="Used" value={formatBytes(uncovered.usedBytes)} />
      <Stat label="Inventoried" value={formatBytes(uncovered.inventoriedBytes)} />
      {uncovered.uncoveredBytes === null
        ? <Stat label="Uncovered" value="Unavailable" tone="warning" hint="Inventory exceeds used space, so the balance is not shown" />
        : <Stat label="Uncovered" value={formatBytes(uncovered.uncoveredBytes)} />}
    </div>
    {uncovered.largest.length > 0 ? <div className="space-y-2">
      <Eyebrow>Largest uncovered paths</Eyebrow>
      <ol className="space-y-1.5">
        {uncovered.largest.map(entry => <li key={entry.path} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1">
          <Mono className="truncate @max-[32rem]:whitespace-normal">{entry.path}</Mono>
          <span className="font-mono text-xs tabular-nums text-foreground">{formatBytes(entry.bytes)}</span>
          <div className="col-span-2 h-1 overflow-hidden rounded-full bg-surface-recessed" aria-hidden>
            <div className="h-full rounded-full bg-foreground/35" style={{ width: `${largestTop ? Math.max(1, (entry.bytes / largestTop) * 100) : 0}%` }} />
          </div>
        </li>)}
      </ol>
      <p className="text-xs text-muted-foreground">
        {uncovered.remainderBytes === null ? "Remainder unavailable." : `Remainder in smaller paths: ${formatBytes(uncovered.remainderBytes)}.`}
      </p>
    </div> : null}
    {uncovered.gaps.length > 0 ? <details className="text-xs text-muted-foreground">
      <summary className="cursor-pointer font-medium text-foreground">{uncovered.gaps.length} area{uncovered.gaps.length === 1 ? "" : "s"} could not be read <Tag>no size assumed</Tag></summary>
      <ul className="mt-2 space-y-1">{uncovered.gaps.map(gap => <li key={gap.path}><Mono>{gap.path}</Mono> · {gap.reason}</li>)}</ul>
    </details> : null}
  </Panel>;
}
