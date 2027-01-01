import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, parseFiles, splitPatches, Unmerged, type Endpoint, type RefFile } from "./refs.ts";

// Host RPC output is capped at 8 MiB. Leave room for the rest of the reply.
const limit = 8 * 1024 * 1024 - 64 * 1024;
// Git output to hold for a file that moved into or out of a folder of the same name.
const folderLimit = 256 * 1024 * 1024;

/** A refusal the user should read as written. */
class Refused extends Error {}
class TooLarge extends Error {}
type Failure = Error & { code?: string | number; stderr?: string };

function git(cwd: string, args: string[], signal: AbortSignal, env: Record<string, string> = {}, maxBuffer = Infinity) {
  return new Promise<string>((done, fail) => execFile("git", args, {
    cwd, signal, maxBuffer, encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...env },
  }, (error, stdout, stderr) => {
    if (!error) return done(stdout);
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return fail(new TooLarge());
    // A string code means git did not run: not found, a missing folder or an abort.
    if (typeof error.code === "string" && !signal.aborted) return fail(new Refused(`Could not run git in ${cwd}.`));
    fail(Object.assign(error, { stderr }));
  }));
}

// git's last error line, without credentials a remote URL might carry.
function reason(stderr = "") {
  const lines = stderr.split("\n").map(line => line.trim()).filter(Boolean).reverse();
  const line = lines.find(item => /^(fatal|error):/.test(item)) ?? lines[0] ?? "git failed.";
  return line.replace(/^(fatal|error):\s*/, "").replace(/([a-z][\w+.-]*:\/\/)[^\s/@]*@/gi, "$1").slice(0, 200);
}

function checkout(path: string, signal: AbortSignal) {
  const run = (args: string[], env?: Record<string, string>, maxBuffer?: number) => git(path, args, signal, env, maxBuffer);
  const commits = new Map<string, Promise<string>>();
  let remote: Promise<string | null> | undefined;

  // The commit a ref names here, or null.
  async function local(ref: string) {
    try {
      return (await run(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).trim();
    } catch (error) {
      if ((error as Failure).stderr?.includes("not a git repository")) throw new Refused("This checkout is not a Git repository.");
      if (error instanceof Refused || signal.aborted) throw error;
      return null;
    }
  }

  // The current branch's remote, else origin, else the only remote.
  async function findRemote() {
    const branch = (await run(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
    const upstream = branch ? (await run(["config", "--get", `branch.${branch}.remote`]).catch(() => "")).trim() : "";
    const remotes = (await run(["remote"])).split("\n").filter(name => name && !name.startsWith("-"));
    return [upstream, "origin"].find(name => remotes.includes(name)) ?? (remotes.length === 1 ? remotes[0] : null);
  }

  // Fetch one ref, with no tags, into a private ref of this request alone. The
  // empty refmap keeps configured mappings from updating branches.
  async function fetch(ref: string) {
    const name = await (remote ??= findRemote());
    if (!name) throw new Refused(`“${ref}” is not a commit in this checkout, which has no remote to fetch it from.`);
    const missing = `“${ref}” is not a commit in this checkout or on ${name}.`;
    const wanted = ref.startsWith(`${name}/`) ? ref.slice(name.length + 1) : ref;
    // Only a plain branch, tag or commit name, never a refspec or an option.
    if (/^[-+]/.test(wanted) || !await run(["check-ref-format", "--allow-onelevel", wanted]).then(() => true, () => false)) {
      throw new Refused(`“${ref}” is not a commit in this checkout.`);
    }
    const scratch = `refs/annotate/fetch/${randomUUID()}`;
    try {
      await run(["-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "--quiet", "--no-tags",
        "--no-recurse-submodules", "--no-write-fetch-head", "--refmap=", name, `+${wanted}:${scratch}`]);
      const sha = await local(scratch);
      if (!sha) throw new Refused(missing);
      return sha;
    } catch (error) {
      if (error instanceof Refused || signal.aborted) throw error;
      const why = reason((error as Failure).stderr);
      throw new Refused(/couldn't find remote ref/i.test(why) ? missing : `Could not fetch “${ref}” from ${name}: ${why}`);
    } finally {
      // The commit stays in the object store. Clean up even after an abort.
      await git(path, ["update-ref", "-d", scratch], AbortSignal.timeout(10_000)).catch(() => {});
    }
  }

  // Each ref resolves, and is fetched, at most once per request.
  function commit(ref: string) {
    if (ref.startsWith("-")) return Promise.reject(new Refused(`“${ref}” is not a commit in this checkout.`));
    let sha = commits.get(ref);
    if (!sha) commits.set(ref, sha = local(ref).then(found => found ?? fetch(ref)));
    return sha;
  }

  // A copy of the index that also lists untracked files, all or just those the
  // pathspecs match, so the working tree side includes them. The checkout's own index
  // stays untouched.
  async function worktreeIndex(dir: string, pathspecs: string[]) {
    const index = join(dir, "index");
    const current = resolve(path, (await run(["rev-parse", "--git-path", "index"])).trim());
    await copyFile(current, index).catch((error: Failure) => { if (error.code !== "ENOENT") throw error; });
    const env = { GIT_INDEX_FILE: index };
    // Directories are nested repositories, which a commit cannot be compared with.
    const untracked = (await run(["ls-files", "-z", "--others", "--exclude-standard", "--", ...pathspecs], env))
      .split("\0").filter(item => item && !item.endsWith("/"));
    if (untracked.length) {
      const list = join(dir, "untracked");
      await writeFile(list, untracked.join("\0"));
      await run(["add", "--intent-to-add", `--pathspec-from-file=${list}`, "--pathspec-file-nul"],
        { ...env, GIT_LITERAL_PATHSPECS: "1" });
    }
    return env;
  }

  // Runs git diff on all files or just those the pathspecs match. null is the working tree.
  async function compare(a: string | null, b: string | null, format: string[], pathspecs: string[] = [], maxBuffer?: number) {
    const dir = a && b ? null : await mkdtemp(join(tmpdir(), "annotate-"));
    try {
      const env = dir ? await worktreeIndex(dir, pathspecs) : {};
      // `git diff <commit>` compares it with the working tree, and -R swaps the sides.
      const sides = a && b ? [a, b] : a ? [a] : ["-R", b!];
      // A fixed layout and no external programs, whatever the user's git config
      // says. --relative keeps to the checkout if it is a repository subfolder.
      return await run(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--find-renames",
        "--src-prefix=a/", "--dst-prefix=b/", "--relative", "-z", ...format, ...sides, "--", ...pathspecs], env, maxBuffer);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }

  async function diff(from: Endpoint, to: Endpoint, after: string | null) {
    const a = "ref" in from ? await commit(from.ref) : null;
    const b = "ref" in to ? await commit(to.ref) : null;
    const result = { ok: true as const, from: a ?? "worktree", to: b ?? "worktree", files: [] as RefFile[], more: false };
    if (!a && !b) return result;
    let files;
    try {
      files = parseFiles(await compare(a, b, ["--name-status"]));
    } catch (error) {
      if (error instanceof Unmerged) throw new Refused("This checkout has unresolved conflicts. Resolve them, then compare with the current worktree.");
      throw error;
    }
    // Continuing by path and not by position stays right if the working tree changes in between.
    files = files.filter(file => !after || file.path > after).sort((a, b) => a.path < b.path ? -1 : 1);
    let size = 0;
    for (const file of files) {
      size += Buffer.byteLength(JSON.stringify(file)) + 1;
      if (size > limit) {
        result.more = true;
        break;
      }
      result.files.push(file);
    }
    return result;
  }

  async function patch({ from, to, path, previousPath }: { from: Endpoint; to: Endpoint; path: string; previousPath: string | null }) {
    const a = "ref" in from ? await commit(from.ref) : null;
    const b = "ref" in to ? await commit(to.ref) : null;
    // A path also matches the files under a folder that replaced it. Leave them
    // out, so that the limit applies to this file alone. When the file moved into
    // or out of that folder, git has to diff the whole folder, so allow for more.
    const paths = previousPath ? [previousPath, path] : [path];
    const nested = paths.some(folder => paths.some(item => item.startsWith(folder + "/")));
    const pathspecs = [...paths.map(item => `:(literal)${item}`),
      ...nested ? [] : paths.map(item => `:(exclude,glob)${item.replace(/[\\*?[]/g, "\\$&")}/**`)];
    try {
      // One run gives the names, then a NUL, then the patches.
      const output = a || b ? await compare(a, b, ["--raw", "--patch"], pathspecs, nested ? folderLimit : limit) : "";
      const cut = output.indexOf("\0\0");
      if (output && cut < 0) throw new Error("Could not read the git diff output.");
      const file = splitPatches(output.slice(0, cut + 1), output.slice(cut + 2)).find(file => file.path === path);
      if (!file) throw new Refused("This file no longer differs. Compare again.");
      return Buffer.byteLength(JSON.stringify(file.patch)) > limit ? null : file.patch;
    } catch (error) {
      if (error instanceof TooLarge) return null;
      if (error instanceof Unmerged) throw new Refused("This file has an unresolved conflict. Resolve it, then compare again.");
      throw error;
    }
  }

  async function suggestions() {
    const [branches, log] = await Promise.all([
      run(["for-each-ref", "--sort=-committerdate", "--count=100", "--format=%(refname:short)", "refs/heads"]).catch(() => ""),
      run(["log", "-n", "10", "--format=%H %s", "HEAD", "--"]).catch(() => ""),
    ]);
    return {
      branches: branches.split("\n").filter(Boolean),
      commits: log.split("\n").filter(Boolean).map(line => ({ sha: line.slice(0, line.indexOf(" ")), subject: line.slice(line.indexOf(" ") + 1) })),
    };
  }

  return { diff, patch, suggestions };
}

async function refusable<T>(result: Promise<T>) {
  try {
    return await result;
  } catch (error) {
    if (error instanceof Refused) return { ok: false as const, message: error.message };
    throw error;
  }
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    suggestions: ({ path }, { signal }) => checkout(path, signal).suggestions(),
    diff: ({ path, from, to, after }, { signal }) => refusable(checkout(path, signal).diff(from, to, after)),
    patch: ({ checkout: path, file }, { signal }) => refusable(
      checkout(path, signal).patch(file).then(patch => ({ ok: true as const, patch }))),
  },
});
