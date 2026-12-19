/**
 * Go build cache age trim: the same rule as Go's own `trimSubdir` (cmd/go/internal/cache), with a
 * shorter age. Go keeps entries 5 days and refreshes an entry's mtime on use at most once an hour,
 * so the cutoff adds that hour. Only `<64 hex>-a` and `<64 hex>-d` entries in the 256 shard folders
 * qualify; `-d` folders are cached executables. Read-only: this module only lists and measures.
 */
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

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
