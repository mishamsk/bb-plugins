/**
 * Read-only measurement: dust for allocated sizes (one filesystem, bytes, full paths) and dysk for
 * the volume. Both are required tools; their launchers come from the machine's tool environment.
 */
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { SizeResult } from "../shared/contract.ts";
import type { Volume } from "../shared/model.ts";
import type { MachineTools } from "./tools.ts";

export type DustNode = { path: string; bytes: number; children: DustNode[] };

const dustBase = ["-j", "-p", "-x", "-P", "-o", "b"];

function parseSize(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.round(value);
  if (typeof value === "string") {
    const match = /^\s*(\d+)\s*B?\s*$/i.exec(value);
    if (match) return Number(match[1]);
  }
  throw new Error("dust printed a size that is not in bytes");
}

function toNode(value: unknown, parent: string | null): DustNode {
  if (!value || typeof value !== "object") throw new Error("dust printed an unexpected JSON shape");
  const record = value as { size?: unknown; name?: unknown; children?: unknown };
  if (typeof record.name !== "string") throw new Error("dust printed an entry without a name");
  const path = isAbsolute(record.name) || !parent ? record.name : join(parent, record.name);
  const children = Array.isArray(record.children) ? record.children.map(child => toNode(child, path)) : [];
  return { path, bytes: parseSize(record.size), children };
}

/** Parse `dust -j` output into a tree; a list holds one tree per argument. */
export function parseDustJson(text: string): DustNode[] {
  let value: unknown;
  // A fixed message: JSON.parse's own error can quote the output.
  try { value = JSON.parse(text); } catch { throw new Error("dust printed JSON that could not be read"); }
  return (Array.isArray(value) ? value : [value]).map(entry => toNode(entry, null));
}

function dustProblem(stderr: string): string | null {
  return /permission|denied|not permitted/i.test(stderr) ? "Some folders could not be read" : null;
}

/**
 * Allocated size of one path. A path that does not exist measures 0. A symlink, an unreadable or
 * partly readable folder, a timeout or a dust failure measures nothing (`bytes: null`) with a reason.
 */
export async function dustSize(tools: MachineTools, path: string, timeoutMs: number): Promise<SizeResult> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) return { id: path, bytes: null, error: "Symbolic link, not measured" };
    if (!info.isDirectory()) return { id: path, bytes: info.blocks * 512, error: null };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { id: path, bytes: 0, error: null, missing: true } : { id: path, bytes: null, error: "Cannot be read" };
  }
  try {
    const result = await tools.run("dust", [...dustBase, "-d", "0", path], { timeoutMs, maxOutputBytes: 1 << 20 });
    if (result.timedOut) return { id: path, bytes: null, error: "Timed out" };
    // A failed run can still print JSON for what it reached: that is not a complete size.
    if (result.exitCode !== 0) return { id: path, bytes: null, error: `dust failed (exit ${result.exitCode ?? result.signal})` };
    const [root] = parseDustJson(result.stdout);
    if (!root) return { id: path, bytes: null, error: "dust printed nothing" };
    const problem = dustProblem(result.stderr);
    return problem ? { id: path, bytes: null, error: problem } : { id: path, bytes: root.bytes, error: null };
  } catch (error) { return { id: path, bytes: null, error: error instanceof Error ? error.message : String(error) }; }
}

/** Bounded breakdown: the largest `lines` entries down to `depth`. */
export async function dustTree(tools: MachineTools, path: string, options: { depth: number; lines: number; timeoutMs: number }): Promise<{ tree: DustNode | null; error: string | null }> {
  try {
    const result = await tools.run("dust", [...dustBase, "-d", String(options.depth), "-n", String(options.lines), path], { timeoutMs: options.timeoutMs, maxOutputBytes: 8 << 20 });
    if (result.timedOut) return { tree: null, error: "Timed out" };
    const [tree] = result.stdout.trim() ? parseDustJson(result.stdout) : [];
    const failed = result.exitCode !== 0 ? `dust failed (exit ${result.exitCode ?? result.signal})` : null;
    // A partial tree still orients uncovered space; callers that need sizes must check `error`.
    return tree ? { tree, error: failed ?? dustProblem(result.stderr) } : { tree: null, error: failed ?? "dust printed nothing" };
  } catch (error) { return { tree: null, error: error instanceof Error ? error.message : String(error) }; }
}

/** Direct children of a folder with dust sizes. */
export async function dustChildren(tools: MachineTools, root: string, timeoutMs: number) {
  let names: string[];
  try { names = await readdir(root); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { exists: false, children: [], error: null } : { exists: true, children: [], error: `Cannot read: ${code ?? "error"}` };
  }
  const { tree, error } = await dustTree(tools, root, { depth: 1, lines: 100000, timeoutMs });
  // Which child an incomplete run missed is unknown, so none of them gets a size.
  const sizes = new Map(error ? [] : (tree?.children ?? []).map(child => [child.path, child.bytes]));
  const children = await Promise.all(names.sort().map(async name => {
    const path = join(root, name);
    let directory = false;
    try { directory = (await lstat(path)).isDirectory(); } catch { /* vanished */ }
    return { name, path, directory, bytes: sizes.get(path) ?? null };
  }));
  return { exists: true, children, error };
}

type DyskEntry = { "mount-point"?: string; fs?: string; "fs-type"?: string | null; stats?: { bsize?: number; blocks?: number; bfree?: number; bavail?: number; bused?: number } | null };

/** The filesystem dysk reports for one path, from unrounded block counts. */
export function parseDyskVolume(text: string): Volume {
  let entries: unknown;
  try { entries = JSON.parse(text); } catch { throw new Error("dysk printed JSON that could not be read"); }
  if (!Array.isArray(entries)) throw new Error("dysk output is not a list");
  const entry = (entries as DyskEntry[]).find(candidate => candidate?.stats && candidate["mount-point"]);
  const stats = entry?.stats;
  if (!entry || !stats || !stats.bsize || stats.blocks === undefined || stats.bavail === undefined) throw new Error("dysk listed no filesystem with block statistics");
  const used = stats.bfree !== undefined ? stats.blocks - stats.bfree : stats.bused;
  if (used === undefined) throw new Error("dysk listed no free or used blocks");
  return {
    // `fs` is the device (such as /dev/disk3s5); `fs-type` is the filesystem (such as APFS).
    mount: entry["mount-point"]!, filesystem: entry["fs-type"] ?? entry.fs ?? "",
    totalBytes: stats.blocks * stats.bsize, usedBytes: used * stats.bsize, availableBytes: stats.bavail * stats.bsize,
  };
}

export async function dyskVolume(tools: MachineTools, path: string): Promise<{ volume: Volume | null; error: string | null }> {
  try {
    const result = await tools.run("dysk", ["--json", path], { timeoutMs: 30000, maxOutputBytes: 1 << 20 });
    if (result.exitCode !== 0) return { volume: null, error: `dysk failed (exit ${result.exitCode ?? result.signal})` };
    return { volume: parseDyskVolume(result.stdout), error: null };
  } catch (error) { return { volume: null, error: error instanceof Error ? error.message : String(error) }; }
}
