/**
 * Caches outside the one each tool reports: an agent's own Go or uv cache in a temporary folder, a
 * default folder left behind after a tool was configured elsewhere, an older pnpm store. Each has
 * its own row and runs the tool's own command, pinned to that folder. Everything here is picked one
 * by one. The key carries the path; every read checks the folder's owner, markers and identity again.
 */
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { within } from "../../shared/overlap.ts";
import type { HostContext } from "../../shared/source.ts";
import type { ToolStatus } from "../../shared/model.ts";
import { searchFolders } from "../artifacts/search.ts";
import { classify, type ArtifactKind } from "../artifacts/walk.ts";
import { folderIdentity, goCacheProblem, goModCacheProblem, ownFolderProblem } from "./gocache.ts";
import { anyOf, busyReason, invocations, naming } from "./procs.ts";
import {
  absolute, atLeast, goBusy, goClean, goModBusy, goModClean, goModWarning, isDir, lastLine, minutes, npmQuietFlags, npmWrites, pnpmQuietEnv, pnpmWrites, query, readGoEnv, sized, versionOf,
  type CacheTool, type Extra, type Found,
} from "./tools.ts";

export type StandaloneKind = Extract<ArtifactKind, "go-build" | "go-mod" | "uv-cache" | "npm-cache" | "pnpm-store">;
export const standaloneTools: Record<StandaloneKind, CacheTool> = { "go-build": "go", "go-mod": "go", "uv-cache": "uv", "npm-cache": "npm", "pnpm-store": "pnpm" };
export const isStandaloneKind = (kind: string): kind is StandaloneKind => Object.hasOwn(standaloneTools, kind);

export type Standalone = { kind: StandaloneKind; path: string };
export const standaloneKey = ({ kind, path }: Standalone) => `${kind}@${path}`;
export function parseStandaloneKey(key: string): Standalone | null {
  const at = key.indexOf("@/");
  const kind = key.slice(0, Math.max(0, at));
  return at > 0 && isStandaloneKind(kind) ? { kind, path: key.slice(at + 1) } : null;
}

/** Default folders to look at besides the search, which skips them. */
const defaults: readonly (Standalone & { children?: boolean })[] = [
  { kind: "go-build", path: "Library/Caches/go-build" }, { kind: "go-build", path: ".cache/go-build" }, { kind: "go-mod", path: "go/pkg/mod" },
  { kind: "uv-cache", path: ".cache/uv" }, { kind: "npm-cache", path: ".npm/_cacache" },
  { kind: "pnpm-store", path: "Library/pnpm/store", children: true }, { kind: "pnpm-store", path: ".local/share/pnpm/store", children: true },
];

/** The kind of tool cache a folder is right now, from its own names and markers. */
export async function kindOf(path: string): Promise<StandaloneKind | null> {
  const names = await readdir(path).catch(() => null);
  const kind = names && await classify(path, basename(path), new Set(names));
  return kind && isStandaloneKind(kind) ? kind : null;
}

/** Every standalone cache of this scan, without the ones `taken` already covers. */
export async function findStandalone(ctx: HostContext, taken: readonly string[]): Promise<Standalone[]> {
  const found = (await searchFolders(ctx)).found.flatMap(({ kind, path }) => isStandaloneKind(kind) ? [{ kind, path }] : []);
  for (const { path, children } of defaults) {
    const folder = join(ctx.home, path);
    const candidates = children ? (await readdir(folder).catch(() => [])).map(name => join(folder, name)) : [folder];
    for (const candidate of candidates) {
      const kind = await kindOf(candidate);
      if (kind) found.push({ kind, path: candidate });
    }
  }
  const unique = new Map(found.map(entry => [entry.path, entry]));
  return [...unique.values()].filter(({ path }) => !taken.some(other => within(path, other) || within(other, path)));
}

// Versions and settings do not change within one scan, dry run or apply; the folder is read fresh.
const answers = new WeakMap<HostContext, Map<string, Promise<unknown>>>();
function once<T>(ctx: HostContext, name: string, ask: () => Promise<T>): Promise<T> {
  const known = answers.get(ctx) ?? new Map<string, Promise<unknown>>();
  answers.set(ctx, known);
  if (!known.has(name)) known.set(name, ask());
  return known.get(name) as Promise<T>;
}

/** uv deletes the whole folder on clean, so every entry must be one uv makes. */
const uvEntry = /^([a-z][a-z-]*-v\d+|CACHEDIR\.TAG|\.gitignore|\.lock|\.git|\.DS_Store)$/;
const uvClean = (root: string, version: string, identity: string, env: Record<string, string>, blocked: string | null): Extra => ({
  id: "clean-all", label: "Clear all with uv cache clean", blocked, gain: sized("upTo"),
  warning: "Packages download and build again. Environments linked into this cache with symbolic links stop working.",
  operation: {
    title: "Clear a separate uv cache",
    effects: `Runs uv cache clean on ${root}: removes that whole cache folder. The shared uv cache stays. Ignores uv config files (--no-config). Never --force, so uv refuses while another uv holds the cache.`,
    step: { type: "command", args: ["cache", "clean", "--cache-dir", root, "--no-config"], env, timeoutMs: minutes(5) },
    gain: { kind: "upTo", bytes: null }, measurePaths: [root], fingerprint: { version, cache: root, identity },
  },
});

/** Read one standalone cache again. Null when it is gone or no longer this kind of cache. */
export async function readStandalone(ctx: HostContext, { kind, path }: Standalone, status: ToolStatus): Promise<Found | null> {
  if (!await isDir(path) || await kindOf(path) !== kind) return null;
  const own = await ownFolderProblem(path, ctx.home);
  const identity = await folderIdentity(path);
  const base = { detail: path, paths: [path], provenance: [`Found by its own markers · cleaned with ${status.tool}`] };
  if (kind === "go-build" || kind === "go-mod") {
    const env = await once(ctx, "go", () => readGoEnv(ctx));
    const version = env.GOVERSION || "unknown";
    if (kind === "go-build") {
      const { blocked, warning, id, label, gain, operation } = { ...goClean(path, version, { identity }), blocked: own ?? await goCacheProblem({ ...env, GOCACHE: path }) };
      return { ...base, label: "Separate Go build cache", notes: ["Outside the shared cache, often left by an isolated agent or test run."], gain, action: { id, label }, warning, blocked, busy: goBusy, operation };
    }
    const { problem } = await goModCacheProblem(path, { ...env, GOPATH: "" }, ctx.home);
    return { ...base, label: "Separate Go module cache", notes: ["Go modules downloaded outside the shared cache."], gain: sized("exact"), warning: goModWarning, blocked: own ?? problem, busy: goModBusy(path), ...goModClean(path, version, { identity }) };
  }
  if (kind === "uv-cache") {
    const version = await once(ctx, "uv", () => versionOf(ctx, "uv", ["--version"], /^uv (\d+\.\d+\.\d+)/m));
    const env: Record<string, string> = atLeast(version, "0.9.4") ? { UV_LOCK_TIMEOUT: "20" } : {};
    const other = (await readdir(path)).find(name => !uvEntry.test(name));
    return {
      ...base, label: "Separate uv cache", notes: ["Outside the shared cache, often left by an isolated agent or test run."], gain: sized("upTo"),
      action: { id: "prune", label: "Prune with uv cache prune" }, warning: "uv removes entries it no longer needs from this cache. An environment may download them again.", blocked: own,
      busy: processes => busyReason("uv", anyOf(invocations(processes, ["uv", "uvx"]))),
      operation: {
        title: "Prune a separate uv cache",
        effects: `Runs uv cache prune on ${path}: removes unused entries. uv decides the exact set. The shared uv cache stays. Ignores uv config files (--no-config).`,
        step: { type: "command", args: ["cache", "prune", "--cache-dir", path, "--no-config"], env, timeoutMs: minutes(5) },
        gain: { kind: "upTo", bytes: null }, measurePaths: [path], fingerprint: { version, cache: path, identity },
      },
      more: [uvClean(path, version, identity, env, own ?? (other ? `Holds something uv did not make: ${other}` : null))],
    };
  }
  if (kind === "npm-cache") {
    const root = dirname(path);
    const flags = npmQuietFlags(ctx);
    const version = await once(ctx, "npm", () => versionOf(ctx, "npm", ["--version", ...flags], /^(\d+\.\d+\.\d+)/m));
    return {
      ...base, label: "Separate npm package cache", notes: ["Outside the cache npm uses now."], gain: sized("exact"),
      action: { id: "clean", label: "Clear with npm cache clean" }, warning: "npm downloads packages again for whatever uses this cache.", blocked: own,
      busy: processes => busyReason("npm", naming(invocations(processes, ["npm"]), npmWrites)),
      operation: {
        title: "Clean a separate npm package cache",
        effects: `Removes ${path} (npm cache clean; --force is npm's required confirmation for a whole-cache clean). Keeps everything else in ${root} and the shared npm cache.`,
        step: { type: "command", args: ["cache", "clean", "--force", `--cache=${root}`, ...flags], env: {}, timeoutMs: minutes(5) },
        gain: { kind: "exact", bytes: null }, measurePaths: [path], fingerprint: { version, cache: root, identity },
      },
    };
  }
  const version = await once(ctx, "pnpm", () => versionOf(ctx, "pnpm", ["--version"], /^(\d+\.\d+\.\d+)/m, pnpmQuietEnv));
  const current = basename(absolute(lastLine(await once(ctx, "pnpm-store", () => query(ctx, "pnpm", ["store", "path"], pnpmQuietEnv))), "pnpm store path"));
  const storeDir = dirname(path);
  return {
    ...base, label: `Separate pnpm store (${basename(path)})`, notes: ["Projects installed with another pnpm version or store setting may link to it."], gain: sized("upTo"),
    action: { id: "prune", label: "Prune with pnpm store prune" }, warning: "Projects on another disk or machine that use this store download packages again.",
    blocked: own ?? (basename(path) === current ? null : `Store format ${basename(path)}: the installed pnpm ${version} only prunes ${current}. Prune it with the pnpm version that made it.`),
    busy: processes => busyReason("pnpm", naming(invocations(processes, ["pnpm", "pn"]), pnpmWrites)),
    operation: {
      title: "Prune a separate pnpm store",
      effects: `Runs pnpm store prune on ${path} (--store-dir ${storeDir}; pnpm adds ${current}): removes packages no project links to any more. pnpm decides the exact set.`,
      step: { type: "command", args: ["store", "prune", `--store-dir=${storeDir}`], env: pnpmQuietEnv, timeoutMs: minutes(10) },
      gain: { kind: "upTo", bytes: null }, measurePaths: [path], fingerprint: { version, store: path, identity },
    },
  };
}
