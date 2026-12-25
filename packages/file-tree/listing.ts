import type { ExperimentalLiveFileTarget, useSdk } from "@get-bb/plugin-sdk/app";
import { isFilePath } from "./paths";

type Sdk = ReturnType<typeof useSdk>;
const workspace = "Workspace";
const storage = "Thread storage · outside workspace";

// Keep absolute paths exclusively in host targets. Duplicate names get a
// parent hint, then a number if even that collides with another folder.
function extraRoot(folder: string) {
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(folder);
  if (!windows && !folder.startsWith("/")) return;
  const parts = folder.split(windows ? /[\\/]/ : "/").filter(Boolean);
  if (/[\0\p{Surrogate}]/u.test(folder) || parts.some(p => p === "." || p === "..")) return;
  const separator = windows ? "\\" : "/";
  const prefix = windows ? folder.replaceAll("/", "\\") : folder;
  const base = prefix.endsWith(separator) ? prefix : prefix + separator;
  return {
    label: parts.at(-1) || "Root",
    parent: parts.at(-2) || "Root",
    absolute: (path: string) => base + (windows ? path.replaceAll("/", "\\") : path),
  };
}

type Roots = Map<string, NonNullable<ReturnType<typeof extraRoot>>>;

function extraRoots(folders: Set<string>, known?: Roots) {
  const roots: Roots = new Map(known);
  const used = new Set([workspace, storage, ...Array.from(roots.values(), root => root.label)]);
  const duplicates = new Set<string>();
  const names = new Set(used);
  const added = [];
  for (const folder of [...folders].sort()) {
    if (roots.has(folder)) continue;
    const root = extraRoot(folder);
    if (!root) continue;
    if (names.has(root.label)) duplicates.add(root.label);
    names.add(root.label);
    roots.set(folder, root);
    added.push(root);
  }
  for (const root of added) {
    const name = duplicates.has(root.label) || /^[a-z]:$/i.test(root.label)
      ? root.label + " ‹ " + root.parent : root.label;
    root.label = name;
    for (let i = 2; used.has(root.label); i++) root.label = name + " (" + i + ")";
    used.add(root.label);
  }
  return roots;
}

export function sameTarget(a: ExperimentalLiveFileTarget, b: ExperimentalLiveFileTarget) {
  if (a.path !== b.path) return false;
  switch (a.kind) {
    case "workspace": return b.kind === a.kind && a.environmentId === b.environmentId && a.experimental_ref === b.experimental_ref;
    case "thread-storage": return b.kind === a.kind && a.threadId === b.threadId;
    case "host": return b.kind === a.kind && a.hostId === b.hostId;
  }
}

// Query the effective extra folders, including project folders and environment
// overrides. A basename match alone never authorizes reuse of a host path.
export async function isCurrentExtraFile(sdk: Sdk, environmentId: string,
  target: Extract<ExperimentalLiveFileTarget, { kind: "host" }>, signal?: AbortSignal) {
  const { id, hostId } = await sdk.environments.get({ environmentId, signal });
  if (id !== environmentId || hostId !== target.hostId || signal?.aborted) return false;
  const separator = target.path.startsWith("/") ? "/" : "\\";
  const query = target.path.slice(target.path.lastIndexOf(separator) + 1);
  const { paths } = await sdk.environments.paths({
    environmentId, folders: "extra", includeFiles: true, includeDirectories: false, query, limit: 10_000, signal,
  });
  return paths.some(row => row.kind === "file" && row.folderPath && isFilePath(row.path)
    && extraRoot(row.folderPath)?.absolute(row.path) === target.path);
}

export async function listFiles(sdk: Sdk, threadId: string, environmentId: string,
  query: string, signal: AbortSignal, known?: Roots) {
  // Both endpoints search beyond their own first 10,000 results.
  const options = { includeFiles: true, includeDirectories: false, limit: 10_000, query: query || undefined, signal };
  const targets = new Map<string, ExperimentalLiveFileTarget>();
  const errors: string[] = [];
  let extras: Roots = new Map();
  let completeEnvironment = false;
  let truncated = false;

  async function loadEnvironment() {
    const result = await sdk.environments.paths({ ...options, environmentId });
    truncated ||= result.truncated;
    const folders = new Set<string>();
    const files = result.paths.filter(row => row.kind === "file" && isFilePath(row.path));
    for (const { path, folderPath } of files) {
      if (folderPath === null) targets.set(workspace + "/" + path, { kind: "workspace", environmentId, path });
      else folders.add(folderPath);
    }
    // Keep earlier root names even when only one of two namesakes matches.
    extras = extraRoots(folders, known);
    completeEnvironment = !query && !result.truncated;
    if (!folders.size || signal.aborted) return;
    try {
      const environment = await sdk.environments.get({ environmentId, signal });
      if (environment.id !== environmentId || !environment.hostId) throw new Error();
      for (const { path, folderPath } of files) {
        const root = folderPath && extras.get(folderPath);
        if (root) targets.set(root.label + "/" + path, {
          kind: "host", hostId: environment.hostId, path: root.absolute(path),
        });
      }
    } catch {
      completeEnvironment = false;
      errors.push("Could not load additional folders.");
    }
  }

  async function loadStorage() {
    const result = await sdk.threads.storagePaths({ ...options, threadId });
    truncated ||= result.truncated;
    for (const { kind, path } of result.paths) {
      if (kind === "file" && isFilePath(path)) {
        targets.set(storage + "/" + path, { kind: "thread-storage", threadId, path });
      }
    }
  }

  const [environment, thread] = await Promise.allSettled([loadEnvironment(), loadStorage()]);
  const roots: string[] = [];
  if (environment.status === "rejected") errors.push("Could not load workspace files.");
  else roots.push(workspace);
  if (thread.status === "rejected") errors.push("Could not load thread storage.");
  else roots.push(storage);
  for (const root of extras.values()) roots.push(root.label);
  return { paths: [...targets.keys()], targets, roots, extras, completeEnvironment, truncated, errors, query };
}
