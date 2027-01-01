/**
 * Bounded, read-only search for generated developer folders by name and marker files. It lists
 * folders only, never follows symlinks or leaves the root's filesystem, and stops at each match.
 * The only files opened are cache markers: `CACHEDIR.TAG` and the Go build cache's README.
 */
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { goTrim } from "../caches/gocache.ts";

export type ArtifactKind = "venv" | "node-modules" | "rust-target" | "mypy" | "python-cache" | "tox" | "web-build" | "uv-cache" | "go-build" | "go-mod" | "npm-cache" | "pnpm-store" | "tagged";

export const walkLimits = { depth: 10, folders: 150_000, matches: 800, timeMs: 60_000, batch: 32 } as const;

const byName: Record<string, ArtifactKind> = {
  node_modules: "node-modules", ".mypy_cache": "mypy", ".pytest_cache": "python-cache", ".ruff_cache": "python-cache", ".tox": "tox", ".nox": "tox",
  ".next": "web-build", ".nuxt": "web-build", ".svelte-kit": "web-build", ".angular": "web-build", ".turbo": "web-build", ".parcel-cache": "web-build",
};
const uvBucket = /^(archive|wheels|simple|builds|sdists|interpreter|environments|git)-v\d+$/;
const tagSignature = "Signature: 8a477f597d28d172789f06886806bc55";

/** Folders directly in home that hold no projects: app data, and media macOS asks permission for. */
const skippedInHome = new Set(["Library", "Applications", "Movies", "Music", "Pictures", "Public"]);

const isFolder = async (path: string) => (await lstat(path).catch(() => null))?.isDirectory() ?? false;

async function startsWith(path: string, prefix: string): Promise<boolean> {
  try {
    if (!(await lstat(path)).isFile()) return false;
    const file = await open(path, "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(prefix.length), 0, prefix.length, 0);
      return buffer.subarray(0, bytesRead).toString("utf8") === prefix;
    } finally { await file.close(); }
  } catch { return false; }
}

/** What a folder is by the names and markers in it. Also used to check one folder again before a change. */
export async function classify(path: string, name: string, names: ReadonlySet<string>): Promise<ArtifactKind | null> {
  if (names.has("pyvenv.cfg")) return "venv";
  if (name === "target" && names.has(".rustc_info.json")) return "rust-target";
  if (names.has("00") && names.has("ff") && names.has("README") && await startsWith(join(path, "README"), goTrim.readme)) return "go-build";
  if (names.has("cache") && await isFolder(join(path, "cache/download")) && (await lstat(join(path, "cache/lock")).catch(() => null))?.isFile()) return "go-mod";
  if (name === "_cacache" && names.has("index-v5") && names.has("content-v2")) return "npm-cache";
  if (/^v\d+$/.test(name) && names.has("files") && (names.has("index") || names.has("index.db") || await isFolder(join(path, "files/00")))) return "pnpm-store";
  if (!names.has("CACHEDIR.TAG") || !await startsWith(join(path, "CACHEDIR.TAG"), tagSignature)) return null;
  return [...names].some(entry => uvBucket.test(entry)) ? "uv-cache" : name === "target" ? "rust-target" : "tagged";
}

export type Root = { path: string; depth?: number; home?: boolean };
export type Found = { kind: ArtifactKind; path: string };

/** `complete` is false when a limit stopped the search. `skip` paths are neither matched nor entered. */
export async function findArtifacts(roots: readonly Root[], options: { skip: ReadonlySet<string>; signal: AbortSignal; now(): number }): Promise<{ found: Found[]; complete: boolean }> {
  const found = new Map<string, ArtifactKind>();
  const seen = new Set<string>();
  const started = options.now();
  const uid = process.getuid?.();
  let complete = true;
  for (const root of roots) {
    const top = await lstat(root.path).catch(() => null);
    if (!top?.isDirectory()) continue;
    const queue = [{ path: root.path, name: "", depth: 0 }];
    // Breadth first, so a limit drops the deepest folders and not whole projects.
    for (let at = 0; at < queue.length;) {
      options.signal.throwIfAborted();
      if (seen.size >= walkLimits.folders || found.size >= walkLimits.matches || options.now() - started > walkLimits.timeMs) { complete = false; break; }
      // The queue grows while a batch runs, so advance by what this batch took.
      const batch = queue.slice(at, at + walkLimits.batch);
      at += batch.length;
      await Promise.all(batch.map(async ({ path, name, depth }) => {
        if (seen.has(path) || options.skip.has(path)) return;
        seen.add(path);
        if (depth > 0) {
          const info = await lstat(path).catch(() => null);
          if (!info?.isDirectory() || info.dev !== top.dev || (uid !== undefined && info.uid !== uid)) return;
          const named = Object.hasOwn(byName, name) ? byName[name] : undefined;
          if (named) { found.set(path, named); return; }
        }
        const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
        if (depth > 0) {
          const kind = await classify(path, name, new Set(entries.map(entry => entry.name)));
          if (kind) { found.set(path, kind); return; }
        }
        if (depth >= (root.depth ?? walkLimits.depth)) return;
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name === ".git") continue;
          if (root.home && depth === 0 && (entry.name.startsWith(".") || skippedInHome.has(entry.name))) continue;
          queue.push({ path: join(path, entry.name), name: entry.name, depth: depth + 1 });
        }
      }));
    }
    if (!complete) break;
  }
  return { found: [...found].map(([path, kind]) => ({ path, kind })).sort((left, right) => left.path < right.path ? -1 : 1), complete };
}
