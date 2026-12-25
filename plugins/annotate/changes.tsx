import {
  experimental_showErrorToast as showErrorToast,
  experimental_useRpcKeyedQuery as useKeyedQuery,
  experimental_useRpcMutation as useMutation,
  experimental_useRpcQuery as useQuery,
  useComposers,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type { GitStatusEntry } from "@pierre/trees";
import * as Pierre from "@pierre/trees/react";
import { FileTree, FileTreeProvider } from "bb-file-tree";
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { formatNotes, type Note } from "./annotations";
import { button, Editor, ExportButtons, showDialog } from "./editor";
import { comparison, git, matchingPaths, patchKey, treePath, type ChangedFile, type ChangeSet, type Target } from "./git";
import { collectReview, reviewDraft, type FileNotes } from "./review";

type Request = { threadId: string; environmentId: string; source?: { path: string; patch: string } };
type Scope = { environmentId: string; target: Target };

// The overlay outlives any expanded patch, even when bb collapses a Viewed file.
let request: Request | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function openChanges(next: Request | null) {
  request = next;
  for (const listener of listeners) listener();
}

function close() {
  openChanges(null);
}

export function ChangesOverlay() {
  const review = useSyncExternalStore(subscribe, () => request);
  if (!review) return null;
  return <dialog ref={showDialog} onClose={close} aria-label="Annotate changes"
    className="m-auto h-[94dvh] max-h-dvh w-[96vw] max-w-[100vw] flex-col overflow-hidden rounded-xl border border-border bg-background p-0 text-foreground shadow-xl backdrop:bg-black/50 open:flex max-md:h-dvh max-md:w-screen max-md:rounded-none">
    <Changes key={JSON.stringify([review.threadId, review.environmentId, review.source?.path])} {...review} />
  </dialog>;
}

function Changes({ threadId, environmentId, source }: Request) {
  const status = useKeyedQuery({ ...git, method: "status", keys: [environmentId] });
  const row = status.data?.[environmentId];
  const base = row?.outcome === "available" ? row.workspace.mergeBase : null;
  const [choice, choose] = useState("all");
  const [enterSha, setEnterSha] = useState(false);
  const target = comparison(base, choice);
  const commits = base?.commits ?? [];
  const value = target.type === "commit" ? target.sha : target.type;
  // A keyed query's first render can precede its loading flag. Wait for the
  // status row before opening any review, including the fallback.
  const loading = !row && !status.error;
  return <>
    <header className="flex flex-wrap items-center gap-2 border-b border-border bg-card px-3 py-2">
      <h2 className="text-sm font-semibold">Annotate changes</h2>
      {!loading && <select aria-label="Comparison" className={button + " min-w-0 max-w-[50vw] max-sm:order-last max-sm:w-full max-sm:max-w-full"}
        value={value} onChange={event => {
          const next = event.target.value;
          setEnterSha(next === "sha");
          if (next !== "sha") choose(next);
        }}>
        {base?.baseRef && <>
          <option value="all">All changes · vs {base.mergeBaseBranch}</option>
          <option value="branch_committed">Branch committed · vs {base.mergeBaseBranch}</option>
        </>}
        <option value="uncommitted">Uncommitted changes</option>
        {target.type === "commit" && !commits.some(commit => commit.sha === value) &&
          <option value={value}>Commit {value}</option>}
        {commits.map(commit => <option key={commit.sha} value={commit.sha}>{commit.shortSha} · {commit.subject}</option>)}
        <option value="sha">Enter commit SHA…</option>
      </select>}
      <button type="button" className={button + " ml-auto"} onClick={close}>Close</button>
    </header>
    {enterSha && <form className="flex items-center gap-2 border-b border-border px-3 py-2" onSubmit={event => {
      event.preventDefault();
      const sha = String(new FormData(event.currentTarget).get("sha")).toLowerCase();
      const matches = commits.filter(commit => commit.sha.startsWith(sha));
      choose(matches.length === 1 ? matches[0].sha : sha);
      setEnterSha(false);
    }}>
      <input autoFocus required name="sha" aria-label="Commit SHA" pattern="[0-9a-fA-F]{4,40}" placeholder="Commit SHA"
        className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 font-mono text-sm" />
      <button className={button}>Review</button>
      <button type="button" className={button} onClick={() => setEnterSha(false)}>Cancel</button>
    </form>}
    {loading ? <Message>Finding the comparison…</Message> : <>
      {(!row || row.outcome !== "available" || status.error) &&
        <Warning retry={status.refetch}>Could not refresh the merge base.</Warning>}
      <Comparison key={JSON.stringify(target)} threadId={threadId} environmentId={environmentId}
        target={target} source={source} />
    </>}
  </>;
}

function Warning({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return <div role="alert" className="flex items-center gap-2 border-b border-border bg-muted px-3 py-1.5 text-xs">
    <span className="min-w-0 flex-1 break-words">{children}</span>
    {retry && <button type="button" className={button} onClick={retry}>Retry</button>}
  </div>;
}

function Message({ children }: { children: ReactNode }) {
  return <div role="status" className="m-auto p-4 text-center text-sm text-muted-foreground">{children}</div>;
}

// bb's renderer receives the name inside the patch, without the repository
// label that files, patches and Viewed use. Resolve against all files before
// filtering Viewed. A partial or duplicate patch match needs a user choice.
function useOpeningPath(scope: Scope, data: ChangeSet | null, source: Request["source"]) {
  const { candidates, unique } = useMemo(() => {
    if (!data || !source || data.truncated || data.repos.some(repo => repo.error)) return { candidates: [], unique: null };
    const paths = new Set([source.path]);
    for (const { label } of data.repos) if (label) paths.add(`${label}/${source.path}`);
    // With no repository labels, a sibling ID can still rule out a unique
    // main-file match. Don't infer a repository by stripping parent segments.
    const candidates = data.files.filter(({ path }) => paths.has(path) ||
      (paths.size === 1 && path.startsWith("../") && path.endsWith("/" + source.path)));
    const unique = candidates.length === 1 && paths.has(candidates[0].path) ? candidates[0].path : null;
    return { candidates, unique };
  }, [data, source]);
  const initial = new Map(data?.initialPatches.map(patch => [patch.path, patch]));
  const keys = !unique && source?.patch ? candidates
    .filter(file => !initial.has(file.path) && !file.binary && file.loadMode !== "too_large")
    .map(file => patchKey(scope.environmentId, scope.target, file)) : [];
  // bb--git accepts at most 50 patch keys per request.
  const query = useKeyedQuery({ ...git, method: "patches", keys: keys.length <= 50 ? keys : [] });
  if (unique) return unique;
  if (query.isLoading) return undefined;
  if (!source?.patch) return null;
  let match: string | null = null;
  for (const file of candidates) {
    const row = query.data?.[patchKey(scope.environmentId, scope.target, file)];
    const patch = initial.get(file.path) ?? (row?.outcome === "available" ? row.patch : null);
    if (!patch || patch.path !== file.path || patch.truncated) return null;
    if (patch.patch !== source.patch) continue;
    if (match) return null;
    match = file.path;
  }
  return match;
}

function Comparison({ threadId, environmentId, target, source }: Request & Scope) {
  const sdk = useSdk();
  const [draft] = useState(() => reviewDraft(sdk.threads, threadId, environmentId, target,
    message => showErrorToast({ error: new Error(message), fallbackMessage: message })));
  const { entries, saving, error } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const scope = { environmentId, target };
  const changes = useQuery({ ...git, method: "files", input: { ...scope, ignoreWhitespace: false } });
  const viewed = useQuery({ ...git, method: "viewed", input: scope });
  const mark = useMutation({ ...git, method: "markViewed" });
  const clear = useMutation({ ...git, method: "clearViewed" });
  const [viewError, setViewError] = useState(false);
  const [reveal, setReveal] = useState(false);
  const [browse, setBrowse] = useState(false);
  const [selected, select] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const composer = useComposers().find(({ scope }) => scope.kind === "thread"
    && scope.threadId === threadId && scope.environmentId === environmentId);

  const result = changes.data;
  const data = result?.outcome === "available" ? result : null;
  const files = data?.files;
  const viewedPaths = useMemo(() => matchingPaths(files ?? [], viewed.data?.files ?? []), [files, viewed.data]);
  const visible = useMemo(() => files?.filter(file => reveal || !viewedPaths.has(file.path)) ?? [],
    [files, reveal, viewedPaths]);
  const opening = useOpeningPath(scope, data, selected ? undefined : source);
  const file = selected || !source ? visible.find(file => file.path === selected) ?? visible[0]
    : visible.find(file => file.path === opening);
  const edit = useCallback((update: (current: Note[]) => Note[]) => {
    if (file) draft.edit(file, update);
  }, [draft, file]);

  async function toggleViewed(file: ChangedFile) {
    select(file.path);
    setViewError(false);
    try {
      if (viewedPaths.has(file.path)) await clear.mutate({ ...scope, path: file.path });
      else await mark.mutate({ ...scope, path: file.path, revision: file.revision });
      await viewed.refetch();
    } catch {
      setViewError(true);
    }
  }

  if (!entries) return error ? <Warning retry={draft.retry}>{error}</Warning> : <Message>Loading notes…</Message>;
  if ((!result && !changes.error) || (viewed.isLoading && !viewed.data)) return <Message>Loading changed files…</Message>;

  // Even an unavailable comparison (e.g. a commit lost after a rebase)
  // should let the reviewer recover or clear notes without exporting stale lines.
  const { current, output, older } = collectReview(entries, files ?? []);
  const count = [...current.values()].flat().filter(note => note.comment.trim()).length;
  const total = files?.length ?? 0;
  const repoErrors = data?.repos.filter(repo => repo.error) ?? [];
  return <>
    {!data ? <Warning retry={changes.refetch}>
      {result?.outcome === "unavailable" ? result.failure.message
        : result?.outcome === "not_applicable" ? result.message : "Could not load changed files."}
    </Warning> : changes.error && <Warning retry={changes.refetch}>Refresh failed. Showing the last comparison.</Warning>}
    {data?.truncated && <Warning>bb truncated the file list. Notes on omitted files are listed separately.</Warning>}
    {repoErrors.length > 0 && <Warning>Some repositories are unavailable. {repoErrors.map(repo => repo.error).join(" ")}</Warning>}
    {viewed.error && <Warning retry={viewed.refetch}>Could not refresh Viewed marks.</Warning>}
    {viewError && <Warning>Could not change the Viewed mark. Try again.</Warning>}
    {error && <Warning retry={draft.retry}>{error}</Warning>}
    {older.length > 0 && <EarlierNotes entries={older} />}
    {data && <div className="flex flex-wrap items-center gap-3 border-b border-border px-3 py-1.5 text-xs">
      <button type="button" aria-expanded={browse || !file} disabled={!file} className={button + " md:hidden"}
        onClick={() => setBrowse(!browse)}>{browse ? "Back to diff" : `Files (${visible.length})`}</button>
      <strong className="max-md:hidden">{visible.length} of {total} files</strong>
      <label className="flex cursor-pointer items-center gap-1.5">
        <input type="checkbox" className="size-4" checked={reveal} onChange={event => setReveal(event.target.checked)} />
        Show viewed ({viewedPaths.size})
      </label>
      <span className="ml-auto text-muted-foreground max-lg:hidden">Click or drag + beside a line to comment.</span>
    </div>}
    {!file && visible.length > 0 && <div role="status" className="border-b border-border bg-muted px-3 py-2 text-xs">
      {opening === undefined ? "Matching the opened patch…"
        : opening ? "The opened file is hidden. Turn on Show viewed or select another file."
        : "Couldn’t identify one matching file in this comparison. Choose a file in the tree."}
    </div>}
    <div className="flex min-h-0 flex-1">
      {!data ? <Message>Comparison unavailable.</Message> : visible.length ? <>
        <aside aria-label="Changed files" className={`w-[clamp(13rem,23vw,22rem)] shrink-0 border-r border-border max-md:w-full ${browse || !file ? "" : "max-md:hidden"}`}>
          <Tree files={visible} selected={file?.path} onSelect={path => { select(path); setBrowse(false); }} />
        </aside>
        {file && <section className={`flex min-w-0 flex-1 flex-col ${browse ? "max-md:hidden" : ""}`}>
          <Patch key={JSON.stringify([file.path, file.revision])} scope={scope} file={file}
            initial={data.initialPatches.find(patch => patch.path === file.path)}
            notes={current.get(file.path) ?? []} setNotes={edit}
            actions={<label className="flex cursor-pointer items-center gap-1.5 text-xs">
              <input type="checkbox" className="size-4" checked={viewedPaths.has(file.path)}
                disabled={!viewed.data || !!viewed.error || mark.isPending || clear.isPending || viewed.isFetching}
                onChange={() => toggleViewed(file)} /> Viewed
            </label>} />
        </section>}
      </> : <Message>{total ? "All files are viewed. Turn on Show viewed to see them." : "No files changed in this comparison."}</Message>}
    </div>
    <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-card px-3 py-2 text-xs">
      <span role="status" className="mr-auto text-muted-foreground">{count} {count === 1 ? "note" : "notes"} · {error ? "Unsaved" : saving ? "Saving…" : entries.length ? "Saved" : "Autosave on"}</span>
      <button type="button" className={button} disabled={!entries.length} onClick={() => setConfirm(true)}>Clear all</button>
      <ExportButtons output={output} composer={composer} close={close} />
    </footer>
    {confirm && <dialog ref={showDialog} onClose={event => {
      event.stopPropagation();
      setConfirm(false);
    }} aria-label="Clear all notes"
      className="m-auto max-w-sm rounded-xl border border-border bg-background p-4 text-sm text-foreground shadow-xl backdrop:bg-black/50">
      <strong>Clear all notes in this comparison?</strong>
      <p className="my-3">This includes hidden files and earlier revisions. Viewed marks and other comparisons stay unchanged.</p>
      <div className="flex justify-end gap-2">
        <button type="button" autoFocus className={button} onClick={() => setConfirm(false)}>Cancel</button>
        <button type="button" className={button + " text-destructive"} onClick={() => {
          setConfirm(false);
          draft.clear();
        }}>Clear all</button>
      </div>
    </dialog>}
  </>;
}

function Tree({ files, selected, onSelect }: { files: ChangedFile[]; selected?: string; onSelect: (path: string) => void }) {
  const { paths, byLabel, gitStatus } = useMemo(() => {
    const byLabel = new Map<string, string>();
    const gitStatus = files.map(({ path, changeKind, origin }): GitStatusEntry => {
      const label = treePath(path);
      byLabel.set(label, path);
      return { path: label, status: origin === "untracked" ? "untracked" : changeKind === "copied" ? "added"
        : changeKind === "type_changed" ? "modified" : changeKind };
    });
    return { paths: [...byLabel.keys()], byLabel, gitStatus };
  }, [files]);
  return <FileTreeProvider value={Pierre}>
    <FileTree paths={paths} selectedPath={selected && treePath(selected)} gitStatus={gitStatus}
      onSelect={label => {
        const path = byLabel.get(label);
        if (path !== undefined) onSelect(path);
      }} />
  </FileTreeProvider>;
}

function Patch({ scope, file, initial, notes, setNotes, actions }: {
  scope: Scope;
  file: ChangedFile;
  initial?: { path: string; patch: string; truncated: boolean };
  notes: Note[];
  setNotes: (update: (current: Note[]) => Note[]) => void;
  actions: ReactNode;
}) {
  const key = patchKey(scope.environmentId, scope.target, file);
  const skip = initial || file.binary || file.loadMode === "too_large";
  const query = useKeyedQuery({ ...git, method: "patches", keys: skip ? [] : [key] });
  const row = query.data?.[key];
  const patch = initial ?? (row?.outcome === "available" && row.patch.path === file.path ? row.patch : null);
  const message = file.binary ? "Binary file." : file.loadMode === "too_large" ? "This patch is too large to display."
    : patch?.truncated ? "bb truncated this patch. Inline comments are unavailable."
    : !patch && query.isLoading ? "Loading patch…"
    : !patch ? <>Patch unavailable. <button type="button" className={button} onClick={query.refetch}>Retry</button></>
    : undefined;
  return <Editor viewer={{ path: file.path, patch: message ? "" : patch?.patch ?? "", view: "unified", overflow: "scroll" }}
    notes={notes} setNotes={setNotes} unavailable={message} actions={<>
      {!file.binary && <span className="font-mono text-xs tabular-nums text-muted-foreground">
        +{file.additions} −{file.deletions}
      </span>}
      {actions}
    </>} />;
}

function EarlierNotes({ entries }: { entries: FileNotes[] }) {
  return <details className="max-h-[35dvh] overflow-auto border-b border-border bg-muted px-3 py-2 text-xs">
    <summary className="cursor-pointer font-medium">
      Earlier notes on changed or missing files ({entries.length}) · excluded from export
    </summary>
    <p className="my-2">Select and copy these notes before clearing the review.</p>
    {entries.map(({ path, revision, notes }) =>
      <textarea key={JSON.stringify([path, revision])} aria-label={`Earlier notes on ${path}`} readOnly
        className="mb-1 w-full resize-y rounded-md border border-border bg-background p-2 font-mono"
        rows={4} onFocus={event => event.currentTarget.select()} value={formatNotes(path, notes)} />)}
  </details>;
}
