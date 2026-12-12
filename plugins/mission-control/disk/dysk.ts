import type { Filesystem } from "../contract.ts";

type DyskEntry = {
  "mount-point"?: string;
  fs?: string;
  "fs-type"?: string | null;
  disk?: { type?: string | null; removable?: boolean | null } | null;
  bound?: boolean;
  remote?: boolean;
  unreachable?: boolean;
  stats?: { blocks?: number; bavail?: number; bused?: number; bsize?: number } | null;
};

/**
 * Cut the JSON list out of captured terminal text: from the first line that starts a JSON list
 * (`[` alone, `[{` or `[]`) to the last `]`, so a prompt such as `[user@host]` does not count.
 */
export function extractJsonList(text: string): string {
  const start = /^[ \t]*\[[ \t]*(\{|\]|$)/m.exec(text)?.index ?? -1;
  const end = text.lastIndexOf("]");
  if (start < 0 || end < start) throw new Error("dysk printed no JSON list");
  return text.slice(start, end + 1);
}

/** macOS mounts Time Machine destinations and local snapshots under these. */
const TIME_MACHINE_MOUNTS = ["/Volumes/.timemachine/", "/Volumes/com.apple.TimeMachine.localsnapshots/"];

/**
 * Whether a local mount is the machine's own disk: not on a removable or external disk (USB
 * drives, and the disk image a network Time Machine backup mounts), and not a Time Machine mount.
 */
function ownDisk(entry: DyskEntry, mount: string): boolean {
  if (entry.disk?.removable === true || entry.disk?.type === "remov") return false;
  if (entry.fs?.startsWith("com.apple.TimeMachine.")) return false;
  return !TIME_MACHINE_MOUNTS.some(prefix => mount.startsWith(prefix));
}

/**
 * Turn `dysk --json` output into filesystems: drop bound, remote and unreachable mounts and mounts
 * without stats; keep only `mounts` when given, else only the machine's own disk; and merge
 * entries of the same device (keeping its shortest mount point).
 */
export function parseDysk(text: string, mounts?: readonly string[]): Filesystem[] {
  const list = extractJsonList(text);
  let entries: DyskEntry[];
  // A fixed message: JSON.parse's own error can quote the output, which may hold a secret.
  try { entries = JSON.parse(list) as DyskEntry[]; } catch { throw new Error("dysk printed JSON that could not be read"); }
  if (!Array.isArray(entries)) throw new Error("dysk output is not a list");
  const byDevice = new Map<string, Filesystem>();
  for (const entry of entries) {
    const mount = entry["mount-point"];
    const stats = entry.stats;
    if (!mount || entry.bound || entry.remote || entry.unreachable || !stats) continue;
    // Listed mounts are shown as asked, so an external disk can still be watched on purpose.
    if (mounts && mounts.length > 0 ? !mounts.includes(mount) : !ownDisk(entry, mount)) continue;
    const bsize = stats.bsize ?? 0;
    const sizeBytes = (stats.blocks ?? 0) * bsize;
    if (sizeBytes <= 0) continue;
    // Like df: what is not available to you counts as used, including blocks reserved for root,
    // so the percentage and the free space always agree.
    const availBytes = Math.min(sizeBytes, (stats.bavail ?? 0) * bsize);
    const usedBytes = sizeBytes - availBytes;
    const filesystem: Filesystem = {
      mount, fsType: entry["fs-type"] ?? null, diskType: entry.disk?.type ?? null,
      sizeBytes, usedBytes, availBytes, usedPercent: Math.round((usedBytes / sizeBytes) * 1000) / 10,
    };
    const device = entry.fs ?? mount;
    const existing = byDevice.get(device);
    if (!existing || mount.length < existing.mount.length) byDevice.set(device, filesystem);
  }
  return [...byDevice.values()].sort((a, b) => a.mount.localeCompare(b.mount));
}
