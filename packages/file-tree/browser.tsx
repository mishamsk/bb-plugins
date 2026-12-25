import { experimental_Icon as Icon, useSdk, type ExperimentalLiveFileTarget } from "@get-bb/plugin-sdk/app";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { listFiles, sameTarget } from "./listing";
import { label } from "./paths";
import { FileTree } from "./tree";

export interface FileBrowserProps {
  threadId: string;
  environmentId: string | null;
  selected?: ExperimentalLiveFileTarget | null;
  onSelect: (target: ExperimentalLiveFileTarget, label: string) => void;
  onSelectedPath?: (label: string | null) => void;
  onRefresh?: () => void;
}

export function FileBrowser(props: FileBrowserProps) {
  const { threadId, environmentId } = props;
  if (!environmentId) return <p role="status" style={{ padding: 12 }}>
    Files and thread storage are unavailable because this thread has no environment.
  </p>;
  return <Browser key={JSON.stringify([threadId, environmentId])} {...props} environmentId={environmentId} />;
}

type Listing = Awaited<ReturnType<typeof listFiles>>;

// bb's Tailwind pass only scans the consuming plugin, not linked packages.
const styles = `
  .bb-file-browser {
    display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0;
    background: var(--background); color: var(--foreground); font-size: 12px;
  }
  .bb-file-browser > header {
    display: flex; align-items: center; gap: 4px; padding: 8px; border-bottom: 1px solid var(--border);
  }
  .bb-file-browser > header input {
    flex: 1; min-width: 0; height: 36px; border: 1px solid var(--border); border-radius: 6px;
    background: var(--background); padding: 0 8px; font-size: 14px;
  }
  .bb-file-browser > header button {
    display: grid; place-items: center; cursor: pointer; width: 36px; height: 36px; border-radius: 6px;
  }
  .bb-file-browser > header button:hover { background: var(--state-hover) }
  .bb-file-browser > header button:disabled { opacity: .5; cursor: default }
  .bb-file-browser > header :focus-visible { outline: 2px solid var(--ring, Highlight) }
  .bb-file-browser > [role="alert"] { padding: 8px 12px; color: var(--destructive) }
  .bb-file-browser > [role="status"] {
    border-top: 1px solid var(--border); padding: 8px 12px; color: var(--muted-foreground);
  }
  @media (any-pointer: coarse) {
    .bb-file-browser > header input { height: 44px; font-size: 16px }
    .bb-file-browser > header button { height: 44px; width: 44px }
  }
`;

function Browser({ threadId, environmentId, selected, onSelect, onSelectedPath, onRefresh }: FileBrowserProps & { environmentId: string }) {
  const sdk = useSdk();
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [listing, setListing] = useState<Listing>();
  const extras = useRef<Listing["extras"]>(new Map());

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    const timer = setTimeout(async () => {
      const next = await listFiles(sdk, threadId, environmentId, query, signal, query ? extras.current : undefined);
      if (signal.aborted) return;
      extras.current = next.extras;
      setListing(next);
      setLoading(false);
    }, query ? 200 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [threadId, environmentId, sdk, query, refresh]);

  const current = listing?.query === query ? listing : undefined;
  const count = current?.paths.length ?? 0;
  const selectedPath = useMemo(() => {
    if (!current || !selected) return;
    for (const [path, target] of current.targets) if (sameTarget(target, selected)) return path;
  }, [current, selected]);
  useLayoutEffect(() => {
    if (!current || loading || selected?.kind !== "host") return;
    if (selectedPath) onSelectedPath?.(label(selectedPath));
    else if (current.completeEnvironment) onSelectedPath?.(null);
  }, [current, loading, selected, selectedPath, onSelectedPath]);
  return <div className="bb-file-browser">
    <style>{styles}</style>
    <header>
      <input type="search" aria-label="Search files" placeholder="Search files" value={query} maxLength={256}
        onChange={event => setQuery(event.currentTarget.value)} />
      <button type="button" aria-label="Refresh files" title="Refresh files" disabled={loading}
        onClick={() => { setRefresh(n => n + 1); onRefresh?.(); }}>
        <Icon name="RotateCcw" aria-hidden />
      </button>
    </header>
    {current?.errors.map(error => <p key={error} role="alert">{error}</p>)}
    <div style={{ minHeight: 0, flex: 1, paddingBlock: 4 }}>
      {current && current.roots.length > 0 && <FileTree paths={current.paths} roots={current.roots}
        selectedPath={selectedPath} initialExpansion={query ? "open" : "closed"}
        onSelect={path => {
          const target = current.targets.get(path);
          if (target && !loading) onSelect(target, label(path));
        }} />}
    </div>
    <div role="status">
      {loading ? "Loading files…" : !current || !current.roots.length ? null :
        current.truncated ? `Showing ${count.toLocaleString()} files. Refine your search to see more.` :
        count ? `${count.toLocaleString()} ${count === 1 ? "file" : "files"}` :
        query ? "No matching files." : "No files found."}
    </div>
  </div>;
}
