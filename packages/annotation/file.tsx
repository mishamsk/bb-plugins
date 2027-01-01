import type { CodeOverflowMode, SourceCodeLineRange } from "@get-bb/plugin-sdk/app";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { formatNotes, type Note } from "./annotations";
import { EarlierNotes, Message, ReviewFooter, useDraft, Warning, type Context } from "./draft";
import { Editor } from "./editor";
import { collectReview } from "./review";

/** Hashes text as hex. Linked code cannot import the plugin's hash library. */
export type Digest = (text: string) => string;
export type SourceFile = { content: string; contentEncoding: string };
type Source = { content: string; revision: string } | { error: string; binary?: true };

/** One text file with its saved notes. The caller keys it by context and file. */
export function FileReview({
  threadId, environmentId, id, label, context = label, load, digest, close, reload,
  highlightedLines = null, overflow = "wrap", lineNumbers, actions, fallback,
}: Context & {
  /** Identifies the file in the saved notes. */
  id: string;
  /** Path shown to the user and used in exports. */
  label: string;
  /** Names the file in the export header. */
  context?: string;
  /** Reads the file, or returns why it cannot be reviewed. A new function loads again and keeps the view. */
  load: (signal: AbortSignal) => Promise<SourceFile | { error: string }>;
  digest: Digest;
  close: () => void;
  reload: () => void;
  highlightedLines?: SourceCodeLineRange | null;
  overflow?: CodeOverflowMode;
  lineNumbers?: boolean;
  actions?: ReactNode;
  /** Shows the file when its text or notes are unavailable. */
  fallback?: ReactNode;
}) {
  const { draft, entries, error } = useDraft({ threadId, environmentId }, { type: "file", id });
  const [source, setSource] = useState<Source>();
  const [checking, setChecking] = useState(false);
  const [changed, setChanged] = useState(false);
  const read = useCallback(async (signal: AbortSignal): Promise<Source> => {
    try {
      const file = await load(signal);
      if ("error" in file) return file;
      const { content, contentEncoding } = file;
      if (contentEncoding !== "utf8" || content.includes("\0")) return { error: "Choose a UTF-8 text file.", binary: true };
      return { content, revision: digest(content) };
    } catch {
      return { error: "Could not read this file. Refresh or choose another file." };
    }
  }, [load, digest]);
  const active = useRef<AbortSignal | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    active.current = signal;
    setChecking(false);
    setChanged(false);
    void read(signal).then(result => { if (!signal.aborted) setSource(result); });
    return () => controller.abort();
  }, [read]);

  const revision = source && "revision" in source ? source.revision : null;
  const edit = useCallback((update: (current: Note[]) => Note[]) => {
    if (revision) draft.edit({ path: id, revision }, update);
  }, [draft, id, revision]);

  async function validate() {
    const signal = active.current;
    if (!signal || signal.aborted) return false;
    setChecking(true);
    const next = await read(signal);
    if (signal.aborted) return false;
    setChecking(false);
    if ("revision" in next && next.revision === revision) return draft.snapshot().entries === entries;
    setSource(next);
    setChanged(true);
    return false;
  }

  if (!entries && error) return <><Warning retry={draft.retry}>{error}</Warning>{fallback}</>;
  if (!entries || !source) return <Message>Loading {label}…</Message>;
  const { current, older } = collectReview(entries, revision ? [{ path: id, revision }] : []);
  const earlier = older.length > 0 && <EarlierNotes entries={older} label={label} />;
  if ("error" in source && fallback) return <>
    {!source.binary && <Warning retry={reload}>Comments are unavailable. {source.error}</Warning>}
    {earlier}
    {fallback}
  </>;
  const notes = current.get(id) ?? [];
  return <>
    {error && <Warning retry={draft.retry}>{error}</Warning>}
    {changed && revision && <Warning>File changed. Export stopped and the latest text is open.</Warning>}
    {earlier}
    {"error" in source ? <Warning retry={reload}>{label} · {source.error}</Warning>
      : <Editor key={revision} viewer={{ path: label, content: source.content, highlightedLines, overflow }}
          notes={notes} setNotes={edit} lineNumbers={lineNumbers}
          actions={<>{checking && <span role="status">Checking file…</span>}{actions}</>} />}
    <ReviewFooter threadId={threadId} environmentId={environmentId} draft={draft} label={label}
      context={`File · ${context} · SHA-256 ${revision?.slice(0, 12)}`}
      count={notes.filter(note => note.comment.trim()).length} output={checking ? "" : formatNotes(label, notes)}
      validate={validate} close={close} />
  </>;
}
