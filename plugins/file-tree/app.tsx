import {
  definePluginApp, experimental_Icon as Icon, useBbNavigate, useSdk,
  type ExperimentalThreadTabProps,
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
  truncated: boolean;
  query: string;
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
          environmentId, folders: "main", includeFiles: true, includeDirectories: false,
          limit: 10_000, query: query || undefined, signal,
        });
        if (signal.aborted) return;
        const paths = result.paths
          .filter(row => row.kind === "file" && row.folderPath === null && isFilePath(row.path))
          .map(row => row.path);
        setListing({ paths, truncated: result.truncated, query });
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
    const opened = navigate.experimental_openFilePreview({
      target: { kind: "workspace", environmentId, path }, location: null,
    });
    if (opened) setSelected(path);
    setError(opened ? undefined : "bb could not open this file. Refresh the list and try again.");
  }

  const current = listing?.query === query ? listing : undefined;
  const count = current?.paths.length ?? 0;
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
        <FileTree paths={current.paths} selectedPath={selected} onSelect={open}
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
