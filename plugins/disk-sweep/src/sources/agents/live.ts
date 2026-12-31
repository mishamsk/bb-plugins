/**
 * Which Claude Code sessions run now, from read-only evidence: Claude Code's own session files, the
 * process table, and open files or working folders. Nothing is signalled or stopped. Reasons carry
 * a process id only, never a command line. Any gap in the evidence counts as possibly in use.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { within } from "../../shared/overlap.ts";
import type { HostContext, OpenPath, ProcessInfo } from "../../shared/source.ts";
import { usingPaths } from "../caches/procs.ts";

/** `live`: evidence for this folder. `unclear`: it changed just now and may be in use. */
export type Use = { kind: "live" | "unclear"; reason: string };

export type Evidence = {
  processes: ProcessInfo[];
  open: OpenPath[];
  /** Session id → process id, for session files whose process still runs. */
  sessions: Map<string, number>;
  /** Project folder names of running Claude Code processes without a session file; null for an unknown project. */
  unregistered: { pid: number; project: string | null }[];
  /** Some Claude Code process runs now. */
  running: boolean;
};

/** Claude Code names a project's folder after its path. */
export const projectName = (path: string) => path.replace(/[^A-Za-z0-9]/g, "-");

/** `claude`, its versioned native program, or Node running the claude-code package. */
export const isClaude = ({ args, command }: Pick<ProcessInfo, "args" | "command">) =>
  command === "claude" || args.split(/\s+/).slice(0, 2).some(token => /(^|\/)claude(-code)?(\/|$)/.test(token));

async function sessionFiles(ctx: HostContext): Promise<{ pid: number; id: string }[] | null> {
  const folders = [...new Set([join(ctx.home, ".claude"), ctx.tools.env.CLAUDE_CONFIG_DIR].filter((path): path is string => !!path?.startsWith("/")))];
  const found: { pid: number; id: string }[] = [];
  for (const folder of folders) {
    const names = await readdir(join(folder, "sessions")).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? [] : null);
    if (!names) return null;
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      // A session that ends meanwhile removes its file. One that cannot be read leaves a gap.
      const file = join(folder, "sessions", name);
      try {
        const { pid, sessionId } = JSON.parse(await readFile(file, "utf8")) as { pid?: unknown; sessionId?: unknown };
        if (typeof pid !== "number" || typeof sessionId !== "string") return null;
        found.push({ pid, id: sessionId.toLowerCase() });
      } catch { if (await stat(file).catch(() => null)) return null; }
    }
  }
  return found;
}

/** Null when any part could not be read. */
export async function readEvidence(ctx: HostContext, roots: readonly string[]): Promise<Evidence | null> {
  const [files, processes] = await Promise.all([sessionFiles(ctx), ctx.processes().catch(() => null)]);
  // Last, closest to the decision. The whole disk is read once, so working folders are known too.
  const open = await ctx.openPaths(["/"]);
  if (!files || !processes || !open) return null;
  const alive = new Set(processes.map(entry => entry.pid));
  const registered = files.filter(entry => alive.has(entry.pid));
  const known = new Set(registered.map(entry => entry.pid));
  const own = processes.find(entry => entry.pid === process.pid)?.user;
  const claudes = processes.filter(entry => isClaude(entry) && (!own || entry.user === own));
  return {
    processes, open: open.filter(entry => roots.some(root => within(entry.path, root))), running: claudes.length > 0 || registered.length > 0,
    sessions: new Map(registered.map(entry => [entry.id, entry.pid])),
    // Children of a registered session, such as its shell helpers, belong to it.
    unregistered: claudes.filter(entry => !known.has(entry.pid) && !hasAncestor(entry, known, processes)).map(entry => {
      const cwd = open.find(held => held.pid === entry.pid && held.cwd)?.path;
      return { pid: entry.pid, project: cwd ? projectName(cwd) : null };
    }),
  };
}

function hasAncestor(entry: ProcessInfo, known: ReadonlySet<number>, processes: readonly ProcessInfo[]): boolean {
  let parent = entry.ppid;
  for (let step = 0; step < 30 && parent > 1; step++) {
    if (known.has(parent)) return true;
    parent = processes.find(candidate => candidate.pid === parent)?.ppid ?? 0;
  }
  return false;
}

/** A process that names the folder or holds something in it open. */
export function holderOf(evidence: Evidence, path: string): number | null {
  return evidence.open.find(entry => within(entry.path, path))?.pid ?? usingPaths(evidence.processes, [{ path, label: "" }])[0]?.pid ?? null;
}

/** Changed this recently, a session may only just have started, or run where this machine cannot see it. */
export const recentMs = 10 * 60_000;

/** Why no session of a project may be called ended, or null. Long project names are cut by Claude Code, so only their start counts. */
export function projectBlock(evidence: Evidence | null, project: string): string | null {
  if (!evidence) return "Disk Sweep could not check which sessions are running";
  const start = (name: string) => name.slice(0, 100);
  const unknown = evidence.unregistered.find(entry => entry.project === null || start(entry.project) === start(project));
  return unknown ? `Claude Code runs (process ${unknown.pid}) and does not say which session it is. Close it, then scan again.` : null;
}

export function sessionUse(evidence: Evidence, session: { id: string; path: string; changedAt: number }, now: number): Use | null {
  const pid = evidence.sessions.get(session.id.toLowerCase()) ?? holderOf(evidence, session.path)
    ?? evidence.processes.find(entry => entry.args.toLowerCase().includes(session.id.toLowerCase()))?.pid;
  if (pid !== undefined && pid !== null) return { kind: "live", reason: `Live session: process ${pid} uses it` };
  if (now - session.changedAt < recentMs) return { kind: "unclear", reason: "Changed in the last 10 minutes, so a session may be using it" };
  return null;
}
