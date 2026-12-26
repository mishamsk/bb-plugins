import { experimental_showErrorToast as showErrorToast, useSdk } from "@get-bb/plugin-sdk/app";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { formatNotes } from "./annotations";
import { button, ExportButtons, showDialog } from "./editor";
import { reviewDraft, type FileNotes, type Metadata, type ReviewTarget } from "./review";

// Without a thread, environmentId is the ID of the project browser's checkout.
export type Context = { threadId?: string; environmentId: string };

// Notes without a thread stay in this window until it reloads.
const notes: Awaited<ReturnType<Metadata["getPluginMetadata"]>> = {};
const memory: Metadata = {
  getPluginMetadata: async () => notes,
  updatePluginMetadata: async ({ set, remove }) => {
    for (const key of remove ?? []) delete notes[key];
    return Object.assign(notes, set);
  },
};

// The caller keys the review by context and target.
export function useDraft({ threadId, environmentId }: Context, target: ReviewTarget) {
  const sdk = useSdk();
  const [draft] = useState(() => reviewDraft(threadId ? sdk.threads : memory, threadId ?? "", environmentId, target,
    message => showErrorToast({ error: new Error(message), fallbackMessage: message })));
  const { entries, saving, error } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  return { draft, entries, saving, error };
}

export function Warning({ children, retry }: { children: ReactNode; retry?: () => void }) {
  return <div role="alert" className="flex items-center gap-2 border-b border-border bg-muted px-3 py-1.5 text-xs">
    <span className="min-w-0 flex-1 break-words">{children}</span>
    {retry && <button type="button" className={button} onClick={retry}>Retry</button>}
  </div>;
}

export function Message({ children }: { children: ReactNode }) {
  return <div role="status" className="m-auto p-4 text-center text-sm text-muted-foreground">{children}</div>;
}

export function EarlierNotes({ entries, label }: { entries: FileNotes[]; label?: string }) {
  return <details className="max-h-[35dvh] overflow-auto border-b border-border bg-muted px-3 py-2 text-xs">
    <summary className="cursor-pointer font-medium">
      Earlier notes {label ? "on this file" : "on changed or missing files"} ({entries.length}) · excluded from export
    </summary>
    <p className="my-2">Select and copy these notes before clearing the review.</p>
    {entries.map(({ path, revision, notes }) =>
      <textarea key={JSON.stringify([path, revision])} aria-label={`Earlier notes on ${label ?? path}`} readOnly
        className="mb-1 w-full resize-y rounded-md border border-border bg-background p-2 font-mono"
        rows={4} onFocus={event => event.currentTarget.select()} value={formatNotes(label ?? path, notes)} />)}
  </details>;
}

export function ReviewFooter({ threadId, environmentId, draft, count, context, output, close, label, validate }: Context & {
  draft: ReturnType<typeof reviewDraft>;
  count: number;
  context: string;
  output: string;
  close: () => void;
  label?: string;
  validate?: () => Promise<boolean>;
}) {
  const { entries, error, saving } = draft.snapshot();
  const [confirm, setConfirm] = useState(false);

  return <>
    <footer className="flex flex-wrap items-center gap-2 border-t border-border bg-card px-3 py-2 text-xs">
      <span role="status" className="mr-auto text-muted-foreground">{label && "This file · "}{count} {count === 1 ? "note" : "notes"} · {error ? "Unsaved" : !threadId ? "Kept until bb reloads" : saving ? "Saving…" : entries?.length ? "Saved" : "Autosave on"}</span>
      <button type="button" className={button} disabled={!entries?.length} onClick={() => setConfirm(true)}>Clear all</button>
      <ExportButtons threadId={threadId} environmentId={environmentId} context={context}
        output={output} validate={validate} close={close} />
    </footer>
    {confirm && <dialog ref={showDialog} onClose={event => {
      event.stopPropagation();
      setConfirm(false);
    }} aria-label="Clear all notes"
      className="m-auto max-w-sm rounded-xl border border-border bg-background p-4 text-sm text-foreground shadow-xl backdrop:bg-black/50">
      <strong className="break-words">{label ? `Clear all notes on ${label}?` : "Clear all notes in this comparison?"}</strong>
      <p className="my-3">{label ? "This includes earlier revisions. Other files and comparisons stay unchanged."
        : "This includes hidden files and earlier revisions. Viewed marks and other comparisons stay unchanged."}</p>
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
