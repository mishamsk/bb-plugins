import type { ExperimentalLiveFileTarget, useSdk } from "@get-bb/plugin-sdk/app";
import { compareNames, isFilePath } from "./paths";

type Sdk = ReturnType<typeof useSdk>;
export const workspace = "Workspace";
const storage = "Thread storage · outside workspace";
// The most that one bb listing returns, and the most folders it can skip.
const maxEntries = 10_000;
const maxExclusions = 100;

/** A project's checkout on a machine, and how bb's project calls address it. */
export interface ProjectCheckout {
  hostId: string;
  path: string;
  route: { projectId: string; environmentId: string } | { projectId: string; hostId: string };
}
/** A file in a project checkout. Its path is relative to the checkout. */
export type CheckoutFileTarget = { kind: "checkout"; checkout: ProjectCheckout; path: string };
export type BrowserTarget = ExperimentalLiveFileTarget | CheckoutFileTarget;
// What the roots come from: a thread's folders, or one project checkout.
export type Source = { threadId: string; environmentId: string } | { checkout: ProjectCheckout };

// The workspace, as bb lists it under Git's ignore rules.
function listWorkspace(sdk: Sdk, source: Source, options: Omit<Parameters<Sdk["environments"]["paths"]>[0], "environmentId">) {
  if ("threadId" in source) return sdk.environments.paths({ ...options, environmentId: source.environmentId });
  const { route } = source.checkout;
  return "environmentId" in route
    ? sdk.environments.paths({ ...options, folders: "main", environmentId: route.environmentId })
    : sdk.projects.paths({ ...options, folders: "main", ...route });
}

// Whether a folder is in a Git repository.
async function findGit(sdk: Sdk, source: Source, signal: AbortSignal): Promise<(folder: string) => boolean> {
  const owner = "threadId" in source ? source : source.checkout.route;
  if ("environmentId" in owner) {
    const { repos } = await sdk.environments.experimental_repos({ environmentId: owner.environmentId, signal });
    return folder => repos.some(({ path, rootPath }) => path === folder || hostFolder(rootPath)?.relative(folder) !== undefined);
  }
  if ("threadId" in source) return () => false;
  // bb names repositories only for an environment. Look for .git in the
  // checkout and the folders above it. Asking bb for branches would fetch them.
  const { hostId, path } = source.checkout;
  const folder = hostFolder(path);
  if (!folder) return () => false;
  const paths = path.split(/[\\/]/).map((_, level) => folder.absolute("../".repeat(level) + ".git"));
  const { existence } = await sdk.hosts.pathsExist({ hostId, paths });
  return () => Object.values(existence).some(Boolean);
}

// Keep absolute paths exclusively in host targets and listing requests.
function hostFolder(folder: string) {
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
    absolute: (path: string) => path ? base + (windows ? path.replaceAll("/", "\\") : path) : prefix,
    relative: (path: string) => {
      if (path === prefix) return "";
      if (!path.startsWith(base)) return;
      return windows ? path.slice(base.length).replaceAll("\\", "/") : path.slice(base.length);
    },
  };
}

type HostFolder = NonNullable<ReturnType<typeof hostFolder>>;
type Extras = Map<string, HostFolder>;

// Duplicate names get a parent hint, then a number if even that collides with
// another folder.
function extraFolders(folders: Set<string>, known?: Extras) {
  const extras: Extras = new Map(known);
  const used = new Set([workspace, storage, ...Array.from(extras.values(), extra => extra.label)]);
  const duplicates = new Set<string>();
  const names = new Set(used);
  const added = [];
  for (const folder of [...folders].sort()) {
    if (extras.has(folder)) continue;
    const extra = hostFolder(folder);
    if (!extra) continue;
    if (names.has(extra.label)) duplicates.add(extra.label);
    names.add(extra.label);
    extras.set(folder, extra);
    added.push(extra);
  }
  for (const extra of added) {
    const name = duplicates.has(extra.label) || /^[a-z]:$/i.test(extra.label)
      ? extra.label + " ‹ " + extra.parent : extra.label;
    extra.label = name;
    for (let i = 2; used.has(extra.label); i++) extra.label = name + " (" + i + ")";
    used.add(extra.label);
  }
  return extras;
}

export interface Root extends HostFolder {
  id: string;
  hostId: string;
  target: (path: string) => BrowserTarget;
  // What bb lists under Git's ignore rules. Null outside Git.
  git: { listed: ReadonlySet<string>; complete: boolean } | null;
}

export interface Overview {
  roots: Root[];
  extras: Extras;
  hostId?: string;
  completeExtras: boolean;
  checkedAt: number;
  errors: string[];
}

function makeRoot(folder: HostFolder, hostId: string, git: Root["git"] = null,
  target: Root["target"] = path => ({ kind: "host", hostId, path: folder.absolute(path) })): Root {
  return { ...folder, id: JSON.stringify([hostId, folder.absolute("")]), hostId, git, target };
}

export function sameTarget(a: BrowserTarget, b: BrowserTarget) {
  if (a.path !== b.path) return false;
  switch (a.kind) {
    case "workspace": return b.kind === a.kind && a.environmentId === b.environmentId && a.experimental_ref === b.experimental_ref;
    case "thread-storage": return b.kind === a.kind && a.threadId === b.threadId;
    case "host": return b.kind === a.kind && a.hostId === b.hostId;
    case "checkout": return b.kind === a.kind && a.checkout.hostId === b.checkout.hostId && a.checkout.path === b.checkout.path;
  }
}

export function displayPath(roots: Root[], target: BrowserTarget) {
  for (const root of roots) {
    const path = target.kind === "host" ? root.relative(target.path) : target.path;
    if (path && sameTarget(root.target(path), target)) return root.label + "/" + path;
  }
}

// Query the effective extra folders, including project folders and environment
// overrides. A basename match alone never authorizes reuse of a host path.
export async function isCurrentExtraFile(sdk: Sdk, environmentId: string,
  target: Extract<ExperimentalLiveFileTarget, { kind: "host" }>, signal?: AbortSignal) {
  const { id, hostId } = await sdk.environments.get({ environmentId, signal });
  if (id !== environmentId || hostId !== target.hostId || signal?.aborted) return false;
  const separator = target.path.startsWith("/") ? "/" : "\\";
  const name = target.path.slice(target.path.lastIndexOf(separator) + 1);
  // bb's search leaves out ignored files. They still belong to a folder that
  // bb lists without the search.
  for (const query of [name, undefined]) {
    const { paths } = await sdk.environments.paths({
      environmentId, folders: "extra", includeFiles: true, includeDirectories: !query, query, limit: maxEntries, signal,
    });
    if (signal?.aborted) return false;
    const folders = new Set(paths.flatMap(row => row.folderPath ?? []));
    for (const folder of folders) if (isFilePath(hostFolder(folder)?.relative(target.path) ?? "")) return true;
  }
  return false;
}

// Find the roots and what Git ignores in them. Folder contents load later.
export async function loadOverview(sdk: Sdk, source: Source, signal: AbortSignal): Promise<Overview> {
  const thread = "threadId" in source ? source : undefined;
  const checkedAt = Date.now();
  const errors: string[] = [];
  async function attempt<T>(request: Promise<T>, error: string) {
    try {
      return await request;
    } catch {
      errors.push(error);
    }
  }
  // Separate requests keep a large workspace from using up the extra folders' limit.
  const list = (folders: "main" | "extra") => listWorkspace(sdk, source, {
    folders, includeFiles: true, includeDirectories: true, limit: maxEntries, signal,
  });
  const [environment, inGit, main, extra, location] = await Promise.all([
    thread && attempt(sdk.environments.get({ environmentId: thread.environmentId, signal }), "Could not load workspace files."),
    attempt(findGit(sdk, source, signal), "Could not check which folders use Git."),
    attempt(list("main"), "Could not check which workspace files Git ignores."),
    thread && attempt(list("extra"), "Could not load additional folders."),
    thread && attempt(sdk.threads.storageLocation({ threadId: thread.threadId, signal }), "Could not load thread storage."),
  ]);

  const listed = new Map<string | null, Set<string>>();
  for (const [listing, isMain] of [[main, true], [extra, false]] as const) {
    for (const { path, folderPath } of listing?.paths ?? []) {
      if ((folderPath === null) !== isMain) continue;
      const paths = listed.get(folderPath);
      if (paths) paths.add(path);
      else listed.set(folderPath, new Set([path]));
    }
  }
  // Without an answer about Git, check entries as if the folder used it.
  const gitFor = (folder: string, key: string | null, complete: boolean) =>
    !inGit || inGit(folder) ? { listed: listed.get(key) ?? new Set<string>(), complete } : null;

  const roots: Root[] = [];
  const extras = extraFolders(new Set([...listed.keys()].filter(key => key !== null)));
  const place = "checkout" in source ? source.checkout : environment?.id === source.environmentId ? environment : undefined;
  const hostId = place?.hostId;
  if (place && hostId) {
    const folder = place.path && hostFolder(place.path);
    if (!place.path || !folder) errors.push("Could not load workspace files.");
    else roots.push(makeRoot({ ...folder, label: workspace }, hostId,
      gitFor(place.path, null, !!main && !main.truncated), path => "checkout" in source
        ? { kind: "checkout", checkout: source.checkout, path }
        : { kind: "workspace", environmentId: source.environmentId, path }));
  }
  const stored = location && hostFolder(location.storageRootPath);
  if (thread && stored) roots.push(makeRoot({ ...stored, label: storage }, location.hostId, null,
    path => ({ kind: "thread-storage", threadId: thread.threadId, path })));
  if (hostId) for (const [folder, item] of extras) {
    roots.push(makeRoot(item, hostId, gitFor(folder, folder, !!extra && !extra.truncated)));
  }
  return { roots, extras, hostId, completeExtras: !thread || !!hostId && !!extra && !extra.truncated, checkedAt, errors };
}

export interface Folder {
  entries: { name: string; directory: boolean }[];
  // Set when bb could not list every direct child.
  limit?: string;
}

// bb only lists recursively and stops at its limit, so skip the largest child
// folders and list again until every direct child has appeared.
export async function listFolder(sdk: Sdk, root: Root, path: string, signal: AbortSignal): Promise<Folder> {
  const found = new Map<string, boolean>();
  const skipped = new Set<string>();
  const location = { hostId: root.hostId, path: root.absolute(path), signal };
  let limit: string | undefined;
  let failed = false;
  for (;;) {
    let result;
    try {
      result = await sdk.files.listPaths({
        ...location, includeFiles: true, includeDirectories: true, includeHidden: true,
        excludeNames: [...skipped], limit: maxEntries,
      });
      signal.throwIfAborted();
    } catch {
      signal.throwIfAborted();
      // One unreadable folder at any depth fails the whole listing. bb's folder
      // picker lists a single level, but without dot entries and node_modules.
      // Skip the folders it finds and list again for the rest.
      if (failed) {
        limit = "a folder that bb could not read";
        break;
      }
      failed = true;
      for (const { name, kind } of (await sdk.hosts.directory(location)).entries) {
        found.set(name, kind === "directory");
        if (kind === "directory" && skipped.size < maxExclusions) skipped.add(name);
      }
      continue;
    }
    const { paths, truncated } = result;
    const sizes = new Map<string, number>();
    for (const row of paths) {
      const name = row.path.split("/", 1)[0];
      sizes.set(name, (sizes.get(name) ?? 0) + 1);
      if (name === row.path) found.set(name, row.kind === "directory");
    }
    if (!truncated) break;
    // Skip the folder bb was in when it stopped, and the one that took the
    // most of the limit. Both are already found.
    const folders = [...sizes.keys()].filter(name => found.get(name) && !skipped.has(name));
    const current = paths.at(-1)?.path.split("/", 1)[0];
    const largest = folders.reduce<string | undefined>((a, b) => a && sizes.get(a)! >= sizes.get(b)! ? a : b, undefined);
    const next = new Set(folders.filter(name => name === current || name === largest));
    if (!next.size) limit = `bb's ${maxEntries.toLocaleString("en")}-entry limit`;
    else if (skipped.size >= maxExclusions) limit = `bb's limit of ${maxExclusions} skipped folders`;
    if (limit) break;
    for (const name of next) if (skipped.size < maxExclusions) skipped.add(name);
  }
  const entries = Array.from(found, ([name, directory]) => ({ name, directory }));
  const compare = compareNames(found.keys());
  entries.sort((a, b) => Number(b.directory) - Number(a.directory) || compare(a.name, b.name));
  return { entries, limit };
}

export async function searchFiles(sdk: Sdk, source: Source, overview: Overview,
  { query, showIgnored, showDots }: { query: string; showIgnored: boolean; showDots: boolean }, signal: AbortSignal) {
  // Every endpoint searches beyond its own first 10,000 results.
  const options = { query, includeFiles: true, includeDirectories: false, limit: maxEntries, signal };
  const targets = new Map<string, BrowserTarget>();
  const errors: string[] = [];
  const { hostId } = overview;
  let { roots } = overview;
  let truncated = false;
  let dots = 0;
  function add(root: Root | undefined, path: string) {
    if (!root || !isFilePath(path)) return;
    if (!showDots && /(?:^|\/)\./.test(path)) dots++;
    else targets.set(root.label + "/" + path, root.target(path));
  }

  async function searchRoot(root: Root) {
    const list = (path: string, excludeNames: string[]) => sdk.files.listPaths({
      ...options, hostId: root.hostId, path: root.absolute(path), includeHidden: true, excludeNames,
    });
    let result;
    try {
      result = await list("", []);
    } catch {
      signal.throwIfAborted();
      // One unreadable folder fails the whole search. Find the top-level
      // folders that fail and search again without them.
      const { entries } = await listFolder(sdk, root, "", signal);
      const names = entries.filter(entry => entry.directory).slice(0, maxExclusions).map(entry => entry.name);
      const checks = await Promise.allSettled(names.map(async name => list(name, [])));
      const unreadable = names.filter((_, i) => checks[i].status === "rejected");
      result = await list("", unreadable);
      // An exclusion applies to the name at any depth.
      if (unreadable.length) errors.push(`Some folders in ${root.label} could not be read. Nothing named ${unreadable.join(" or ")} was searched.`);
    }
    truncated ||= result.truncated;
    for (const { path } of result.paths) add(root, path);
  }
  async function searchWorkspace() {
    const result = await listWorkspace(sdk, source, options);
    truncated ||= result.truncated;
    // Keep earlier root names even when only one of two namesakes matches.
    const extras = extraFolders(new Set(result.paths.flatMap(row => row.folderPath ?? [])), overview.extras);
    const byFolder = new Map<string | null, Root | undefined>([[null, roots.find(root => root.label === workspace)]]);
    for (const [folder, item] of extras) {
      let root = roots.find(root => root.label === item.label);
      if (!root && hostId) roots = [...roots, root = makeRoot(item, hostId)];
      byFolder.set(folder, root);
    }
    for (const { path, folderPath } of result.paths) add(byFolder.get(folderPath), path);
  }
  async function searchStorage(threadId: string) {
    const result = await sdk.threads.storagePaths({ ...options, threadId });
    truncated ||= result.truncated;
    const root = roots.find(root => root.label === storage);
    for (const { path } of result.paths) add(root, path);
  }

  async function attempt(request: Promise<void>, error: string) {
    try {
      await request;
    } catch {
      errors.push(error);
    }
  }
  await Promise.all(showIgnored
    ? roots.map(root => attempt(searchRoot(root), `Could not search ${root.label}.`))
    : [attempt(searchWorkspace(), "Could not search the workspace."),
      ..."threadId" in source ? [attempt(searchStorage(source.threadId), "Could not search thread storage.")] : []]);
  return { query, paths: [...targets.keys()], targets, roots: roots.map(root => root.label), truncated, dots, errors };
}
