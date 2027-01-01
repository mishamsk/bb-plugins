/**
 * Claude Code's own temporary folder, `claude-<uid>` directly inside a temporary folder:
 * - `<project>/<session id>`: background task output and scratch files of one session. Ended
 *   sessions share one row per project; each session that runs, or may, has its own row.
 * - any other folder: scratch folders that commands of some session made. Claude Code records no
 *   owner for them, so age, open files and what they hold decide.
 *
 * Every row is picked by itself. Keys carry the path, and every read finds the folder again from
 * the temporary roots, checks its owner and reads who uses it. The root, loose files, Claude Code's
 * own folders, Git checkouts and tool caches with their own row are never removed here. Codex's and
 * bb's temporary folders are left alone: they are empty or hold a few bytes and name no owner.
 */
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { forceActionId, itemId, operationId, removeEndedActionId, type ActionOffer, type Item, type Refusal } from "../../shared/model.ts";
import { within } from "../../shared/overlap.ts";
import type { HostContext, HostSource } from "../../shared/source.ts";
import { searchFolders } from "../artifacts/search.ts";
import { findArtifacts } from "../artifacts/walk.ts";
import { folderIdentity } from "../caches/gocache.ts";
import { isStandaloneKind, kindOf, standaloneTools } from "../caches/standalone.ts";
import { holderOf, projectBlock, readEvidence, recentMs, sessionUse, type Evidence, type Use } from "./live.ts";

const sessionId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Claude Code's own folders next to the projects. */
const reserved = new Set(["bundled-skills", "plugin-tool-staging", "bash-edit-diff", "cc-socks"]);
/** Scratch folders shown one by one: the largest ones. The rest share a report-only row. */
const shown = { rows: 40, minBytes: 1_000_000 } as const;
const scratchRecentMs = 24 * 60 * 60_000;
const sizing = { batch: 64, timeMs: 3 * 60_000 } as const;

const warnings = {
  ended: "Saved output and scratch files of these sessions may be the only copy. A session you resume later will not find them. Conversations stay.",
  session: "Saved output and scratch files of this session may be the only copy. Conversations stay.",
  live: "This session is running and is not stopped. It loses its task output and scratch files at once, and its commands can fail. They may be the only copy.",
  scratch: "An agent made this folder. Its files may be the only copy.",
  scratchUsed: "A running session may still use this folder. Its commands can fail, and the files may be the only copy.",
};

type Kind = "ended" | "session" | "scratch";
type Target = { kind: Kind; path: string };
const keyOf = ({ kind, path }: Target) => `${kind}@${path}`;
function parseKey(key: string): Target | null {
  const match = /^(ended|session|scratch)@(\/.+)$/.exec(key);
  return match ? { kind: match[1] as Kind, path: match[2]! } : null;
}

const uid = () => process.getuid?.();
const ownFolder = async (path: string) => {
  const info = await lstat(path).catch(() => null);
  return info?.isDirectory() && info.uid === uid() ? info : null;
};

/** Claude Code's folder in each temporary root, owned by this user and closed to others. */
async function agentRoots(ctx: HostContext): Promise<string[]> {
  if (uid() === undefined) return [];
  const custom = ctx.tools.env.CLAUDE_CODE_TMPDIR;
  const roots = new Set<string>();
  for (const temp of [...ctx.tempRoots, ...custom?.startsWith("/") ? [custom] : []]) {
    const root = join(await realpath(temp).catch(() => temp), `claude-${uid()}`);
    const info = await ownFolder(root);
    if (info && (info.mode & 0o022) === 0) roots.add(root);
  }
  return [...roots];
}

const isProject = (name: string) => name.startsWith("-");
/** `keep`: why its files are never removed here, even by force. */
type Session = { id: string; path: string; changedAt: number; use: Use | null; keep: string | null };

function keepReason({ checkout, complete }: { checkout: string | null; complete: boolean }): string | null {
  return checkout ? `Holds a Git repository, which may have work saved nowhere else: ${checkout}`
    : complete ? null : "Could not check all of it for Git repositories";
}

/** Sessions of one project folder. Anything that is not named like a session is left alone. */
async function sessionsOf(project: string, evidence: Evidence | null, now: number): Promise<Session[]> {
  const sessions: Session[] = [];
  for (const id of (await readdir(project).catch(() => [])).filter(name => sessionId.test(name)).sort()) {
    const path = join(project, id);
    const info = await ownFolder(path);
    if (!info) continue;
    const found = await look(path);
    const { changedAt } = found;
    sessions.push({ id, path, changedAt, keep: keepReason(found), use: evidence && sessionUse(evidence, { id, path, changedAt }, now) });
  }
  return sessions;
}

/** The newest change near the top of a folder, and any Git checkout at any depth. Incomplete when the search stops early; links are not followed. */
async function look(path: string): Promise<{ changedAt: number; checkout: string | null; complete: boolean }> {
  let changedAt = 0, checkout: string | null = null, seen = 0;
  const queue = [{ path, depth: 0 }];
  for (const folder of queue) {
    changedAt = Math.max(changedAt, (await lstat(folder.path).catch(() => null))?.mtimeMs ?? 0);
    const entries = await readdir(folder.path, { withFileTypes: true }).catch(() => null);
    // An unreadable folder could hide a repository.
    if (!entries) return { changedAt, checkout, complete: false };
    for (const entry of entries) {
      if (++seen > 200_000) return { changedAt, checkout, complete: false };
      const child = join(folder.path, entry.name);
      if (entry.name === ".git" || entry.name.endsWith(".git") && entry.isDirectory()) { checkout ??= entry.name === ".git" ? folder.path : child; continue; }
      if (entry.isDirectory()) queue.push({ path: child, depth: folder.depth + 1 }); else if (folder.depth < 3) changedAt = Math.max(changedAt, (await lstat(child).catch(() => null))?.mtimeMs ?? 0);
    }
  }
  return { changedAt, checkout, complete: true };
}

/** A tool cache in or at the folder that its own tool can clean: `path` itself, or one below it. */
async function toolCache(ctx: HostContext, path: string, fresh: boolean): Promise<string | null> {
  const own = await kindOf(path);
  const { found } = fresh ? await findArtifacts([{ path }], { skip: new Set(), signal: ctx.signal, now: () => ctx.now() }) : await searchFolders(ctx);
  const caches = [...own ? [{ kind: own as string, path }] : [], ...found.filter(entry => within(entry.path, path))];
  for (const cache of caches) {
    if (!isStandaloneKind(cache.kind)) continue;
    const tool = standaloneTools[cache.kind];
    if (!ctx.isDisabled(tool) && (await ctx.tools.resolve(tool).catch(() => null))?.state === "found") return cache.path;
  }
  return null;
}

type Block = { status: Refusal["status"]; reason: string; /** The confirmation that overrides it. Null: nothing does. */ force: string | null };
type Row = {
  target: Target; item: Item; block: Block | null;
  removal: { title: string; effects: string; warning: string; root: string; paths: string[]; fingerprint: string };
};

function toRow(target: Target, block: Block | null, base: Pick<Item, "label" | "detail" | "group"> & { actionId: string; action: string; notes?: string[]; gain?: Item["gain"] }, removal: Row["removal"]): Row {
  const action: ActionOffer = { id: base.actionId, label: base.action, mode: "apply", extraConfirm: removal.warning, disabledReason: block?.reason ?? null, individual: true };
  const actions = !block ? [action] : !block.force ? [] : [action, { id: forceActionId, label: "Force remove", mode: "apply" as const, extraConfirm: block.force, disabledReason: null, individual: true }];
  const key = keyOf(target);
  return { target, block, removal, item: {
    id: itemId("agent-temp", key), source: "agent-temp", key, group: base.group, label: base.label, detail: base.detail, paths: [target.path],
    allocatedBytes: null, gain: base.gain ?? { kind: "about", bytes: null }, provenance: ["Claude Code's temporary folder"], actions,
    disabledReason: block && !block.force ? block.reason : null, threads: [], notes: base.notes ?? [],
  } };
}

function endedRow(project: string, sessions: readonly Session[], evidence: Evidence | null): Row {
  const ended = sessions.filter(session => !session.use && !session.keep);
  const kept = sessions.length - ended.length;
  const reason = projectBlock(evidence, basename(project));
  const block: Block | null = reason ? { status: "unavailable", reason, force: null }
    : ended.length === 0 ? { status: "busy", reason: "No ended session here", force: null } : null;
  const row = toRow({ kind: "ended", path: project }, block, {
    label: `${ended.length} ended session${ended.length === 1 ? "" : "s"}`, group: "ended-sessions", actionId: removeEndedActionId, action: "Remove ended sessions' files",
    detail: `Project ${basename(project)}${kept ? ` · ${kept} kept, listed on their own` : ""}`, gain: { kind: kept ? "upTo" : "about", bytes: null },
  }, {
    title: `Remove temporary files of ended sessions in ${basename(project)}`, warning: warnings.ended, root: project, paths: ended.map(session => session.path), fingerprint: project,
    effects: "Before removal each session is checked again, and one that runs or changed since the review is skipped. "
      + "The project folder, running sessions and all conversations stay. No session is stopped.",
  });
  return block ? row : { ...row, item: { ...row.item, members: ended.map(session => session.id) } };
}

/** Null when the folder is gone by now. */
async function sessionRow(project: string, session: Session, evidence: Evidence | null): Promise<Row | null> {
  const identity = await folderIdentity(session.path).catch(() => null);
  if (!identity) return null;
  const { use, keep } = session;
  const gap = use ? null : projectBlock(evidence, basename(project));
  const block: Block | null = keep ? { status: "unavailable", reason: use ? `${use.reason}. ${keep}` : keep, force: null } : use ? { status: "busy", reason: use.reason, force: warnings.live } : gap ? { status: "unavailable", reason: gap, force: null } : null;
  return toRow({ kind: "session", path: session.path }, block, {
    label: `Claude Code session ${session.id.slice(0, 8)}`, group: "live-sessions", detail: `Project ${basename(project)}`, actionId: "remove-session", action: "Remove session files",
  }, {
    title: `Remove temporary files of session ${session.id.slice(0, 8)}`, warning: warnings.session, root: project, paths: [session.path],
    effects: `Removes only ${session.path}. The conversation and every other session stay. The session is not stopped.`,
    fingerprint: JSON.stringify({ path: session.path, identity, use: use?.kind ?? null }),
  });
}

/** Null for a folder that is gone by now, or is itself a tool cache: its row under Tool caches runs the tool's own command. */
async function scratchRow(ctx: HostContext, path: string, evidence: Evidence | null, fresh: boolean): Promise<Row | null> {
  const cache = await toolCache(ctx, path, fresh);
  if (cache === path) return null;
  const found = await look(path);
  const identity = await folderIdentity(path).catch(() => null);
  if (!identity) return null;
  const { changedAt } = found;
  const keep = keepReason(found);
  const holder = evidence && holderOf(evidence, path);
  const age = ctx.now() - changedAt;
  const stay = (reason: string): Block => ({ status: "unavailable", reason, force: null });
  const used = (reason: string): Block => ({ status: "busy", reason, force: warnings.scratchUsed });
  const block = keep ? stay(keep)
    : cache ? stay(`Holds a tool cache with its own row under Tool caches. Clear that first: ${cache}`)
    : !evidence ? stay("Disk Sweep could not check whether a program uses it")
    : holder !== null ? used(`In use: process ${holder} uses it`)
    : age < (evidence.running ? scratchRecentMs : recentMs) ? used(`Changed in the last ${evidence.running ? "24 hours" : "10 minutes"}, so a session may still use it`)
    : null;
  return toRow({ kind: "scratch", path }, block, {
    label: basename(path), group: "scratch", detail: `Last changed ${new Date(changedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`, actionId: "remove-scratch", action: "Remove scratch folder",
    notes: ["Made by an agent's command. Claude Code does not record which session."],
  }, {
    title: `Remove scratch folder ${basename(path)}`, warning: warnings.scratch, root: dirname(path), paths: [path],
    effects: `Removes only ${path} and everything in it. Other folders next to it stay.`,
    fingerprint: JSON.stringify({ path, identity, changedAt, use: block?.force ? "used" : null }),
  });
}

/** One row read again from its key. Null when the folder is gone or not where Claude Code keeps it. */
async function readTarget(ctx: HostContext, key: string): Promise<Row | null> {
  const target = parseKey(key);
  if (!target) return null;
  const roots = await agentRoots(ctx);
  const { path, kind } = target;
  const project = kind === "session" ? dirname(path) : path;
  const root = dirname(project);
  if (!roots.includes(root) || join(root, basename(project)) !== project || !await ownFolder(project) || !await ownFolder(path)) return null;
  if (kind === "scratch") return isProject(basename(path)) || reserved.has(basename(path)) ? null : scratchRow(ctx, path, await readEvidence(ctx, roots), true);
  if (!isProject(basename(project))) return null;
  const evidence = await readEvidence(ctx, roots);
  const sessions = await sessionsOf(project, evidence, ctx.now());
  if (kind === "ended") return endedRow(project, sessions, evidence);
  const session = sessions.find(entry => entry.path === path);
  return session ? sessionRow(project, session, evidence) : null;
}

const bytesOf = async (ctx: HostContext, path: string) => (await ctx.size([path])).get(path)?.bytes ?? null;

async function scan(ctx: HostContext): Promise<{ items: Item[]; problem: string | null }> {
  const roots = await agentRoots(ctx);
  if (roots.length === 0) return { items: [], problem: null };
  const evidence = await readEvidence(ctx, roots);
  const items: Item[] = [];
  let problem = evidence ? null : "Running sessions could not be read, so no agent folder can be removed.";
  for (const root of roots) {
    const names = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    for (const name of names.filter(isProject)) {
      const project = join(root, name);
      if (!await ownFolder(project)) continue;
      const sessions = await sessionsOf(project, evidence, ctx.now());
      if (sessions.length === 0) continue;
      const allocated = await bytesOf(ctx, project);
      let used: number | null = 0;
      for (const session of sessions.filter(entry => entry.use || entry.keep)) {
        const row = await sessionRow(project, session, evidence);
        if (!row) continue;
        const bytes = await bytesOf(ctx, session.path);
        used = used === null || bytes === null ? null : used + bytes;
        items.push({ ...row.item, allocatedBytes: bytes });
      }
      if (sessions.every(entry => entry.use || entry.keep)) continue;
      const { item } = endedRow(project, sessions, evidence);
      items.push({ ...item, allocatedBytes: allocated, gain: allocated === null || used === null ? item.gain : { kind: "about", bytes: Math.max(0, allocated - used) } });
    }

    const scratch: { path: string; bytes: number }[] = [];
    let unmeasured = 0;
    const folders = names.filter(name => !isProject(name) && !reserved.has(name)).map(name => join(root, name));
    const started = ctx.now();
    for (let at = 0; at < folders.length; at += sizing.batch) {
      ctx.signal.throwIfAborted();
      if (ctx.now() - started > sizing.timeMs) { unmeasured += folders.length - at; break; }
      ctx.progress(`Agent folders: ${at} of ${folders.length} scratch folders measured`);
      for (const [path, { bytes }] of await ctx.size(folders.slice(at, at + sizing.batch))) if (bytes === null) unmeasured += 1; else if (bytes > 0) scratch.push({ path, bytes });
    }
    scratch.sort((left, right) => right.bytes - left.bytes);
    const large = scratch.filter((entry, index) => index < shown.rows && entry.bytes >= shown.minBytes);
    for (const { path, bytes } of large) {
      const row = await scratchRow(ctx, path, evidence, false);
      if (row) items.push({ ...row.item, allocatedBytes: bytes });
    }
    const rest = scratch.slice(large.length);
    if (rest.length + unmeasured > 0) items.push({
      id: itemId("agent-temp", `rest@${root}`), source: "agent-temp", key: `rest@${root}`, group: "scratch", label: `${rest.length + unmeasured} smaller scratch folders`, detail: root, paths: [],
      allocatedBytes: rest.reduce((sum, entry) => sum + entry.bytes, 0), gain: { kind: "unknown", bytes: null }, provenance: ["Claude Code's temporary folder"], actions: [], disabledReason: null, threads: [],
      notes: [`Only the ${shown.rows} largest folders of at least 1 MB have their own row. The next ones appear in a new scan.`, ...unmeasured ? [`${unmeasured} could not be measured.`] : []],
    });
    if (unmeasured) problem ??= `${unmeasured} scratch folders could not be measured.`;
  }
  return { items, problem };
}

export const agentsSource: HostSource = {
  id: "agent-temp",
  async inventory(ctx, scope) {
    const started = ctx.now();
    ctx.progress("Agent temporary folders");
    const { items, problem } = scope
      ? { items: (await Promise.all(scope.keys.map(key => readTarget(ctx, key)))).flatMap(row => row ? [row.item] : []), problem: null }
      : await scan(ctx);
    return { items, tools: [], status: { source: "agent-temp", state: problem ? "partial" : "ok", message: problem, durationMs: Math.max(0, ctx.now() - started) } };
  },
  async plan(ctx, { item, actionId }) {
    const refuse = (status: Refusal["status"], reason: string) => ({ ok: false as const, refusal: { itemId: item.id, actionId, status, reason } });
    const row = item.source === "agent-temp" && item.id === itemId("agent-temp", item.key) ? await readTarget(ctx, item.key) : null;
    if (!row) return refuse("changed", "The folder is gone or is not one of Claude Code's temporary folders");
    const { block } = row;
    let { removal } = row, { gain } = item;
    const force = actionId === forceActionId;
    if (force && !block) return refuse("changed", "Nothing uses this folder any more. Scan again and remove it without force.");
    if (block && !(force && block.force)) return refuse(block.status, block.reason);
    if (!row.item.actions.some(action => action.id === actionId)) return refuse("unsupported", `Unknown action ${actionId}`);
    if (row.target.kind === "ended") {
      // Only sessions the scan offered. One that ended since then needs a new scan.
      const offered = item.members;
      if (!offered) return refuse("changed", "This scan does not say which sessions it offered. Scan again.");
      const paths = removal.paths.filter(path => offered.includes(basename(path)));
      if (paths.length === 0) return refuse("changed", "None of the sessions from the scan can be removed now. Scan again.");
      if (paths.length < removal.paths.length && gain.kind === "about") gain = { ...gain, kind: "upTo" };
      const count = `${paths.length} ended session${paths.length === 1 ? "" : "s"}`;
      removal = { ...removal, paths, title: `Remove temporary files of ${count} in ${basename(row.target.path)}`,
        effects: `Removes only the ${paths.length} listed session folder${paths.length === 1 ? "" : "s"}, of ${offered.length} the scan offered. Sessions that ended after the scan are not included. ${removal.effects}` };
    }
    const warning = force ? block!.force! : removal.warning;
    return { ok: true, operation: {
      id: operationId(item.id, actionId), itemId: item.id, source: "agent-temp", actionId,
      title: force ? removal.title.replace(/^Remove/, "Force remove") : removal.title, effects: removal.effects,
      steps: [{ type: "remove", root: removal.root, paths: removal.paths, unlock: true }],
      measurePaths: removal.paths, extraConfirm: warning, gain, fingerprint: removal.fingerprint,
    } };
  },
};
