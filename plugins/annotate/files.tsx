import { useSdk } from "@get-bb/plugin-sdk/app";
import * as Pierre from "@pierre/trees/react";
import { FileBrowser, FileTree, FileTreeProvider, isCurrentExtraFile } from "bb-file-tree";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatNotes, type Note } from "./annotations";
import { EarlierNotes, Message, ReviewFooter, useDraft, Warning, type Context } from "./draft";
import { button, Editor } from "./editor";
import { collectReview } from "./review";
import { digest, fileId, readSource, type Checkout, type FileTarget } from "./source";

export type Selection = { target: FileTarget; label: string };

// Browses the thread's files or, without a thread, just the checkout.
export function Files({ selection, onSelect, close, checkout, ...context }: Context & {
  checkout?: Checkout; selection?: Selection; onSelect: (selection: Selection | undefined) => void; close: () => void;
}) {
  const [browse, setBrowse] = useState(false);
  const [generation, refresh] = useState(0);
  const reload = () => refresh(n => n + 1);
  const { threadId } = context;
  const selected = selection?.target;
  function open(target: FileTarget, label: string) {
    onSelect({ target, label });
    reload();
    setBrowse(false);
  }
  return <div className="flex min-h-0 flex-1">
    <aside aria-label="Browse files"
      className={`flex w-[clamp(16rem,26vw,24rem)] shrink-0 flex-col border-r border-border max-md:w-full ${selection && !browse ? "max-md:hidden" : ""}`}>
      {selection && <button type="button" className={button + " mx-2 mt-2 md:hidden"}
        onClick={() => setBrowse(false)}>Back to file</button>}
      <div className="min-h-0 flex-1"><FileTreeProvider value={Pierre}>
        {checkout && <CheckoutFiles checkout={checkout} selected={selected?.path} onRefresh={reload}
          onSelect={path => open({ kind: "checkout", checkout, path }, path)} />}
        {threadId && <FileBrowser {...context} threadId={threadId} selected={selected?.kind === "checkout" ? null : selected}
          onSelectedPath={label => {
            if (selection && label !== selection.label) onSelect(label ? { ...selection, label } : undefined);
          }}
          onRefresh={() => {
            // The same label may now point to a different configured folder.
            if (selection?.target.kind === "host") onSelect(undefined);
            else reload();
          }}
          onSelect={open} />}
      </FileTreeProvider></div>
    </aside>
    {selection ? <section className={`flex min-w-0 flex-1 flex-col ${browse ? "max-md:hidden" : ""}`}>
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
        <button className={button + " md:hidden"} onClick={() => setBrowse(true)}>Browse</button>
        Select line numbers or drag + to comment.
      </div>
      <FileReview key={generation} {...context} {...selection} checkout={checkout} close={close} reload={reload} />
    </section> : <div className="m-auto max-md:hidden"><Message>Choose a text file to annotate.</Message></div>}
  </div>;
}

function CheckoutFiles({ checkout, selected, onSelect, onRefresh }: {
  checkout: Checkout; selected?: string; onSelect: (path: string) => void; onRefresh: () => void;
}) {
  const sdk = useSdk();
  const [query, setQuery] = useState("");
  const [generation, refresh] = useState(0);
  const [listing, setListing] = useState<{ query: string; paths: string[]; truncated?: boolean; error?: boolean }>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const { paths, truncated } = await sdk.projects.paths({
          ...checkout.route, folders: "main", includeFiles: true, includeDirectories: false,
          limit: 10_000, query: query || undefined, signal,
        });
        if (!signal.aborted) setListing({ query, paths: paths.map(row => row.path), truncated });
      } catch {
        if (!signal.aborted) setListing({ query, paths: [], error: true });
      }
    }, query ? 200 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [sdk, checkout, query, generation]);
  const reload = () => { refresh(n => n + 1); onRefresh(); };
  return <div className="flex h-full min-h-0 flex-col">
    <div className="flex gap-1 border-b border-border p-2">
      <input type="search" aria-label="Search files" placeholder="Search files" value={query} maxLength={256}
        onChange={event => setQuery(event.target.value)}
        className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-sm" />
      <button type="button" className={button} onClick={reload}>Refresh</button>
    </div>
    {!listing ? <Message>Loading files…</Message> : listing.error
      ? <Warning retry={reload}>Could not load files. Check that this checkout’s machine is connected.</Warning>
      : listing.paths.length ? <div className="min-h-0 flex-1 py-1">
          {/* Start a fresh tree per search to open the folders of every match. */}
          <FileTree key={listing.query} paths={listing.paths} selectedPath={selected} onSelect={onSelect}
            initialExpansion={listing.query ? "open" : "closed"} />
        </div> : <Message>No files found.</Message>}
    {listing?.truncated && <p role="status" className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
      Showing {listing.paths.length.toLocaleString()} files. Search to find more.
    </p>}
  </div>;
}

type Source = { content: string; revision: string } | { error: string };

function FileReview({ threadId, environmentId, checkout, target, label, close, reload }: Context & Selection & {
  checkout?: Checkout; close: () => void; reload: () => void;
}) {
  const sdk = useSdk();
  const [id] = useState(() => fileId(target));
  const { draft, entries, error } = useDraft({ threadId, environmentId }, { type: "file", id });
  const [source, setSource] = useState<Source>();
  const [checking, setChecking] = useState(false);
  const [changed, setChanged] = useState(false);
  const load = useCallback(async (signal: AbortSignal): Promise<Source> => {
    try {
      if (target.kind === "host" && !await isCurrentExtraFile(sdk, environmentId, target, signal)) {
        return { error: "Could not confirm this file in the current folders. Refresh and select it again." };
      }
      signal.throwIfAborted();
      const { content, contentEncoding } = await readSource(sdk, target, signal);
      if (contentEncoding !== "utf8" || content.includes("\0")) return { error: "Choose a UTF-8 text file." };
      return { content, revision: digest(content) };
    } catch {
      return { error: "Could not read this file. Refresh or choose another file." };
    }
  }, [sdk, environmentId, target]);
  const active = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    active.current = signal;
    void load(signal).then(result => { if (!signal.aborted) setSource(result); });
    return () => controller.abort();
  }, [load]);

  const revision = source && "revision" in source ? source.revision : null;
  const edit = useCallback((update: (current: Note[]) => Note[]) => {
    if (revision) draft.edit({ path: id, revision }, update);
  }, [draft, id, revision]);

  async function validate() {
    const signal = active.current;
    if (!signal || signal.aborted) return false;
    setChecking(true);
    const next = await load(signal);
    if (signal.aborted) return false;
    setChecking(false);
    if ("revision" in next && next.revision === revision) return draft.snapshot().entries === entries;
    setSource(next);
    setChanged(true);
    return false;
  }

  if (!entries && error) return <Warning retry={draft.retry}>{error}</Warning>;
  if (!entries || !source) return <Message>Loading {label}…</Message>;
  const { current, older } = collectReview(entries, revision ? [{ path: id, revision }] : []);
  const notes = current.get(id) ?? [];
  return <>
    {error && <Warning retry={draft.retry}>{error}</Warning>}
    {changed && revision && <Warning>File changed. Export stopped and the latest text is open.</Warning>}
    {older.length > 0 && <EarlierNotes entries={older} label={label} />}
    {"error" in source ? <Warning retry={reload}>{label} · {source.error}</Warning>
      : <Editor key={revision} viewer={{ path: label, content: source.content, highlightedLines: null, overflow: "wrap" }}
          notes={notes} setNotes={edit} actions={checking ? <span role="status">Checking file…</span> : null} />}
    <ReviewFooter threadId={threadId} environmentId={environmentId} draft={draft} label={label}
      context={`File · ${checkout ? `${checkout.project} · ${checkout.label} · ` : ""}${label} · SHA-256 ${revision?.slice(0, 12)}`}
      count={notes.filter(note => note.comment.trim()).length} output={checking ? "" : formatNotes(label, notes)}
      validate={validate} close={close} />
  </>;
}
