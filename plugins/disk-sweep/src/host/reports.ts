/** Lead host reports: Trash, the process table and uncovered space. All read-only. */
import { lstat, readdir, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import type { SizeResult } from "../shared/contract.ts";
import { itemId, type Item, type Uncovered } from "../shared/model.ts";
import { outermost } from "../shared/overlap.ts";
import type { OpenPath, ProcessInfo, Runner } from "../shared/source.ts";
import type { DustNode } from "./measure.ts";
import { within } from "./remove.ts";

export function trashPath(platform: NodeJS.Platform, home: string, env: Readonly<Record<string, string>>): string | null {
  if (platform === "darwin") return join(home, ".Trash");
  if (platform === "linux") return join(env.XDG_DATA_HOME?.startsWith("/") ? env.XDG_DATA_HOME : join(home, ".local/share"), "Trash");
  return null;
}

/** The user's Trash as a report-only row. macOS privacy settings can block reading it. */
export async function trashItem(path: string, size: (paths: readonly string[]) => Promise<Map<string, SizeResult>>, platform: NodeJS.Platform): Promise<{ item: Item | null; gap: { path: string; reason: string } | null }> {
  let count: number;
  try { count = (await readdir(path)).filter(name => name !== ".DS_Store").length; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { item: null, gap: null };
    const reason = platform === "darwin"
      ? "macOS privacy settings block reading the Trash. Give the bb app Full Disk Access to measure it, or check it in Finder."
      : `The Trash could not be read (${code ?? "error"})`;
    return {
      item: {
        id: itemId("trash", "user"), source: "trash", key: "user", group: "trash", label: "Trash", detail: null, paths: [path],
        allocatedBytes: null, gain: { kind: "unknown", bytes: null }, provenance: ["User Trash folder"], actions: [],
        disabledReason: null, threads: [], notes: [reason],
      },
      gap: { path, reason },
    };
  }
  const measured = (await size([path])).get(path);
  return {
    item: {
      id: itemId("trash", "user"), source: "trash", key: "user", group: "trash", label: "Trash", detail: `${count} item${count === 1 ? "" : "s"}`,
      paths: [path], allocatedBytes: measured?.bytes ?? null, gain: { kind: "about", bytes: measured?.bytes ?? null },
      provenance: ["User Trash folder"], actions: [], disabledReason: null, threads: [],
      notes: ["Report only. Empty it in Finder or your file manager."],
    },
    gap: null,
  };
}

/** One snapshot of the process table; command is the executable name. */
export function parsePs(stdout: string): ProcessInfo[] {
  const rows: ProcessInfo[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const args = match[4]!.trim();
    const first = args.split(/\s+/)[0] ?? "";
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), user: match[3]!, command: first.split("/").pop() ?? first, args });
  }
  return rows;
}

export async function listProcesses(runner: Runner, options: { cwd: string; env: Record<string, string>; signal: AbortSignal }): Promise<ProcessInfo[]> {
  const result = await runner(["/bin/ps", "-axww", "-o", "pid=,ppid=,user=,args="], { ...options, timeoutMs: 15000, maxOutputBytes: 16 << 20 });
  if (result.exitCode !== 0) throw new Error(`ps failed (exit ${result.exitCode ?? result.signal})`);
  return parsePs(result.stdout);
}

/** `lsof -Fpn` output: program files (`txt`) per process id. */
export function parseLsof(stdout: string): Map<number, string[]> {
  const files = new Map<number, string[]>();
  let pid: number | null = null;
  for (const line of stdout.split("\n")) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    else if (pid !== null && line.startsWith("n/")) {
      const held = files.get(pid);
      if (held) held.push(line.slice(1)); else files.set(pid, [line.slice(1)]);
    }
  }
  return files;
}

/** The program files given processes run. Processes that cannot be read are left out. */
export async function listExecutables(runner: Runner, pids: readonly number[], options: { platform: NodeJS.Platform; cwd: string; env: Record<string, string>; signal: AbortSignal }): Promise<Map<number, string[]>> {
  if (pids.length === 0) return new Map();
  if (options.platform === "linux") {
    const files = new Map<number, string[]>();
    for (const pid of pids) {
      const path = await readlink(`/proc/${pid}/exe`).catch(() => null);
      if (path) files.set(pid, [path.replace(/ \(deleted\)$/, "")]);
    }
    return files;
  }
  if (options.platform !== "darwin") return new Map();
  const { cwd, env, signal } = options;
  // lsof exits 1 when any one process is gone or unreadable; what it printed for the others is still good.
  const result = await runner(["/usr/sbin/lsof", "-nP", "-w", "-a", "-d", "txt", "-p", pids.join(","), "-Fpn"], { cwd, env, signal, timeoutMs: 15000, maxOutputBytes: 8 << 20 }).catch(() => null);
  return result && !result.timedOut ? parseLsof(result.stdout) : new Map();
}

/** `lsof -Fpfn` output: each open path, and whether it is the process's working folder. */
export function parseOpenPaths(stdout: string): OpenPath[] {
  const open: OpenPath[] = [];
  let pid = 0, cwd = false;
  for (const line of stdout.split("\n")) {
    if (/^p\d+$/.test(line)) { pid = Number(line.slice(1)); cwd = false; } else if (line.startsWith("f")) cwd = line === "fcwd";
    else if (pid && line.startsWith("n/")) open.push({ pid, path: line.slice(1), cwd });
  }
  return open;
}

/**
 * Open files and working folders of this user's processes inside `roots`, by process id. Null when
 * they could not be read. File names are only compared here; callers show process ids.
 */
export async function listOpenPaths(runner: Runner, roots: readonly string[], options: { platform: NodeJS.Platform; cwd: string; env: Record<string, string>; signal: AbortSignal }): Promise<OpenPath[] | null> {
  const uid = process.getuid?.();
  if (uid === undefined || roots.length === 0) return uid === undefined ? null : [];
  const inside = (path: string) => roots.some(root => within(root, path));
  if (options.platform === "linux") {
    const pids = await readdir("/proc").then(names => names.filter(name => /^\d+$/.test(name)), () => null);
    if (!pids) return null;
    const open: OpenPath[] = [];
    for (const pid of pids) {
      if ((await stat(`/proc/${pid}`).catch(() => null))?.uid !== uid) continue;
      const files = await readdir(`/proc/${pid}/fd`).catch(() => null);
      // A process that ended meanwhile holds nothing; one that cannot be read leaves the answer open.
      if (!files) { if (await stat(`/proc/${pid}`).catch(() => null)) return null; continue; }
      for (const link of ["cwd", ...files.map(name => `fd/${name}`)]) {
        const path = await readlink(`/proc/${pid}/${link}`).catch(() => null);
        if (path?.startsWith("/") && inside(path)) open.push({ pid: Number(pid), path, cwd: link === "cwd" });
      }
    }
    return open;
  }
  if (options.platform !== "darwin") return null;
  const { cwd, env, signal } = options;
  const result = await runner(["/usr/sbin/lsof", "-nP", "-w", "-a", "-u", String(uid), "-Fpfn"], { cwd, env, signal, timeoutMs: 60000, maxOutputBytes: 64 << 20 }).catch(() => null);
  // lsof exits 1 when one process is gone. This worker itself must be in the list, else it saw too little.
  const open = result && !result.timedOut ? parseOpenPaths(result.stdout) : [];
  return open.some(entry => entry.pid === process.pid) ? open.filter(entry => inside(entry.path)) : null;
}

/** Outermost inventoried paths that live on the same filesystem as `home`. */
export async function sameVolume(paths: readonly string[], home: string): Promise<string[]> {
  let device: number;
  try { device = (await stat(home)).dev; } catch { return []; }
  const kept: string[] = [];
  for (const path of outermost(paths)) {
    try { if ((await lstat(path)).dev === device) kept.push(path); } catch { /* missing paths count as nothing */ }
  }
  return kept;
}

/**
 * used − distinct inventoried bytes, and the largest leaves of a bounded breakdown that no
 * inventoried path covers, each reduced by inventoried paths inside it.
 */
export function computeUncovered(input: {
  usedBytes: number;
  inventoried: readonly { path: string; bytes: number | null }[];
  tree: DustNode | null;
  gaps: { path: string; reason: string }[];
  limit: number;
}): Uncovered {
  const counted = input.inventoried.filter((entry): entry is { path: string; bytes: number } => entry.bytes !== null);
  const inventoriedBytes = counted.reduce((sum, entry) => sum + entry.bytes, 0);
  const uncoveredBytes = input.usedBytes >= inventoriedBytes ? input.usedBytes - inventoriedBytes : null;
  const leaves: { path: string; bytes: number }[] = [];
  const visit = (node: DustNode) => {
    if (input.inventoried.some(entry => within(entry.path, node.path))) return;
    if (node.children.length > 0) { node.children.forEach(visit); return; }
    const inner = counted.filter(entry => entry.path !== node.path && within(node.path, entry.path)).reduce((sum, entry) => sum + entry.bytes, 0);
    const bytes = node.bytes - inner;
    if (bytes > 0) leaves.push({ path: node.path, bytes });
  };
  if (input.tree) visit(input.tree);
  const largest = leaves.sort((left, right) => right.bytes - left.bytes).slice(0, input.limit);
  const shown = largest.reduce((sum, entry) => sum + entry.bytes, 0);
  return {
    usedBytes: input.usedBytes, inventoriedBytes, uncoveredBytes, largest,
    remainderBytes: uncoveredBytes !== null && uncoveredBytes >= shown ? uncoveredBytes - shown : null,
    gaps: input.gaps,
  };
}
