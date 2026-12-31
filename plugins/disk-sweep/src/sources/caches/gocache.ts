/**
 * Go build cache age trim: the same rule as Go's own `trimSubdir` (cmd/go/internal/cache), with a
 * shorter age. Go keeps entries 5 days and refreshes an entry's mtime on use at most once an hour,
 * so the cutoff adds that hour. Only `<64 hex>-a` and `<64 hex>-d` entries in the 256 shard folders
 * qualify; `-d` folders are cached executables. Read-only: this module only lists and measures.
 */
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

export const goTrim = {
  /** Unused for this long, plus Go's one-hour mtime refresh margin. */
  ageMs: 48 * 3600_000,
  marginMs: 3600_000,
  /** Largest exact list one operation carries; the oldest entries go first. Run again for the rest. */
  maxEntries: 20_000,
  readme: "This directory holds cached build artifacts from the Go build system.",
} as const;

const entryName = /^[0-9a-f]{64}-[ad]$/;

/** Cutoff on a whole hour, so a dry run and its apply a few minutes later list the same entries. */
export function goCutoff(now: number) {
  return Math.floor(now / 3600_000) * 3600_000 - goTrim.ageMs - goTrim.marginMs;
}

export type GoEntries = { paths: string[]; bytes: number; total: number; capped: boolean };

async function allocated(path: string): Promise<number> {
  const stats = await lstat(path);
  let bytes = stats.blocks * 512;
  if (stats.isDirectory()) {
    for (const child of await readdir(path)) bytes += await allocated(join(path, child)).catch(() => 0);
  }
  return bytes;
}

/**
 * Refuse a GOCACHE that is not plainly Go's own build cache: relative, `off`, behind a symlink,
 * owned by someone else, overlapping the module cache, GOROOT or GOPATH, or missing Go's README.
 * Returns null when it is fine.
 */
export async function goCacheProblem(env: { GOCACHE?: string; GOMODCACHE?: string; GOROOT?: string; GOPATH?: string }): Promise<string | null> {
  const cache = env.GOCACHE ?? "";
  if (!cache.startsWith("/") || cache === "/") return `GOCACHE is ${cache ? `"${cache}"` : "unset"}, not an absolute cache folder`;
  const stats = await lstat(cache).catch(() => null);
  if (!stats) return null;
  if (!stats.isDirectory()) return "GOCACHE is not a folder";
  if (await realpath(cache) !== cache) return "GOCACHE goes through a symlink";
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) return "GOCACHE belongs to another user";
  const protectedRoots = [env.GOMODCACHE, env.GOROOT, ...(env.GOPATH ?? "").split(":")].filter((root): root is string => !!root);
  const inside = (child: string, parent: string) => child === parent || child.startsWith(`${parent.replace(/\/$/, "")}/`);
  const overlap = protectedRoots.find(root => inside(cache, root) || inside(root, cache));
  if (overlap) return `GOCACHE overlaps ${overlap}`;
  const readme = await readFile(join(cache, "README"), "utf8").catch(() => "");
  if (!readme.startsWith(goTrim.readme)) return "GOCACHE has no Go build cache README";
  return null;
}

/** One folder's own identity: another folder at the same path has another one. Sizes and use do not change it. */
export async function folderIdentity(path: string): Promise<string> {
  const stats = await lstat(path);
  return [stats.dev, stats.ino, Math.round(stats.birthtimeMs)].join(":");
}

/** Why a folder is not plainly yours at exactly this path, or null. */
export async function ownFolderProblem(path: string, home: string): Promise<string | null> {
  if (!isAbsolute(path) || resolve(path) !== path || path === "/") return "Not a normalized folder path";
  const stats = await lstat(path).catch(() => null);
  if (!stats?.isDirectory()) return "Not a folder";
  if (await realpath(path) !== path) return "Reached through a symbolic link";
  if (stats.uid !== process.getuid?.()) return "Belongs to another user";
  if (home === path || home.startsWith(`${path}/`)) return "Contains your home folder";
  return null;
}

/**
 * `go clean -modcache` deletes the whole folder, so everything in it must look like Go's: the
 * download folder and lock, and module folders named after a host or `module@version`.
 */
export async function goModCacheProblem(cache: string, env: { GOROOT?: string; GOCACHE?: string; GOPATH?: string }, home = ""): Promise<{ problem: string | null; identity: string }> {
  const identity = await folderIdentity(cache).catch(() => "gone");
  const stop = (problem: string) => ({ problem, identity });
  const own = await ownFolderProblem(cache, home);
  if (own) return stop(own);
  const inside = (child: string, parent: string) => child === parent || child.startsWith(`${parent}/`);
  if (env.GOROOT && (inside(env.GOROOT, cache) || inside(cache, env.GOROOT))) return stop("The installed Go runs from this folder");
  if ([env.GOCACHE, ...(env.GOPATH ?? "").split(":")].some(root => root && inside(root, cache))) return stop("Contains GOPATH or the build cache");
  if (!(await lstat(join(cache, "cache/download")).catch(() => null))?.isDirectory()) return stop("Has no Go module download folder");
  for (const entry of await readdir(cache, { withFileTypes: true })) {
    if (entry.name === ".DS_Store" || entry.isDirectory() && (entry.name === "cache" || /[.@]/.test(entry.name.slice(1)))) continue;
    return stop(`Holds something that is not a Go module: ${entry.name}`);
  }
  return { problem: null, identity };
}

/** Entries last used before `cutoff`, oldest first, capped. Symlinks and other names are skipped. */
export async function oldGoEntries(cache: string, cutoff: number): Promise<GoEntries> {
  const found: { path: string; mtime: number }[] = [];
  for (let shard = 0; shard < 256; shard++) {
    const dir = join(cache, shard.toString(16).padStart(2, "0"));
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!entryName.test(name)) continue;
      const path = join(dir, name);
      const stats = await lstat(path).catch(() => null);
      if (!stats || !(stats.isFile() || stats.isDirectory())) continue;
      if (stats.mtimeMs < cutoff) found.push({ path, mtime: stats.mtimeMs });
    }
  }
  found.sort((left, right) => left.mtime - right.mtime || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const kept = found.slice(0, goTrim.maxEntries);
  let bytes = 0;
  for (const entry of kept) bytes += await allocated(entry.path).catch(() => 0);
  return { paths: kept.map(entry => entry.path), bytes, total: found.length, capped: found.length > kept.length };
}
