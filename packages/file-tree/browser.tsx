import { experimental_Icon as Icon, useSdk, type ExperimentalLiveFileTarget } from "@get-bb/plugin-sdk/app";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  displayPath, listFolder, loadOverview, searchFiles, workspace,
  type BrowserTarget, type CheckoutFileTarget, type Folder, type Overview, type ProjectCheckout, type Root, type Source,
} from "./listing";
import { label, parents } from "./paths";
import { buildRows, type LoadedFolder, type Row } from "./rows";
import { FileTree, LazyTree } from "./tree";

interface BrowserProps<Target> {
  selected?: Target | null;
  onSelect: (target: Target, label: string) => void;
  onSelectedPath?: (label: string | null) => void;
  onRefresh?: () => void;
}
export type ThreadBrowserProps = BrowserProps<ExperimentalLiveFileTarget> & {
  threadId: string; environmentId: string | null; checkout?: undefined;
};
export type CheckoutBrowserProps = BrowserProps<CheckoutFileTarget> & {
  checkout: ProjectCheckout; threadId?: undefined; environmentId?: undefined;
};
export type FileBrowserProps = ThreadBrowserProps | CheckoutBrowserProps;

/** Browses a thread's folders or, without a thread, one project checkout. */
export function FileBrowser(props: FileBrowserProps) {
  // Each source only returns its own kind of target.
  const browser = props as BrowserProps<BrowserTarget>;
  if (props.checkout) {
    const { hostId, path, route } = props.checkout;
    return <Browser key={JSON.stringify([hostId, path, route])} {...browser} source={{ checkout: props.checkout }} />;
  }
  const { threadId, environmentId } = props;
  if (!environmentId) return <p role="status" style={{ padding: 12 }}>
    Files and thread storage are unavailable because this thread has no environment.
  </p>;
  return <Browser key={JSON.stringify([threadId, environmentId])} {...browser} source={{ threadId, environmentId }} />;
}

interface Request { overview: Overview; query: string; showIgnored: boolean; showDots: boolean }
type Results = Awaited<ReturnType<typeof searchFiles>> & { request: Request };
// Check Git's ignore rules again when a folder has new entries after this long.
const recheckAfter = 5_000;

// An entry created after the last check is missing from it, like an ignored one.
// Names that an earlier check left out, such as dist, count as ignored, so each
// of them causes at most one more check.
function hasNewNames(overview: Overview, folders: ReadonlyMap<string, LoadedFolder>, root: Root, path: string, folder: Folder, startedAt: number) {
  const { git } = root;
  if (!git?.complete || startedAt - overview.checkedAt <= recheckAfter || path && !git.listed.has(path)) return false;
  const unlisted = (path: string, { entries }: Folder) =>
    entries.flatMap(({ name }) => git.listed.has(path ? path + "/" + name : name) ? [] : name);
  const ignored = new Set<string>();
  for (const other of folders.values()) {
    if (other.error || other.rootId !== root.id || other.startedAt - overview.checkedAt > recheckAfter) continue;
    for (const name of unlisted(other.path, other)) ignored.add(name);
  }
  return unlisted(path, folder).some(name => !ignored.has(name));
}

// bb's Tailwind pass only scans the consuming plugin, not linked packages.
const styles = `
  .bb-file-browser {
    display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0;
    background: var(--background); color: var(--foreground); font-size: 12px;
  }
  .bb-file-browser > header {
    display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 8px; border-bottom: 1px solid var(--border);
  }
  .bb-file-browser > header input[type="search"] {
    flex: 1; min-width: 0; height: 36px; border: 1px solid var(--border); border-radius: 6px;
    background: var(--background); padding: 0 8px; font-size: 14px;
  }
  .bb-file-browser > header button {
    display: grid; place-items: center; cursor: pointer; width: 36px; height: 36px; border-radius: 6px;
  }
  .bb-file-browser > header div { display: flex; flex-wrap: wrap; gap: 4px 16px; width: 100%; padding: 4px 2px 0 }
  .bb-file-browser > header label { display: flex; align-items: center; gap: 6px; cursor: pointer }
  .bb-file-browser > header button:hover { background: var(--state-hover) }
  .bb-file-browser > header button:disabled { opacity: .5; cursor: default }
  .bb-file-browser > header :focus-visible { outline: 2px solid var(--ring, Highlight) }
  .bb-file-browser > [role="alert"] { padding: 8px 12px; color: var(--destructive) }
  .bb-file-browser > [role="status"] {
    border-top: 1px solid var(--border); padding: 8px 12px; color: var(--muted-foreground);
  }
  @media (any-pointer: coarse) {
    .bb-file-browser > header input[type="search"] { height: 44px; font-size: 16px }
    .bb-file-browser > header label { min-height: 44px }
    .bb-file-browser > header button { height: 44px; width: 44px }
  }
`;

function Browser({ source: initialSource, selected, onSelect, onSelectedPath, onRefresh }: BrowserProps<BrowserTarget> & { source: Source }) {
  const sdk = useSdk();
  // The key changes with the source, so keep one object for the effects.
  const [source] = useState(initialSource);
  const [query, setQuery] = useState("");
  const [showIgnored, setShowIgnored] = useState(false);
  const [showDots, setShowDots] = useState(true);
  const [loading, setLoading] = useState(true);
  const [checks, setChecks] = useState(0);
  const [overview, setOverview] = useState<Overview>();
  const [results, setResults] = useState<Results>();
  // A refresh starts a new generation. Older folders stay visible until they reload.
  const [generation, setGeneration] = useState(0);
  // These keys are folder rows in the tree, such as "Workspace/docs/".
  const [folders, setFolders] = useState<ReadonlyMap<string, LoadedFolder>>(new Map());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() =>
    // A checkout is the only root, so open it.
    new Set("checkout" in source ? [workspace + "/"] : []));
  const [pages, setPages] = useState<ReadonlyMap<string, number>>(new Map());
  // The last file opened from a search, shown even beyond its folder's page.
  const [opened, setOpened] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void loadOverview(sdk, source, signal).then(next => {
      if (signal.aborted) return;
      setOverview(next);
      setLoading(false);
    });
    return () => controller.abort();
  }, [sdk, source, generation, checks]);

  const request = useMemo(() => query && overview ? { overview, query, showIgnored, showDots } : undefined,
    [overview, query, showIgnored, showDots]);
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      const next = await searchFiles(sdk, source, request.overview, request, signal);
      if (!signal.aborted) setResults({ ...next, request });
    }, 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [sdk, source, request]);

  const rows = useMemo(() => buildRows(overview?.roots ?? [], folders, pages, { showIgnored, showDots }, opened),
    [overview, folders, pages, showIgnored, showDots, opened]);
  const requests = useRef(new Map<string, AbortController>());
  useEffect(() => () => {
    for (const controller of requests.current.values()) controller.abort();
    requests.current.clear();
  }, [sdk, generation]);
  useEffect(() => {
    if (query || !overview) return;
    async function load(key: string, { root, path }: { root: Root; path: string }) {
      const controller = new AbortController();
      const { signal } = controller;
      requests.current.set(key, controller);
      const startedAt = Date.now();
      const folder = await listFolder(sdk, root, path, signal).catch(() => ({ error: true as const }));
      if (signal.aborted) return;
      requests.current.delete(key);
      setFolders(folders => new Map(folders).set(key, { ...folder, rootId: root.id, path, generation, startedAt }));
      if (!("error" in folder) && hasNewNames(overview!, folders, root, path, folder, startedAt)) setChecks(n => n + 1);
    }
    for (const key of expanded) {
      const row = rows.get(key);
      if (row?.kind !== "folder" || requests.current.has(key)) continue;
      const folder = folders.get(key);
      if (folder?.rootId === row.root.id && folder.generation === generation) continue;
      if (parents(key).every(parent => expanded.has(parent))) void load(key, row);
    }
  }, [sdk, query, overview, generation, rows, folders, expanded]);

  const selectedPath = useMemo(() => overview && selected ? displayPath(overview.roots, selected) : undefined, [overview, selected]);
  useLayoutEffect(() => {
    if (!overview || loading || selected?.kind !== "host") return;
    if (selectedPath) onSelectedPath?.(label(selectedPath));
    else if (overview.completeExtras) onSelectedPath?.(null);
  }, [overview, loading, selected, selectedPath, onSelectedPath]);

  function search(value: string) {
    setQuery(value);
    if (query && !value) {
      // The folders may have changed during the search.
      setLoading(true);
      setGeneration(n => n + 1);
    }
  }
  function activate(key: string, row: Row) {
    if (row.kind === "file" && !loading) onSelect(row.root.target(row.path), key);
    if (row.kind === "more") setPages(pages => new Map(pages).set(row.folder, (pages.get(row.folder) ?? 1) + 1));
    if (row.kind === "retry") setFolders(folders => {
      const next = new Map(folders);
      next.delete(row.folder);
      return next;
    });
  }

  const found = query && results?.query === query ? results : undefined;
  const searching = !!query && (!found || found.request !== request);
  const uncheckable = !showIgnored && overview?.roots.some(root => root.git && !root.git.complete);
  const errors = [...overview?.errors ?? [], ...found?.errors ?? []];
  const status = loading || searching ? ["Loading files…"] : found ? [
    found.paths.length ? `${found.paths.length.toLocaleString("en")} ${found.paths.length === 1 ? "file" : "files"}.` : "No matching files.",
    found.truncated && "Partial results: bb returns up to 10,000 matches per search. Refine your search to see more.",
    found.dots > 0 && `${found.dots.toLocaleString("en")} more in dot files and folders.`,
    !showIgnored && "Ignored files were not searched.",
  ] : [
    uncheckable && "bb could not check every entry against Git's ignore rules. Turn on Show ignored to see the unchecked entries.",
    overview && !overview.completeExtras && !overview.errors.length && "Some additional folders may be missing because bb's list reached its 10,000-entry limit.",
  ];
  const message = status.filter(Boolean).join(" ");
  return <div className="bb-file-browser">
    <style>{styles}</style>
    <header>
      <input type="search" aria-label="Search files" placeholder="Search files" value={query} maxLength={256}
        onChange={event => search(event.currentTarget.value)} />
      <button type="button" aria-label="Refresh files" title="Refresh files" disabled={loading}
        onClick={() => { setLoading(true); setGeneration(n => n + 1); onRefresh?.(); }}>
        <Icon name="RotateCcw" aria-hidden />
      </button>
      <div>
        <label title="Entries that Git ignores, and folders that bb skips, such as node_modules">
          <input type="checkbox" checked={showIgnored} onChange={event => setShowIgnored(event.currentTarget.checked)} />
          Show ignored
        </label>
        <label title="Files and folders whose names start with a dot">
          <input type="checkbox" checked={showDots} onChange={event => setShowDots(event.currentTarget.checked)} />
          Show dot files
        </label>
      </div>
    </header>
    {errors.map(error => <p key={error} role="alert">{error}</p>)}
    <div style={{ minHeight: 0, flex: 1, paddingBlock: 4 }}>
      {query ? found && found.roots.length > 0 && <FileTree paths={found.paths} roots={found.roots}
        selectedPath={selectedPath} initialExpansion="open"
        onSelect={path => {
          const target = found.targets.get(path);
          if (!target || loading || searching) return;
          // Show the file in its folder when the search is cleared.
          setExpanded(expanded => new Set([...expanded, ...parents(label(path))]));
          setOpened(path);
          onSelect(target, label(path));
        }} />
      : overview && overview.roots.length > 0 && <LazyTree rows={rows} roots={overview.roots.map(root => root.label)}
        expanded={expanded} selected={selectedPath && label(selectedPath)} onActivate={activate}
        onToggle={(folder, open) => setExpanded(expanded => {
          const next = new Set(expanded);
          if (open) next.add(folder); else next.delete(folder);
          return next;
        })} />}
    </div>
    {message && <div role="status">{message}</div>}
  </div>;
}
