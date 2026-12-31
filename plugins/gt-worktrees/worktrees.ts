import { spawn, execFile } from "node:child_process";
import { constants } from "node:fs";
import { realpath, lstat, stat, readFile, mkdir, copyFile } from "node:fs/promises";
import { promisify } from "node:util";
import { join, dirname, basename, isAbsolute, relative, resolve, sep } from "node:path";
import type { Plan, RemoteState, WorktreeState, BranchState, PullRequestState } from "./contract.ts";
import { branchOriginOf } from "./cleanup.ts";

export async function run(command: string, args: string[], cwd?: string,
  signal?: AbortSignal, output?: (text: string) => void, env?: Record<string, string>): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((accept, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
      ...(env ? { env: { ...process.env, ...env } } : {}) });
    let stdout = "", stderr = "";
    const abort = () => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error); }
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (data: Buffer) => {
      const text = data.toString(); stdout = (stdout + text).slice(-65536); output?.(text.slice(-8192));
    });
    child.stderr.on("data", (data: Buffer) => {
      const text = data.toString(); stderr = (stderr + text).slice(-65536); output?.(text.slice(-8192));
    });
    child.on("error", error => { signal?.removeEventListener("abort", abort); reject(error); });
    child.on("close", code => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) return reject(signal.reason ?? new Error("Cancelled"));
      if (code !== 0) return reject(new Error(`${command} exited ${code}: ${stderr || stdout}`));
      accept(stdout);
    });
  });
}

export function parseWorktrees(text: string) {
  const entries: { path: string; branch: string | null; bare: boolean; locked: boolean; prunable: boolean }[] = [];
  for (const field of text.split("\0")) {
    if (field.startsWith("worktree ")) entries.push({ path: field.slice(9), branch: null, bare: false, locked: false, prunable: false });
    const current = entries.at(-1);
    if (!current) continue;
    if (field.startsWith("branch refs/heads/")) current.branch = field.slice(18);
    if (field === "bare") current.bare = true;
    if (field === "locked" || field.startsWith("locked ")) current.locked = true;
    if (field === "prunable" || field.startsWith("prunable ")) current.prunable = true;
  }
  return entries;
}

async function canonicalPath(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return join(await canonicalPath(dirname(path)), basename(path));
  }
}

type Location = { sourcePath: string; branch: string; repoRoot?: string | undefined; sharedPaths?: string[] | undefined };

/** Device and inode of what `path` resolves to, which every alias shares; null when nothing is there. */
async function pathIdentity(path: string) {
  try { const info = await stat(path, { bigint: true }); return `${info.dev}:${info.ino}`; }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null; throw error; }
}

async function worktreeForBranch(input: Location, signal?: AbortSignal) {
  if (input.branch.startsWith("-")) throw new Error("Branch names cannot begin with '-'.");
  await run("git", ["check-ref-format", "--branch", input.branch], input.sourcePath, signal);
  const worktrees = parseWorktrees(await run("git", ["worktree", "list", "--porcelain", "-z"], input.sourcePath, signal));
  const main = worktrees[0];
  if (!main || main.bare) throw new Error("gt Worktree requires a normal repository with a main checkout.");
  const cwd = await realpath(main.path);
  if (input.repoRoot !== undefined && cwd !== input.repoRoot) {
    throw new Error(`${input.sourcePath} is no longer the main checkout of the selected repository ${input.repoRoot}; nothing was changed.`);
  }
  const existing = worktrees.find(entry => entry.branch === input.branch);
  if (existing) {
    if (existing === main) {
      throw new Error(input.repoRoot === undefined ? "The requested branch is in the main checkout; select Project checkout to use it."
        : `Branch ${input.branch} is checked out in ${cwd}, the selected repository's shared checkout; gt Worktree never works there, so choose another branch.`);
    }
    if (existing.prunable || existing.locked) throw new Error("The requested worktree is locked or prunable; repair it before attaching.");
    const existingPath = await realpath(existing.path);
    // A shared folder of the project, or an alias of one, is never a thread's own worktree.
    const identity = await pathIdentity(existingPath);
    for (const shared of input.sharedPaths ?? []) {
      if (identity !== null && await pathIdentity(shared) === identity) {
        throw new Error(`Branch ${input.branch} is checked out in ${existingPath}, which is the project's shared folder ${shared}; gt Worktree never works there, so choose another branch.`);
      }
    }
    return { cwd, existingPath };
  }
  return { cwd, existingPath: null };
}

/** Git's view of `path`, with every path real; null outside a work tree. */
async function repositoryAt(path: string, signal?: AbortSignal) {
  try {
    const [top, gitDir, commonDir] = (await run("git", ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], path, signal)).split("\n");
    if (!top || !gitDir || !commonDir) return null;
    return { top: await realpath(top), gitDir: await realpath(gitDir), commonDir: await realpath(resolve(path, commonDir)) };
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/**
 * A selected extra folder must be, itself, the main checkout of a Git repository other than the project's: not a
 * symbolic link, a subdirectory, a linked worktree, submodule or separate-git-dir checkout (its `.git` is a file),
 * or another path to the project's own repository. Returns the folder's real path and its Git directory's identity.
 */
export async function inspectRepository(input: { path: string; defaultPath: string }, signal?: AbortSignal) {
  const folder = `Extra folder ${input.path}`;
  const entry = await lstat(input.path).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
  if (!entry) throw new Error(`${folder} does not exist on this machine.`);
  if (entry.isSymbolicLink()) throw new Error(`${folder} is a symbolic link; add the repository's own directory as the extra folder instead.`);
  if (!entry.isDirectory()) throw new Error(`${folder} is not a directory.`);
  const root = await realpath(input.path);
  const found = await repositoryAt(root, signal);
  if (!found) throw new Error(`${folder} is not in a Git repository.`);
  if (found.top !== root) throw new Error(`${folder} is a subdirectory of the Git repository ${found.top}, not its root.`);
  const dotGit = await lstat(join(root, ".git")).catch(() => null);
  if (!dotGit?.isDirectory() || found.gitDir !== found.commonDir || found.gitDir !== await realpath(join(root, ".git"))) {
    throw new Error(`${folder} is a linked worktree, submodule or separate-git-dir checkout, not a repository's main checkout.`);
  }
  const main = parseWorktrees(await run("git", ["worktree", "list", "--porcelain", "-z"], root, signal))[0];
  if (!main || main.bare || await canonicalPath(main.path) !== root) throw new Error(`${folder} is not the main checkout of its Git repository.`);
  const project = await repositoryAt(input.defaultPath, signal);
  if (!project) throw new Error(`The project's checkout ${input.defaultPath} is not a Git work tree.`);
  if (project.commonDir === found.commonDir) throw new Error(`${folder} is the project's own repository; omit repo to use the project's checkout.`);
  const within = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  if (within(project.top, root) || within(root, project.top)) throw new Error(`${folder} overlaps the project's checkout ${project.top}.`);
  return { repoPath: root, identity: await gitDirectoryIdentity(root) };
}

/**
 * The Git directory's device, inode and birth time: a repository deleted and created again at the same path, even with
 * the same branches, gets another identity.
 */
async function gitDirectoryIdentity(root: string) {
  const info = await stat(join(root, ".git"), { bigint: true });
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

export async function repositoryIdentity(input: { path: string }) {
  try { return { identity: await gitDirectoryIdentity(await realpath(input.path)) }; }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { identity: null }; throw error; }
}

/** Find the branch's existing worktree without contacting any remotes. */
export async function locateWorktree(input: Location, signal?: AbortSignal) {
  const { cwd, existingPath } = await worktreeForBranch(input, signal);
  return { cwd, path: existingPath };
}

export async function planWorktree(input: Location & { baseBranch: string; executable: string; requireExisting?: boolean }, signal?: AbortSignal): Promise<Plan> {
  const requireExisting = input.requireExisting ?? false;
  if (input.baseBranch.startsWith("-")) throw new Error("Starting revisions cannot begin with '-'.");
  const { cwd, existingPath } = await worktreeForBranch(input, signal);
  if (existingPath !== null) return { ...input, requireExisting, cwd, path: existingPath, existing: true, reuseBranch: true, remoteBranch: null };
  const refs = (await run("git", ["for-each-ref", "--format=%(refname)", "refs/heads"], cwd, signal)).split("\n");
  const reuseBranch = refs.includes(`refs/heads/${input.branch}`);
  // gt checks out a same-named remote branch instead of creating one, so it is not a new branch.
  const remoteBranch = reuseBranch ? null : await remoteBranchState(cwd, input.branch, signal);
  if (requireExisting && !reuseBranch && remoteBranch !== "present") {
    throw new Error(remoteBranch === "unknown"
      ? `Branch ${input.branch} is not in this repository and a remote could not be checked; nothing was created because the branch must already exist.`
      : `Branch ${input.branch} does not exist locally or on any remote; nothing was created because the branch must already exist.`);
  }
  let baseBranch = input.baseBranch;
  if (!reuseBranch && !baseBranch) {
    // Prefer the repository's remote default, then local main/master, then HEAD.
    const remoteHead = await run("git", ["for-each-ref", "--format=%(symref)", "refs/remotes/origin/HEAD"], cwd, signal);
    baseBranch = remoteHead.trim() || (refs.includes("refs/heads/main") ? "main" : refs.includes("refs/heads/master") ? "master" : "HEAD");
  }
  if (!reuseBranch) await run("git", ["rev-parse", "--verify", "--end-of-options", `${baseBranch}^{commit}`], cwd, signal);
  return { ...input, requireExisting, baseBranch, cwd, path: null, existing: false, reuseBranch, remoteBranch };
}

async function listRemotes(cwd: string, signal?: AbortSignal) {
  return (await run("git", ["remote"], cwd, signal)).split("\n").map(name => name.trim()).filter(Boolean);
}

/** The branch's tip on each remote as `git ls-remote` reports it; `unknown` when a remote could not be asked. */
export async function remoteBranchTips(cwd: string, branch: string, signal?: AbortSignal) {
  const oids: string[] = [];
  let unknown = false;
  for (const remote of await listRemotes(cwd, signal)) {
    const timeout = AbortSignal.timeout(30000);
    try {
      const listed = await run("git", ["ls-remote", "--heads", remote, `refs/heads/${branch}`], cwd,
        signal ? AbortSignal.any([signal, timeout]) : timeout, undefined, { GIT_TERMINAL_PROMPT: "0" });
      for (const line of listed.split("\n")) if (line.endsWith(`\trefs/heads/${branch}`)) oids.push(line.split("\t")[0]!);
    } catch (error) {
      if (signal?.aborted) throw error;
      unknown = true;
    }
  }
  const state: RemoteState = oids.length > 0 ? "present" : unknown ? "unknown" : "absent";
  return { state, oids };
}

/** Whether any remote has the branch: local remote-tracking refs first, then `git ls-remote`. */
export async function remoteBranchState(cwd: string, branch: string, signal?: AbortSignal): Promise<RemoteState> {
  const remotes = await listRemotes(cwd, signal);
  const tracking = (await run("git", ["for-each-ref", "--format=%(refname)", "refs/remotes"], cwd, signal)).split("\n");
  if (remotes.some(remote => tracking.includes(`refs/remotes/${remote}/${branch}`))) return "present";
  return (await remoteBranchTips(cwd, branch, signal)).state;
}
export async function createWorktree(plan: Plan, signal?: AbortSignal, onOutput?: (text: string) => void) {
  // Recheck immediately before mutation, and make retries attach without rerunning hooks.
  const current = await planWorktree(plan, signal);
  let output = "";
  if (!current.existing) {
    // Without a starting revision gt reuses the local branch, or fetches and tracks the remote one.
    const args = current.reuseBranch || current.remoteBranch === "present"
      ? [plan.branch, "-x", "true"]
      : [
        plan.branch,
        // A remote-tracking ref makes Git configure an upstream; pass its commit instead.
        (await run("git", ["rev-parse", "--verify", "--end-of-options", current.baseBranch + "^{commit}"], current.cwd, signal)).trim(),
        "-x", "true",
      ];
    output = await run(plan.executable, args, current.cwd, signal, onOutput);
  }
  // gt chose the destination; Git's worktree list reports where it put the branch.
  const entries = parseWorktrees(await run("git", ["worktree", "list", "--porcelain", "-z"], current.cwd, signal));
  const created = entries.find(entry => entry.branch === plan.branch);
  if (!created) throw new Error(`gt did not create a worktree for branch ${plan.branch}.`);
  return {
    path: await realpath(created.path), branch: plan.branch, output, repoPath: current.cwd,
    createdWorktree: !current.existing,
    branchOrigin: branchOriginOf(current),
  };
}

const includeFile = ".worktreeinclude";
const isInside = (root: string, path: string) => { const rel = relative(root, path); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };
const describe = (error: unknown) => error instanceof Error ? error.message.trim().slice(0, 300) : String(error);

/**
 * Copies the source checkout's untracked or ignored files matching the `.worktreeinclude` at its root (gitignore syntax,
 * matched by Git) into a new worktree, as bb's Worktree provider does: regular files only, never as a symlink, never over
 * anything the worktree has, never outside it. Paths stay relative to the repository root even when `sourcePath` is a
 * subdirectory of it. Problems are reported, not thrown; returns the transcript lines.
 */
export async function copyIncluded(input: { sourcePath: string; path: string }, signal?: AbortSignal) {
  const copied: string[] = [], skipped: string[] = [];
  try {
    const sourceRoot = (await run("git", ["rev-parse", "--show-toplevel"], input.sourcePath, signal)).trim();
    const text = await readFile(join(sourceRoot, includeFile), "utf8")
      .catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return ""; throw error; });
    if (!text.split(/\r?\n/).map(line => line.trim()).some(line => line && !line.startsWith("#"))) return { messages: [] };
    // Only the include file's patterns apply, so every untracked file is a candidate, ignored or not; `run` keeps only the output's tail.
    const { stdout } = await promisify(execFile)("git", ["ls-files", "--others", "--ignored", `--exclude-from=${includeFile}`, "-z"],
      { cwd: sourceRoot, maxBuffer: 256 * 1024 * 1024, ...(signal ? { signal } : {}) });
    const root = await realpath(input.path);
    for (const file of stdout.split("\0").filter(Boolean)) {
      signal?.throwIfAborted();
      const source = join(sourceRoot, file), target = join(root, file);
      try {
        const info = await lstat(source);
        if (!info.isFile()) { skipped.push(`${file}: ${info.isSymbolicLink() ? "symlink" : "not a regular file"}`); continue; }
        if (await pathExists(target)) { skipped.push(`${file}: already exists in the worktree`); continue; }
        // Check the nearest existing directory before creating any, so nothing is made through a link out of the worktree.
        let existing = dirname(target);
        while (!(await pathExists(existing))) existing = dirname(existing);
        if (!isInside(root, await realpath(existing))) { skipped.push(`${file}: destination escapes the worktree`); continue; }
        await mkdir(dirname(target), { recursive: true });
        if (!isInside(root, await realpath(dirname(target)))) { skipped.push(`${file}: destination escapes the worktree`); continue; }
        await copyFile(source, target, constants.COPYFILE_EXCL);
        copied.push(file);
      } catch (error) { if (signal?.aborted) throw error; skipped.push(`${file}: ${describe(error)}`); }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return { messages: [`Skipped ${includeFile}: ${describe(error)}`] };
  }
  const limit = 20;
  const list = (paths: string[]) => paths.slice(0, limit).join(", ") + (paths.length > limit ? `, and ${paths.length - limit} more` : "");
  return { messages: [
    ...skipped.slice(0, limit).map(entry => `Skipped ${entry}`),
    ...skipped.length > limit ? [`Skipped ${skipped.length - limit} more file(s)`] : [],
    `Copied ${copied.length} file(s) from ${includeFile}${copied.length ? `: ${list(copied)}` : ""}`,
  ] };
}

async function worktreeEntries(repoPath: string, signal?: AbortSignal) {
  const entries = parseWorktrees(await run("git", ["worktree", "list", "--porcelain", "-z"], repoPath, signal));
  return Promise.all(entries.map(async entry => ({ ...entry, path: await canonicalPath(entry.path) })));
}

async function pathExists(path: string) {
  try { await lstat(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export async function inspectWorktree(input: { repoPath: string; path: string }, signal?: AbortSignal): Promise<WorktreeState> {
  const path = await canonicalPath(input.path);
  const entries = await worktreeEntries(input.repoPath, signal);
  const index = entries.findIndex(entry => entry.path === path);
  const exists = await pathExists(path);
  let dirty: string[] = [];
  if (index > 0 && exists) {
    // Ignored files (build output, dependencies) go with the worktree; untracked and modified files block removal.
    const status = await run("git", ["status", "--porcelain=v1", "-z", "--untracked-files=normal"], path, signal);
    const fields = status.split("\0").filter(Boolean);
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!;
      dirty.push(field.slice(3));
      if (field[0] === "R" || field[0] === "C") i++; // a rename's source path follows as its own field
    }
  }
  return { registered: index >= 0, exists, isMain: index === 0, dirtyCount: dirty.length, dirty: dirty.slice(0, 20) };
}

/** `force` discards modified and untracked files; it is used only when the user chose force delete. */
export async function removeWorktree(input: { repoPath: string; path: string; force: boolean }, signal?: AbortSignal) {
  const state = await inspectWorktree(input, signal);
  if (state.isMain) throw new Error("Refusing to remove the repository's main checkout.");
  if (!state.registered) return { removed: !state.exists, message: state.exists ? `${input.path} is not a Git worktree; left in place.` : "Worktree already removed." };
  if (!state.exists) {
    await run("git", ["worktree", "prune"], input.repoPath, signal);
    return { removed: true, message: "Worktree directory was already gone; pruned its Git record." };
  }
  if (state.dirtyCount > 0 && !input.force) return { removed: false, message: `${input.path} has uncommitted changes.` };
  // Without --force Git refuses modified or untracked files, so a change made after the check is never lost.
  await run("git", ["worktree", "remove", ...(input.force ? ["--force"] : []), "--", input.path], input.repoPath, signal);
  return { removed: true, message: `Removed worktree ${input.path}${input.force && state.dirtyCount > 0 ? `, discarding ${state.dirtyCount} uncommitted file(s)` : ""}.` };
}

const remoteEnv = { GIT_TERMINAL_PROMPT: "0" };
const remoteSignal = (signal?: AbortSignal) => { const timeout = AbortSignal.timeout(30000); return signal ? AbortSignal.any([signal, timeout]) : timeout; };
type DefaultTip = { name: string; tip: string };

/** Origin's default branch and its tip as origin advertises them now; null when origin is missing, unreachable or detached. */
async function originDefault(cwd: string, signal?: AbortSignal): Promise<DefaultTip | null> {
  if (!(await listRemotes(cwd, signal)).includes("origin")) return null;
  try {
    const listed = await run("git", ["ls-remote", "--symref", "origin", "HEAD"], cwd, remoteSignal(signal), undefined, remoteEnv);
    const name = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(listed)?.[1];
    const tip = /^([0-9a-f]{40,64})\tHEAD$/m.exec(listed)?.[1];
    return name && tip ? { name, tip } : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

/**
 * Whether `branch` at `oid` is contained in the local default branch (named by `origin`, from `originDefault`) or in
 * origin's default branch tip; any doubt is false. The default branch itself is only ever judged against origin.
 */
async function defaultContains(cwd: string, branch: string, oid: string, origin: DefaultTip, signal?: AbortSignal): Promise<boolean> {
  const hasTip = () => run("git", ["cat-file", "-e", `${origin.tip}^{commit}`], cwd, signal).then(() => true, () => false);
  // Grafts and replace refs can fake ancestry: the check ignores both. Exit 1 (not an ancestor) and any error are false.
  const isAncestor = (target: string) => run("git", ["merge-base", "--is-ancestor", oid, target], cwd, signal, undefined,
    { GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" }).then(() => true, error => { if (signal?.aborted) throw error; return false; });
  try {
    // A repository with a graft file is never judged merged.
    if (process.env.GIT_GRAFT_FILE) return false;
    const graftPath = (await run("git", ["rev-parse", "--git-path", "info/grafts"], cwd, signal)).trim();
    if (await pathExists(isAbsolute(graftPath) ? graftPath : join(cwd, graftPath))) return false;
    // Merged locally, whether or not that merge was pushed. The local default is read as an exact, non-symbolic ref, so
    // a symbolic ref, a case-folding filesystem or a revision expression in origin's name never resolves to `branch`.
    if (branch !== origin.name) {
      const local = (await run("git", ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", `refs/heads/${origin.name}`], cwd, signal))
        .split("\n").map(line => line.split("\0")).find(([name]) => name === `refs/heads/${origin.name}`);
      if (local && !local[2] && local[1] && await isAncestor(local[1])) return true;
    }
    if (!(await hasTip())) {
      // Objects only: no ref mapping, FETCH_HEAD, pruning, tags or submodules, so no local ref changes.
      await run("git", ["fetch", "--quiet", "--no-tags", "--no-prune", "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=",
        "origin", `refs/heads/${origin.name}`], cwd, remoteSignal(signal), undefined, remoteEnv);
      if (!(await hasTip())) return false;
    }
    return await isAncestor(origin.tip);
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

/**
 * Whether the default branch, as origin names it now, contains `branch` at `oid`, locally or at origin's current tip;
 * null when origin cannot be read.
 */
export async function defaultBranchContains(cwd: string, branch: string, oid: string, signal?: AbortSignal): Promise<boolean | null> {
  const origin = await originDefault(cwd, signal);
  return origin ? defaultContains(cwd, branch, oid, origin, signal) : null;
}

async function localTip(repoPath: string, branch: string, signal?: AbortSignal) {
  return (await run("git", ["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`], repoPath, signal)).trim() || null;
}
async function isCheckedOut(repoPath: string, branch: string, signal?: AbortSignal) {
  return (await worktreeEntries(repoPath, signal)).some(entry => entry.branch === branch);
}

/** `checkMerged` also asks whether the default branch, locally or on origin, contains the local tip; otherwise `merged` is null. */
export async function branchState(input: { repoPath: string; branch: string; checkMerged?: boolean }, signal?: AbortSignal): Promise<BranchState> {
  const oid = await localTip(input.repoPath, input.branch, signal);
  const checkedOut = await isCheckedOut(input.repoPath, input.branch, signal);
  const remote = await remoteBranchTips(input.repoPath, input.branch, signal);
  const merged = input.checkMerged && oid ? await defaultBranchContains(input.repoPath, input.branch, oid, signal) : null;
  return { local: oid !== null, oid, checkedOut, remote: remote.state, remoteOids: remote.oids, merged };
}

/**
 * Of these branches, those still at `oid`, checked out nowhere, and contained in the default branch (locally or on origin),
 * and those gone locally.
 * Local checks come first; origin is asked once, and only when some branch is still eligible.
 */
export async function mergedBranches(input: { repoPath: string; branches: { branch: string; oid: string }[] }, signal?: AbortSignal) {
  const eligible: { branch: string; oid: string }[] = [];
  const gone: string[] = [];
  for (const entry of input.branches) {
    const tip = await localTip(input.repoPath, entry.branch, signal);
    if (!tip) gone.push(entry.branch);
    if (tip !== entry.oid) continue;
    if (await isCheckedOut(input.repoPath, entry.branch, signal)) continue;
    eligible.push(entry);
  }
  const origin = eligible.length > 0 ? await originDefault(input.repoPath, signal) : null;
  const merged: string[] = [];
  if (origin) for (const entry of eligible) if (await defaultContains(input.repoPath, entry.branch, entry.oid, origin, signal)) merged.push(entry.branch);
  return { merged, gone };
}

/**
 * Deletes a local branch only while it is unchanged since `oid` and checked out nowhere; remotes are never changed.
 * `remote` is the condition the decision relied on: gone everywhere, holding this exact tip, contained in the default
 * branch locally or on origin (re-read from origin now), or not required.
 */
export async function deleteBranch(input: { repoPath: string; branch: string; oid: string; remote: "absent" | "matches" | "merged" | "any" }, signal?: AbortSignal) {
  const oid = await localTip(input.repoPath, input.branch, signal);
  if (!oid) return { deleted: false, message: `Branch ${input.branch} is already gone.` };
  if (oid !== input.oid) return { deleted: false, message: `Kept branch ${input.branch}: its tip changed since the decision.` };
  if (input.remote === "absent" || input.remote === "matches") {
    const remote = await remoteBranchTips(input.repoPath, input.branch, signal);
    if (input.remote === "absent" && remote.state !== "absent") {
      return { deleted: false, message: `Kept branch ${input.branch}: it ${remote.state === "present" ? "now exists on a remote" : "could not be checked on every remote"}.` };
    }
    if (input.remote === "matches" && !remote.oids.includes(input.oid)) return { deleted: false, message: `Kept branch ${input.branch}: no remote has its tip.` };
  }
  if (input.remote === "merged" && await defaultBranchContains(input.repoPath, input.branch, input.oid, signal) !== true) {
    return { deleted: false, message: `Kept branch ${input.branch}: the default branch could not be confirmed to contain its tip.` };
  }
  // Checked again right before deleting. The gap to `branch -D` is tiny and the branch is checked out nowhere, so nothing
  // commits to it in practice; `branch -D` itself refuses branches a worktree uses (including a paused rebase or bisect),
  // deletes the named ref rather than a symbolic target, and removes its config.
  if (await localTip(input.repoPath, input.branch, signal) !== input.oid) return { deleted: false, message: `Kept branch ${input.branch}: its tip changed since the decision.` };
  if (await isCheckedOut(input.repoPath, input.branch, signal)) return { deleted: false, message: `Kept branch ${input.branch}: it is checked out in a worktree.` };
  try { await run("git", ["branch", "-D", input.branch], input.repoPath, signal); }
  catch (error) {
    if (signal?.aborted) throw error;
    return { deleted: false, message: `Kept branch ${input.branch}: Git refused to delete it (${error instanceof Error ? error.message.trim().slice(0, 300) : String(error)}).` };
  }
  return { deleted: true, message: `Deleted local branch ${input.branch} (was ${input.oid.slice(0, 12)}).` };
}

export function summarizePullRequests(rows: { state: string; headRefOid?: string; number?: number; url?: string; author?: string }[]) {
  const open = rows.find(row => row.state.toUpperCase() === "OPEN");
  // gh lists newest first; a finished PR's head is what the branch must match.
  const finished = rows.find(row => row.state.toUpperCase() === "MERGED") ?? rows.find(row => row.state.toUpperCase() === "CLOSED");
  const chosen = open ?? finished;
  const state: PullRequestState = open ? "open" : !finished ? "none" : finished.state.toUpperCase() === "MERGED" ? "merged" : "closed";
  return { state, headOid: chosen?.headRefOid ?? null, number: chosen?.number ?? null, url: chosen?.url ?? null, author: chosen?.author ?? null };
}

/** The branch's pull request from the machine's gh, including the head commit bb's pull request plugin does not expose. */
export async function githubPullRequest(input: { repoPath: string; branch: string }, signal?: AbortSignal) {
  try {
    const timeout = AbortSignal.timeout(60000);
    const text = await run("gh", ["pr", "list", "--head", input.branch, "--state", "all", "--json", "state,headRefOid,number,url,author", "--limit", "50"],
      input.repoPath, signal ? AbortSignal.any([signal, timeout]) : timeout, undefined, { GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" });
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return { state: "unknown" as const, headOid: null, number: null, url: null, author: null, message: "gh returned an unexpected pull request list." };
    const rows = parsed.flatMap(row => row && typeof row === "object" && "state" in row && typeof row.state === "string" ? [{
      state: row.state,
      ...("headRefOid" in row && typeof row.headRefOid === "string" ? { headRefOid: row.headRefOid } : {}),
      ...("number" in row && typeof row.number === "number" ? { number: row.number } : {}),
      ...("url" in row && typeof row.url === "string" ? { url: row.url } : {}),
      ...("author" in row && row.author && typeof row.author === "object" && "login" in row.author && typeof row.author.login === "string" ? { author: row.author.login } : {}),
    }] : []);
    return { ...summarizePullRequests(rows), message: `gh found ${parsed.length} pull request(s).` };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { state: "unknown" as const, headOid: null, number: null, url: null, author: null, message: error instanceof Error ? error.message.slice(0, 500) : String(error) };
  }
}
