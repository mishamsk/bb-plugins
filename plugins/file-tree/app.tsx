import {
  definePluginApp, experimental_Icon as Icon, useBbNavigate, useSdk,
  type ExperimentalLiveFileTarget, type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import * as Pierre from "@pierre/trees/react";
import { FileTree, FileTreeProvider, isFilePath } from "bb-file-tree";
import { useEffect, useState } from "react";

export default definePluginApp(app => {
  app.slots.experimental_tab({
    context: { kind: "thread" }, availability: "fixed", layout: "flush",
    id: "files", title: "Files", icon: "FolderOpen", component: FilesTab,
  });
});

function FilesTab({ threadId, environment }: ExperimentalThreadTabProps) {
  if (!environment) return <p role="status" className="p-4 text-sm text-muted-foreground">
    This thread has no environment to browse.
  </p>;
  return <Files key={JSON.stringify([threadId, environment.id])} environmentId={environment.id} />;
}

interface Listing {
  paths: string[];
  targets: Map<string, ExperimentalLiveFileTarget>;
  truncated: boolean;
  query: string;
}

// bb returns slash-separated paths relative to each root. Keep the host
// path separate from the display label, including for same-named folders.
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
    parent: parts.slice(0, -1).reverse().join(" ‹ "),
    absolute: (path: string) => base + (windows ? path.replaceAll("/", "\\") : path),
  };
}

type PathRow = { folderPath: string | null; path: string };

function fileTargets(rows: PathRow[], environmentId: string, hostId?: string) {
  const roots = new Map<string, NonNullable<ReturnType<typeof extraRoot>>>();
  const names = new Set(["Main"]);
  const duplicates = new Set<string>();
  for (const { folderPath } of rows) {
    if (!hostId || !folderPath || roots.has(folderPath)) continue;
    const root = extraRoot(folderPath);
    if (!root) continue;
    if (names.has(root.label)) duplicates.add(root.label);
    names.add(root.label);
    roots.set(folderPath, root);
  }
  const used = new Set(["Main"]);
  for (const root of roots.values()) {
    if (duplicates.has(root.label) || /^[a-z]:$/i.test(root.label)) {
      root.label += " ‹ " + (root.parent || "Root");
    }
    while (used.has(root.label)) root.label += " (extra)";
    used.add(root.label);
  }
  const targets = new Map<string, ExperimentalLiveFileTarget>();
  for (const { folderPath, path } of rows) {
    if (folderPath === null) {
      targets.set(roots.size ? "Main/" + path : path, { kind: "workspace", environmentId, path });
    } else {
      const root = roots.get(folderPath);
      if (root && hostId) targets.set(root.label + "/" + path, {
        kind: "host", hostId, path: root.absolute(path),
      });
    }
  }
  return targets;
}

function Files({ environmentId }: { environmentId: string }) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [listing, setListing] = useState<Listing>();
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError(undefined);
    // Search the entire environment even when the unfiltered list hit bb's
    // result cap. A single recursive request also covers very deep trees.
    const timer = setTimeout(async () => {
      try {
        const result = await sdk.environments.paths({
          environmentId, includeFiles: true, includeDirectories: false,
          limit: 10_000, query: query || undefined, signal,
        });
        if (signal.aborted) return;
        const files = result.paths.filter(row => row.kind === "file" && isFilePath(row.path));
        const environment = files.some(row => row.folderPath !== null)
          ? await sdk.environments.get({ environmentId, signal }) : null;
        if (signal.aborted) return;
        const hostId = environment?.id === environmentId ? environment.hostId : undefined;
        const targets = fileTargets(files, environmentId, hostId);
        setListing({ paths: [...targets.keys()], targets, truncated: result.truncated, query });
      } catch (cause) {
        if (signal.aborted) return;
        setError(cause instanceof Error ? cause.message : "Could not load files. Try refreshing.");
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    }, query ? 200 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [environmentId, sdk, query, refresh]);

  function open(path: string) {
    const target = current?.targets.get(path);
    if (!target) return;
    const opened = navigate.experimental_openFilePreview({ target, location: null });
    if (opened) setSelected(target.path);
    setError(opened ? undefined : "bb could not open this file. Refresh the list and try again.");
  }

  const current = listing?.query === query ? listing : undefined;
  const count = current?.paths.length ?? 0;
  // A search can change the visible set of roots and their labels.
  const selectedPath = selected && current?.paths.find(path => current.targets.get(path)?.path === selected);
  return <div className="flex h-full min-h-0 min-w-0 flex-col bg-background text-xs text-foreground">
    <div className="flex shrink-0 items-center gap-1 border-b border-border p-2">
      <input type="search" aria-label="Search files" placeholder="Search files" value={query} maxLength={256}
        onChange={event => setQuery(event.currentTarget.value)}
        className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-sm placeholder:text-muted-foreground focus-visible:outline-ring" />
      <button type="button" aria-label="Refresh files" title="Refresh files" disabled={loading}
        className="inline-flex size-8 cursor-pointer items-center justify-center rounded-md hover:bg-state-hover focus-visible:outline-ring disabled:opacity-50"
        onClick={() => setRefresh(n => n + 1)}>
        <Icon name="RotateCcw" className="size-4" aria-hidden />
      </button>
    </div>
    {error && <p role="alert" className="break-words p-3 text-destructive">{error}</p>}
    {current && count > 0 && <div className="min-h-0 flex-1 py-1">
      <FileTreeProvider value={Pierre}>
        <FileTree paths={current.paths} selectedPath={selectedPath} onSelect={open}
          initialExpansion={query ? "open" : "closed"} />
      </FileTreeProvider>
    </div>}
    <div role="status" className="shrink-0 border-t border-border px-3 py-2 text-muted-foreground">
      {loading ? "Loading files…" : !current ? null :
        current.truncated ? `Showing ${count.toLocaleString()} files. Refine your search to see more.` :
        count ? `${count.toLocaleString()} ${count === 1 ? "file" : "files"}` :
        query ? "No matching files." : "No files in this environment."}
    </div>
  </div>;
}
