/**
 * Developer artifacts and app caches (lead), report only: known folders from ./catalog.ts and
 * generated folders found by ./walk.ts in the home, bb and temporary folders. No row offers an
 * action, and each says why. Tool caches a tool can clean itself are rows of the caches source.
 * Paths another source lists are left out, and folders inside a bb worktree or thread
 * storage get their own group, because those bytes are already counted there.
 */
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { itemId, type Item } from "../../shared/model.ts";
import { within } from "../../shared/overlap.ts";
import type { HostContext, HostSource } from "../../shared/source.ts";
import { catalog } from "./catalog.ts";
import { cacheToolMessage } from "../caches/index.ts";
import type { CacheTool } from "../caches/tools.ts";
import { searchFolders } from "./search.ts";
import type { ArtifactKind } from "./walk.ts";

/** Time for measuring; folders left over are named as unmeasured instead of losing the scan. */
const sizingMs = 4 * 60_000;
const sizingBatch = 16;

const kinds: Record<ArtifactKind, { label: string; purpose: string }> = {
  venv: { label: "Python virtual environments", purpose: "Installed packages for one project each. Recreate them from the project's dependency files; packages installed by hand are lost." },
  "node-modules": { label: "node_modules", purpose: "Installed JavaScript packages. The project's package manager installs them again." },
  "rust-target": { label: "Rust build output (target)", purpose: "Compiled Rust code. The next build recreates it, which can take long." },
  mypy: { label: "mypy caches", purpose: "Type-check results. The next mypy run recreates them." },
  "python-cache": { label: "pytest and Ruff caches", purpose: "Test and lint results, recreated on the next run." },
  tox: { label: "tox and nox environments", purpose: "Test environments, recreated on the next run." },
  "web-build": { label: "Web build caches", purpose: "Output of Next.js, Nuxt, SvelteKit, Angular, Turborepo and Parcel, recreated by the next build." },
  "uv-cache": { label: "Separate uv caches", purpose: "uv caches outside the shared one, often left by an isolated agent or test run." },
  "go-build": { label: "Separate Go build caches", purpose: "Go build caches outside the shared one, often left by an isolated agent or test run." },
  "go-mod": { label: "Separate Go module caches", purpose: "Go modules downloaded outside the shared cache, often by an isolated agent or test run." },
  "npm-cache": { label: "Separate npm caches", purpose: "npm downloads outside the shared cache." },
  "pnpm-store": { label: "Separate pnpm stores", purpose: "pnpm packages outside the shared store." },
  tagged: { label: "Other tagged caches", purpose: "Folders whose own CACHEDIR.TAG file marks them as a cache." },
};

/** The tool whose own command clears a kind of cache. These rows are left only when that tool cannot be used. */
const cleanedBy: Partial<Record<string, CacheTool>> = {
  "uv-cache": "uv", uv: "uv", "go-build": "go", "go-modules": "go", "go-mod": "go", "npm-cache": "npm", npm: "npm", "pnpm-store": "pnpm", pip: "pip", homebrew: "brew",
};

/** Why no action is offered. Kept short: it is always in view. */
async function reasonFor(ctx: HostContext, key: string, own?: string): Promise<string | null> {
  const tool = cleanedBy[key];
  if (!tool) return own ? `No action: ${own}` : null;
  if (ctx.isDisabled(tool)) return `No action: ${tool} is turned off in this machine's settings.`;
  if ((await ctx.tools.resolve(tool).catch(() => null))?.state !== "found") return `No action: ${tool} was not found on this machine.`;
  const message = cacheToolMessage(ctx, tool);
  return `No action: ${message ?? own ?? `${tool} does not use this folder`}.`.replace(/\.\.$/, ".");
}

type Entry = { key: string; group: string; label: string; purpose: string; provenance: string; paths: string[]; notes: string[] };

async function entries(ctx: HostContext): Promise<{ list: Entry[]; complete: boolean }> {
  const { host, bb } = ctx.inventoried;
  const listed = (path: string) => host.some(other => within(path, other));
  const claimed: string[] = [];
  const list: Entry[] = [];
  for (const { key, group, label, purpose, paths, why } of catalog) {
    const full = paths.map(path => join(ctx.home, path));
    claimed.push(...full);
    const own = full.filter(path => !listed(path));
    const shared = host.some(other => own.some(path => within(other, path)));
    if (shared && key === "pnpm-store") {
      // Stores that pnpm can read have their own rows. Any other one next to them stays listed here.
      const stores = await Promise.all(own.map(async folder => (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).map(entry => join(folder, entry.name))));
      const rest = stores.flat().filter(path => !listed(path));
      const reason = await reasonFor(ctx, key, "pnpm prunes only the store format it uses now");
      if (rest.length) list.push({ key, group, label: "Other pnpm stores", purpose, provenance: "Known folder in your home folder", paths: rest, notes: reason ? [reason] : [] });
      continue;
    }
    const reason = await reasonFor(ctx, key, why);
    list.push({ key, group, label, purpose, provenance: "Known folder in your home folder", paths: own, notes: [...reason ? [reason] : [], ...shared ? ["Another section also lists part of this folder."] : []] });
  }
  const { found, complete } = await searchFolders(ctx);
  const groups = new Map<string, Entry>();
  for (const { kind, path } of found) {
    if (listed(path) || claimed.some(other => within(path, other))) continue;
    const inBb = bb.some(other => within(path, other));
    const key = inBb ? `${kind}-bb` : kind;
    const reason = groups.has(key) ? null : await reasonFor(ctx, kind);
    const entry = groups.get(key) ?? {
      key, group: inBb ? "bb-artifact" : "artifact", label: kinds[kind].label, purpose: kinds[kind].purpose, paths: [],
      provenance: "Folder names and cache markers below your home, bb and temporary folders",
      notes: [...reason ? [reason] : [], ...inBb ? ["Already counted in Worktrees or Thread storage."] : []],
    };
    entry.paths.push(path);
    groups.set(key, entry);
  }
  return { list: [...list, ...groups.values()], complete };
}

/** Sizes in batches until the time is up. A path without a complete size maps to null. */
async function measure(ctx: HostContext, paths: readonly string[]) {
  const sizes = new Map<string, number | null>();
  const started = ctx.now();
  for (let at = 0; at < paths.length && ctx.now() - started < sizingMs; at += sizingBatch) {
    ctx.signal.throwIfAborted();
    ctx.progress(`Developer artifacts: ${at} of ${paths.length} folders measured`);
    for (const [path, size] of await ctx.size(paths.slice(at, at + sizingBatch))) sizes.set(path, size.bytes);
  }
  return sizes;
}

export const artifactsSource: HostSource = {
  id: "artifacts",
  async inventory(ctx, scope) {
    const started = ctx.now();
    const status = (state: "ok" | "partial", message: string | null) => ({ source: "artifacts" as const, state, message, durationMs: Math.max(0, ctx.now() - started) });
    // A scope means a dry run or apply, and nothing here can be planned.
    if (scope) return { items: [], tools: [], status: status("ok", null) };
    ctx.progress("Looking for developer artifacts");
    const { list, complete } = await entries(ctx);
    const sizes = await measure(ctx, list.flatMap(entry => entry.paths));
    const items = list.flatMap((entry): Item[] => {
      const parts = entry.paths.flatMap(path => { const bytes = sizes.get(path); return bytes ? [{ path, bytes }] : []; }).sort((left, right) => right.bytes - left.bytes);
      const missed = entry.paths.filter(path => (sizes.get(path) ?? null) === null).length;
      if (parts.length === 0 && missed === 0) return [];
      return [{
        id: itemId("artifacts", entry.key), source: "artifacts", key: entry.key, group: entry.group, label: entry.label, detail: entry.purpose,
        paths: parts.map(part => part.path), parts, allocatedBytes: parts.length ? parts.reduce((sum, part) => sum + part.bytes, 0) : null,
        gain: { kind: "unknown", bytes: null }, provenance: [entry.provenance], actions: [], disabledReason: null, threads: [],
        notes: [...entry.notes, ...missed ? [`${missed} more folder${missed === 1 ? "" : "s"} could not be measured and ${missed === 1 ? "is" : "are"} not included.`] : []],
      }];
    }).sort((left, right) => (right.allocatedBytes ?? -1) - (left.allocatedBytes ?? -1));
    return { items, tools: [], status: complete ? status("ok", null) : status("partial", "The search stopped at its time or folder limit, so some project folders are not listed.") };
  },
  async plan(_ctx, { item, actionId }) {
    return { ok: false, refusal: { itemId: item.id, actionId, status: "unsupported", reason: "Report only. Disk Sweep does not delete these folders." } };
  },
};
