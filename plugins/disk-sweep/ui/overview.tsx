// Owner: C. Main volume, Trash, local snapshots, uncovered space and scan coverage.
import type { Report } from "../src/shared/model.ts";
import { allocatedTotal, formatBytes, groupLabel, scanProblems, sectionOrder } from "./logic.ts";
import { Banner, Eyebrow, Meter, Mono, Panel, Stat, Tag } from "./primitives.tsx";

export function Overview({ report, stale }: { report: Report; stale: boolean }) {
  return <div className="space-y-4">
    <Coverage report={report} stale={stale} />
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

function VolumePanel({ report }: { report: Report }) {
  const { volume, snapshots, uncovered } = report;
  const trash = report.items.filter(item => item.source === "trash");
  const trashTotal = allocatedTotal(trash);
  const inventoried = uncovered?.inventoriedBytes ?? 0;
  const outside = uncovered?.uncoveredBytes ?? null;
  return <Panel className="space-y-4 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-volume">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2 id="disk-sweep-volume" className="text-base font-semibold text-foreground">Main volume</h2>
      {volume ? <span className="text-xs text-muted-foreground"><Mono>{volume.mount}</Mono> · {volume.filesystem}</span> : null}
    </div>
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
      <div className="grid gap-4 @min-[32rem]:grid-cols-2 @min-[56rem]:grid-cols-4">
        <Stat label="Used" value={formatBytes(volume.usedBytes)} hint={`of ${formatBytes(volume.totalBytes)}`} />
        <Stat label="Available" value={formatBytes(volume.availableBytes)} hint="To this user, as dysk reports it" />
        <Stat label="Trash" value={trash.length === 0 ? "Not read" : trashTotal.unmeasured === trash.length ? "Unknown" : formatBytes(trashTotal.bytes)}
          hint={trash.length === 0 ? "No Trash was reported" : trashTotal.unmeasured > 0 ? `${trashTotal.unmeasured} unreadable, not counted` : "Report only. Empty it in Finder or your file manager"} />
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
    hint={<>{count}. A lower bound only snapshots hold; macOS can reclaim it, so it is not added to Available.</>} />;
}

function LegendDot({ className, label }: { className: string; label: string }) {
  return <span className="inline-flex items-center gap-1.5"><span aria-hidden className={`inline-block size-2.5 rounded-sm ${className}`} />{label}</span>;
}

function UncoveredPanel({ report }: { report: Report }) {
  const { uncovered } = report;
  if (!uncovered) return null;
  const largestTop = uncovered.largest[0]?.bytes ?? 0;
  return <Panel className="space-y-4 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-uncovered">
    <div className="space-y-1">
      <h2 id="disk-sweep-uncovered" className="text-base font-semibold text-foreground">Uncovered space</h2>
      <p className="text-xs text-muted-foreground">Used space outside everything listed below. Not a cleanup estimate: shown so nothing large stays hidden.</p>
    </div>
    <div className="grid gap-4 @min-[32rem]:grid-cols-3">
      <Stat label="Used" value={formatBytes(uncovered.usedBytes)} />
      <Stat label="Inventoried" value={formatBytes(uncovered.inventoriedBytes)} hint="Distinct bytes, shared paths counted once" />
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
