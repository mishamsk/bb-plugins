/** Read-only checks of one leftover folder before it may be removed. */
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { FolderCheck } from "../shared/contract.ts";
import type { ProcessInfo } from "../shared/source.ts";
import { usingPaths } from "../sources/caches/procs.ts";
import { snapshotEntries, within } from "./remove.ts";

export async function inspectFolder(path: string, open: readonly { pid: number; path: string }[] | null, processes: readonly ProcessInfo[] | null): Promise<FolderCheck> {
  const stop = (problem: string): FolderCheck => ({ path, identity: null, changedAt: null, problem });
  if (!isAbsolute(path) || resolve(path) !== path || path === "/") return stop("Not a normalized absolute path");
  const info = await lstat(path).catch(() => null);
  if (!info) return stop("It is no longer there");
  if (!info.isDirectory()) return stop("Not a folder");
  if (await realpath(path).catch(() => null) !== path) return stop("It is reached through a symbolic link");
  if (info.uid !== process.getuid?.()) return stop("It belongs to another user");
  if (!open || !processes) return stop("Disk Sweep could not check whether a program uses it");
  const holder = open.find(entry => within(path, entry.path))?.pid ?? usingPaths(processes, [{ path, label: "" }])[0]?.pid;
  if (holder !== undefined) return stop(`Process ${holder} uses it`);
  const [identity = null] = await snapshotEntries([path]);
  return { path, identity, changedAt: Math.round(info.ctimeMs), problem: null };
}
