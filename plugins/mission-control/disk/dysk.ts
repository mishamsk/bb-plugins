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
/** The Data volume of macOS's system/data pair. */
const MAC_DATA = "/System/Volumes/Data";

/** dysk ran on macOS: it lists a `/System/Volumes/…` mount or an APFS or HFS filesystem. */
const isMac = (entries: readonly DyskEntry[]) => entries.some(entry =>
  entry["mount-point"]?.startsWith("/System/Volumes/") || /^(apfs|hfs)$/i.test(entry["fs-type"] ?? ""));

/**
 * Whether a local mount is the machine's own disk. Its root storage (`/`, and on macOS the Data
 * volume) always is, whatever the removable flag says. Otherwise not: removable media (disk
 * images, such as the one a network Time Machine backup mounts, SD cards, most flash sticks),
 * Time Machine mounts, and on macOS anything under `/Volumes/`, where external drives mount.
 * Other disks, such as an internal second drive, are shown only when listed in `mounts`.
 */
function ownDisk(entry: DyskEntry, mount: string, mac: boolean): boolean {
  if (mount === "/" || (mac && mount === MAC_DATA)) return true;
  if (entry.disk?.removable === true || entry.disk?.type === "remov") return false;
  if (entry.fs?.startsWith("com.apple.TimeMachine.")) return false;
  if (TIME_MACHINE_MOUNTS.some(prefix => mount.startsWith(prefix))) return false;
  return !(mac && mount.startsWith("/Volumes/"));
}

/**
 * What a filesystem's free space belongs to, so it is counted once: its device, or for an APFS
 * volume its container (`/dev/disk3s5` is in `disk3`), whose free space every volume in it shares.
 * An APFS volume named another way is matched by its size and free space.
 */
function spaceKey(entry: DyskEntry, mount: string, sizeBytes: number, availBytes: number): string {
  if (!/^apfs$/i.test(entry["fs-type"] ?? "")) return `device:${entry.fs ?? mount}`;
  const container = /^\/dev\/(disk\d+)s\d+/.exec(entry.fs ?? "")?.[1];
  return container ? `apfs:${container}` : `apfs:${sizeBytes}:${availBytes}`;
}

/**
 * Turn `dysk --json` output into filesystems: drop bound, remote and unreachable mounts and mounts
 * without stats; keep only `mounts` when given, else only the machine's own disk; and merge
 * entries that share free space (one device, or one APFS container), keeping the shortest mount.
 */
export function parseDysk(text: string, mounts?: readonly string[]): Filesystem[] {
  const list = extractJsonList(text);
  let entries: DyskEntry[];
  // A fixed message: JSON.parse's own error can quote the output, which may hold a secret.
  try { entries = JSON.parse(list) as DyskEntry[]; } catch { throw new Error("dysk printed JSON that could not be read"); }
  if (!Array.isArray(entries)) throw new Error("dysk output is not a list");
  const mac = isMac(entries);
  const bySpace = new Map<string, Filesystem>();
  for (const entry of entries) {
    const mount = entry["mount-point"];
    const stats = entry.stats;
    if (!mount || entry.bound || entry.remote || entry.unreachable || !stats) continue;
    // Listed mounts are shown as asked: the way to watch an internal second drive or an external one.
    if (mounts && mounts.length > 0 ? !mounts.includes(mount) : !ownDisk(entry, mount, mac)) continue;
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
    const key = spaceKey(entry, mount, sizeBytes, availBytes);
    const existing = bySpace.get(key);
    if (!existing || mount.length < existing.mount.length) bySpace.set(key, filesystem);
  }
  return [...bySpace.values()].sort((a, b) => a.mount.localeCompare(b.mount));
}
