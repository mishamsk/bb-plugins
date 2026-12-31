import { inInventory, isBranchDecision, type Report } from "../shared/model.ts";

/** Decimal GB with one decimal, the unit disk tools show. */
export function gb(bytes: number | null): string {
  return bytes === null ? "unknown" : `${(bytes / 1e9).toFixed(1)} GB`;
}

/** A bounded plain-text report for the CLI. */
export function formatReport(report: Report, machineName: string): string {
  const lines = [`Disk Sweep report for ${machineName} (${new Date(report.finishedAt).toISOString()})`];
  if (report.volume) {
    const volume = report.volume;
    lines.push(`Volume ${volume.mount}: ${gb(volume.usedBytes)} used of ${gb(volume.totalBytes)}, ${gb(volume.availableBytes)} available`);
  }
  const extra = report.extraCapacity;
  if (extra && extra.state !== "not-applicable") lines.push(`macOS may free: ${extra.bytes === null ? `unavailable (${extra.message})` : `about ${gb(extra.bytes)} more, an estimate not counted as available`}`);
  const snapshots = report.snapshots;
  if (snapshots.state !== "not-applicable") {
    lines.push(`Local Time Machine snapshots: ${snapshots.count ?? "unknown"}${snapshots.count ? `, holding at least ${gb(snapshots.privateBytes)}` : ""}`);
  }
  if (report.shell.message) lines.push(`Shell: ${report.shell.message}`);
  // Images are listed by size under Docker on the page; here they have no size of their own.
  const items = report.items.filter(item => inInventory(item) && item.source !== "docker-images").sort((left, right) => (right.allocatedBytes ?? -1) - (left.allocatedBytes ?? -1));
  if (items.length > 0) {
    lines.push("", "Largest items:");
    for (const item of items.slice(0, 25)) lines.push(`  ${(isBranchDecision(item) ? "Branch" : gb(item.allocatedBytes)).padStart(10)}  ${item.label}${item.group === "bb-artifact" ? " (inside bb folders, already counted there)" : item.disabledReason ? ` (${item.disabledReason})` : ""}`);
    if (items.length > 25) lines.push(`  … and ${items.length - 25} more`);
  }
  const docker = report.docker;
  if (docker) {
    lines.push("", `Docker (${docker.engine}): ${docker.message ?? "sizes inside the engine"}`);
    for (const row of docker.summary) lines.push(`  ${gb(row.bytes).padStart(10)}  ${row.type}, ${gb(row.reclaimableBytes)} reclaimable`);
    for (const disk of docker.physical) lines.push(`  ${gb(disk.bytes).padStart(10)}  ${disk.label} disk on this machine (${disk.path}), not added to the sizes above`);
  }
  const uncovered = report.uncovered;
  if (uncovered) {
    lines.push("", `Uncovered: ${gb(uncovered.uncoveredBytes)} of ${gb(uncovered.usedBytes)} used is outside the items above`);
    for (const entry of uncovered.largest) lines.push(`  ${gb(entry.bytes).padStart(10)}  ${entry.path}`);
    for (const gap of uncovered.gaps) lines.push(`  not measured: ${gap.path} (${gap.reason})`);
  }
  const problems = [
    ...report.sources.filter(source => source.state !== "ok" && source.state !== "disabled").map(source => `${source.source}: ${source.message ?? source.state}`),
    ...report.errors,
  ];
  if (problems.length > 0) lines.push("", "Problems:", ...problems.map(problem => `  ${problem}`));
  lines.push("", "Cleanup is available only from the Disk Sweep page.");
  return lines.join("\n");
}

/** The report as JSON, dropping the smallest items when it would exceed the CLI output limit. */
export function reportJson(report: Report, maxBytes: number): string {
  const sorted = report.items.filter(inInventory)
    .map(item => isBranchDecision(item) ? { ...item, allocatedBytes: null } : item)
    .sort((left, right) => (right.allocatedBytes ?? -1) - (left.allocatedBytes ?? -1));
  let count = sorted.length;
  for (;;) {
    const text = JSON.stringify({ ...report, items: sorted.slice(0, count), omittedItems: sorted.length - count }, null, 2);
    if (Buffer.byteLength(text) <= maxBytes || count === 0) return text;
    count = Math.floor(count * 0.8);
  }
}
