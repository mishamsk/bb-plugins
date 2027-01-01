/**
 * The only deletion code in the plugin. Removes exact paths strictly inside a root, without
 * following symlinks or crossing into another filesystem. A symlink is removed as a link.
 */
import { createHash } from "node:crypto";
import { chmod, lstat, readdir, realpath, rm, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && rel !== "..";
};
export const within = (root: string, path: string) => path === root || inside(root, path);

/** True when `path` holds a different filesystem anywhere below it. */
async function crossesDevice(path: string, device: number): Promise<boolean> {
  const pending = [path];
  while (pending.length > 0) {
    const current = pending.pop()!;
    let names: string[];
    try { names = await readdir(current); } catch { continue; }
    for (const name of names) {
      const child = join(current, name);
      let info;
      try { info = await lstat(child); } catch { continue; }
      if (info.isDirectory()) {
        if (info.dev !== device) return true;
        pending.push(child);
      }
    }
  }
  return false;
}

/** Folders at or below `path` their owner cannot change, parents first. Lists only; links are not followed. */
export async function lockedFolders(path: string): Promise<{ path: string; mode: number }[]> {
  const locked: { path: string; mode: number }[] = [];
  const pending = [path];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const info = await lstat(current).catch(() => null);
    if (!info?.isDirectory()) continue;
    if ((info.mode & 0o700) !== 0o700) locked.push({ path: current, mode: info.mode & 0o777 });
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) if (entry.isDirectory()) pending.push(join(current, entry.name));
  }
  return locked;
}

// Go refreshes mtime on use. Also catch a replacement with a backdated mtime.
function entryIdentity(info: import("node:fs").Stats) {
  return [info.dev, info.ino, info.birthtimeMs, info.ctimeMs, info.mtimeMs].join(":");
}

export async function snapshotEntries(paths: readonly string[]) {
  const identities = [];
  for (const path of paths) {
    const info = await lstat(path).catch(() => null);
    identities.push(info && (info.isFile() || info.isDirectory()) ? entryIdentity(info) : null);
  }
  return identities;
}

/**
 * Identity of a folder with everything below it, so a write at any depth changes it. Links are not
 * followed. Null when a part could not be read, which never authorizes removal.
 */
export async function treeIdentity(path: string): Promise<string | null> {
  const hash = createHash("sha256");
  const add = async (entry: string) => {
    const info = await lstat(entry);
    hash.update(JSON.stringify([relative(path, entry), entryIdentity(info), info.size]));
    return info.isDirectory();
  };
  try {
    if (!await add(path)) return null;
    const pending = [path];
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (const name of (await readdir(current)).sort()) if (await add(join(current, name))) pending.push(join(current, name));
    }
  } catch { return null; }
  return `tree:${hash.digest("hex")}`;
}

export type RemoveResult = { path: string; status: "removed" | "changed" | "missing" | "refused" | "failed"; reason: string | null };

export async function removeInside(root: string, paths: readonly string[], identities?: readonly (string | null)[], unlock = false): Promise<RemoveResult[]> {
  const refuseAll = (reason: string) => paths.map((path): RemoveResult => ({ path, status: "refused", reason }));
  if (!isAbsolute(root) || resolve(root) !== root || root === sep) return refuseAll("The root is not a normalized absolute folder");
  let realRoot: string, rootDevice: number;
  try {
    realRoot = await realpath(root);
    const info = await lstat(realRoot);
    if (!info.isDirectory()) return refuseAll("The root is not a folder");
    rootDevice = info.dev;
  } catch { return refuseAll("The root does not exist"); }
  const results: RemoveResult[] = [];
  for (const [index, path] of paths.entries()) {
    if (!isAbsolute(path) || resolve(path) !== path || !inside(root, path)) { results.push({ path, status: "refused", reason: "Not strictly inside the root" }); continue; }
    let target: string;
    try { target = join(await realpath(dirname(path)), basename(path)); } catch { results.push({ path, status: "missing", reason: null }); continue; }
    // A symlinked folder on the way must not lead outside the root.
    if (!inside(realRoot, target)) { results.push({ path, status: "refused", reason: "Resolves outside the root" }); continue; }
    try {
      const info = await lstat(target);
      if (info.dev !== rootDevice) { results.push({ path, status: "refused", reason: "On another filesystem" }); continue; }
      if (identities && (target !== path || info.isSymbolicLink()
        || identities[index] !== (identities[index]?.startsWith("tree:") ? await treeIdentity(target) : entryIdentity(info)))) {
        results.push({ path, status: "changed", reason: "Replaced or used since review" });
        continue;
      }
      if (info.isDirectory()) {
        if (await crossesDevice(target, rootDevice)) { results.push({ path, status: "refused", reason: "Contains another mounted filesystem" }); continue; }
        if (unlock) for (const folder of await lockedFolders(target)) await chmod(folder.path, folder.mode | 0o700);
        await rm(target, { recursive: true, force: false });
      } else {
        await unlink(target);
      }
      results.push({ path, status: "removed", reason: null });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      results.push(code === "ENOENT" ? { path, status: "missing", reason: null } : { path, status: "failed", reason: code ?? String(error) });
    }
  }
  return results;
}
