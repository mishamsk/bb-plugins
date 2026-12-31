/**
 * One bounded folder search per scan, shared by the caches source (caches a tool can clean itself)
 * and the artifacts source (everything else).
 */
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { outermost } from "../../shared/overlap.ts";
import type { HostContext } from "../../shared/source.ts";
import { catalog } from "./catalog.ts";
import { findArtifacts, type Root } from "./walk.ts";

const searches = new WeakMap<HostContext, ReturnType<typeof findArtifacts>>();

export function searchFolders(ctx: HostContext): ReturnType<typeof findArtifacts> {
  let search = searches.get(ctx);
  if (!search) { search = run(ctx); searches.set(ctx, search); }
  return search;
}

async function run(ctx: HostContext) {
  const temporary = await Promise.all(ctx.tempRoots.map(path => realpath(path).catch(() => path)));
  // Home last: it is the largest, so a limit never hides leftovers in the smaller folders.
  const roots: Root[] = [
    // Shallow: tools keep extra caches right next to the shared ones.
    ...["Library/Caches", ".cache"].map(path => ({ path: join(ctx.home, path), depth: 2 })),
    ...outermost(temporary).map(path => ({ path })),
    ...outermost(ctx.inventoried.bb).map(path => ({ path })),
    { path: ctx.home, home: true },
  ];
  const known = catalog.flatMap(entry => entry.paths.map(path => join(ctx.home, path)));
  return findArtifacts(roots, { skip: new Set([...ctx.inventoried.host, ...known]), signal: ctx.signal, now: () => ctx.now() });
}
