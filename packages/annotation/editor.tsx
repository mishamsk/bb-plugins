import {
  experimental_copyToClipboard as copyToClipboard,
  experimental_showErrorToast as showErrorToast,
  experimental_useCodeTheme as useCodeTheme,
  useComposers,
  useSdk,
  type PluginComposerApi,
  type PluginDiffRendererProps,
  type PluginSourceCodeRendererProps,
} from "@get-bb/plugin-sdk/app";
import { getSingularPatch, type LineAnnotation, type SelectedLineRange } from "@pierre/diffs";
import { File, FileDiff } from "@pierre/diffs/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { lineNote, location, reviewMarkdown, type Note } from "./annotations";
import { saveReview } from "./source";

export type Viewer = Omit<PluginSourceCodeRendererProps, "Original">
  | Pick<PluginDiffRendererProps, "path" | "patch" | "overflow" | "view">;

export const button = "cursor-pointer rounded-md border border-border bg-card px-2 py-1 text-xs font-medium text-foreground hover:bg-state-hover disabled:cursor-default disabled:opacity-50 pointer-coarse:min-h-10";

export function showDialog(dialog: HTMLDialogElement | null) {
  dialog?.showModal();
}

export function Editor({ viewer, notes, setNotes, actions, unavailable, lineNumbers = true }: {
  viewer: Viewer;
  notes: Note[];
  setNotes: (update: (current: Note[]) => Note[]) => void;
  actions: ReactNode;
  unavailable?: ReactNode;
  lineNumbers?: boolean;
}) {
  const theme = useCodeTheme();
  const target = "content" in viewer ? viewer.highlightedLines : null;
  const [selection, setSelection] = useState<SelectedLineRange | null>(target);
  const code = useRef<HTMLElement | null>(null);
  const revealTarget = useCallback(() => {
    if (target) requestAnimationFrame(() => {
      code.current?.shadowRoot?.querySelector(`[data-line="${target.start}"]`)?.scrollIntoView({ block: "center" });
    });
  }, [target]);
  const rendered = useCallback((node: HTMLElement, _instance: unknown, phase: string) => {
    code.current = node;
    if (phase === "mount") revealTarget();
  }, [revealTarget]);
  // A new target object in an open editor moves to those lines again.
  const shown = useRef(target);
  useEffect(() => {
    if (shown.current === target) return;
    shown.current = target;
    setSelection(target);
    revealTarget();
  }, [target, revealTarget]);
  const [status, setStatus] = useState("");
  const [focus, setFocus] = useState<Note | null>(null);
  // A new comment can take focus only once Pierre has made room for it.
  const comment = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!focus) return;
    const frame = requestAnimationFrame(() => comment.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [focus]);
  const patch = "patch" in viewer ? viewer.patch : null;
  const diff = useMemo(() => {
    if (!patch) return;
    try {
      const file = getSingularPatch(patch);
      if (file.hunks.length) return file;
    } catch {
      // An empty or malformed patch still supports a file-level comment.
    }
  }, [patch]);

  const add = useCallback((note: Note | null) => {
    setSelection(null);
    if (!note) {
      setStatus("Choose a range on one side of the diff.");
      return;
    }
    setStatus("");
    setFocus(note);
    setNotes(current => {
      const existing = current.find(item => item.start === note.start && item.mark === note.mark);
      return existing
        ? current.map(item => item === existing ? { ...note, comment: item.comment } : item)
        : [...current, note];
    });
  }, [setNotes]);

  const options = {
    theme: theme.name,
    themeType: theme.mode,
    overflow: viewer.overflow,
    disableFileHeader: true,
    disableLineNumbers: !lineNumbers,
    enableLineSelection: true,
    enableGutterUtility: true,
    onLineSelectionStart: setSelection,
    onLineSelectionChange: setSelection,
    onPostRender: rendered,
    onGutterUtilityClick: useCallback((range: SelectedLineRange) => add(lineNote(range, diff)), [add, diff]),
  };

  function editor(note: Note) {
    return <div key={location(note)} className="flex items-start gap-2 border-y border-border bg-card p-2 font-sans text-xs text-foreground">
      <span className="pt-1 font-mono">{note.start ? location(note).slice(1) : "File"}</span>
      <textarea ref={focus === note ? comment : undefined} rows={2} aria-label={`Comment on ${viewer.path}${location(note)}`}
        className="max-h-[30dvh] min-w-0 flex-1 resize-y rounded-md border border-border bg-background p-2 text-sm"
        placeholder="Add a comment…" value={note.comment}
        onChange={event => {
          const comment = event.target.value;
          setNotes(current => current.map(item => item === note ? { ...item, comment } : item));
        }} />
      <button type="button" className={button} onClick={() => {
        setNotes(current => current.filter(item => item !== note));
      }}>Remove</button>
    </div>;
  }

  const lines = notes.filter(note => note.start > 0);
  const fileNote = notes.find(note => note.start === 0);
  const renderAnnotation = ({ metadata }: LineAnnotation<Note>) => editor(metadata);
  const props = { options, selectedLines: selection, renderAnnotation };
  return <>
    <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
      <strong className="min-w-0 flex-1 truncate font-mono text-sm max-sm:basis-full" title={viewer.path}>{viewer.path}</strong>
      {!fileNote && <button type="button" className={button}
        onClick={() => add({ start: 0, end: 0, mark: " ", comment: "" })}>Comment on file</button>}
      {"content" in viewer && selection && <button type="button" className={button}
        onClick={() => add(lineNote(selection))}>Comment on selection</button>}
      {actions}
    </header>
    {status && <p role="status" className="px-3 py-1 text-xs">{status}</p>}
    {fileNote && editor(fileNote)}
    <div className="min-h-0 flex-1 overflow-auto">
      {"content" in viewer
        ? <File {...props} file={{ name: viewer.path, contents: viewer.content }}
            lineAnnotations={lines.map(metadata => ({ lineNumber: metadata.end, metadata }))} />
        : diff ? <FileDiff {...props} fileDiff={diff} options={{ ...options, diffStyle: viewer.view }}
            lineAnnotations={lines.map(metadata => ({
              lineNumber: metadata.end, side: metadata.mark === "-" ? "deletions" : "additions", metadata,
            }))} />
        : <>
            <div role="status" className="p-5 text-center text-sm text-muted-foreground">
              {unavailable ?? "No displayable text changes. You can still comment on the file."}
            </div>
            {lines.map(editor)}
          </>}
    </div>
  </>;
}

export function ExportButtons({ threadId, environmentId, context, output, close, validate }: {
  threadId?: string; environmentId?: string; context: string; output: string;
  close: () => void; validate?: () => Promise<boolean>;
}) {
  const sdk = useSdk();
  const composer = useComposers().find(({ scope }) => scope.kind === "thread"
    && scope.threadId === threadId && (!environmentId || scope.environmentId === environmentId));
  // The originating composer may disappear while validating or writing.
  const active = useRef<{ composer?: PluginComposerApi } | null>(null);
  useLayoutEffect(() => {
    active.current = { composer };
    return () => { active.current = null; };
  }, [composer]);

  const [sharing, setSharing] = useState(false);
  const [copied, setCopied] = useState("");
  const [shared, setShared] = useState("");
  const [manual, setManual] = useState<{ kind: "path" | "notes"; text: string }>();

  async function exportNotes(action: "copy" | "send" | "share") {
    if (!output || sharing || (validate && !await validate())) return;
    const generated = new Date().toISOString();
    const markdown = reviewMarkdown(context, output, generated);
    if (action === "copy") {
      try {
        if (!await copyToClipboard({ text: markdown })) throw new Error("Copy failed.");
        setCopied(output);
      } catch {
        // Some browsers require a fresh gesture after an async file check.
        setManual({ kind: "notes", text: markdown });
      }
      return;
    }

    let path: string | undefined;
    try {
      if (action === "share") {
        if (!threadId) return;
        setSharing(true);
        setShared("");
        path = await saveReview(sdk, threadId, generated, markdown);
      }
      const target = active.current?.composer;
      if (target?.scope.kind !== "thread" || target.scope.threadId !== threadId) {
        throw new Error("Open the originating thread to use its composer.");
      }
      const text = path ? `Please review and address my annotations in \`${path}\`` : markdown;
      target.insert(text, { at: "end", block: true });
      if (path) setShared(output);
      else {
        close();
        target.focus();
      }
    } catch (error) {
      if (path && active.current) setManual({ kind: "path", text: path });
      else showErrorToast({ error, fallbackMessage: path ? `Could not append saved review path: ${path}`
        : action === "share" ? "Could not save review file" : "Could not append notes to the composer" });
    } finally {
      setSharing(false);
    }
  }

  const saved = manual?.kind === "path";
  return <>
    {manual && <dialog ref={showDialog} aria-label={saved ? "Saved review path" : "Copy notes manually"}
      onClose={event => { event.stopPropagation(); setManual(undefined); }}
      className="m-auto w-[90vw] max-w-lg rounded-xl border border-border bg-background p-4 text-sm text-foreground shadow-xl backdrop:bg-black/50">
      <p>{saved ? "Review saved. Could not append to the composer. Copy the path below."
        : "Clipboard unavailable. Select the notes and copy them manually."}</p>
      <textarea readOnly autoFocus aria-label={saved ? "Path to copy" : "Notes to copy"}
        value={manual.text} rows={saved ? 4 : 8}
        onFocus={event => event.currentTarget.select()} className="my-3 w-full border border-border bg-card p-2 font-mono" />
      <button type="button" className={button} onClick={() => setManual(undefined)}>Done</button>
    </dialog>}
    {output && shared === output && <span role="status" className="text-xs">Path added to draft</span>}
    <div className="flex gap-1 max-md:w-full">
      <button type="button" className={button + " max-md:flex-1"} disabled={!output || sharing} onClick={() => exportNotes("copy")}>
        {output && copied === output ? "Copied" : "Copy to clipboard"}
      </button>
      {threadId && <><button type="button" className={button + " max-md:flex-1"} disabled={!output || sharing}
        title="Save a new file in thread storage and append its path to the draft"
        onClick={() => exportNotes("share")}>{sharing ? "Saving…" : "Share as file"}</button>
      <button type="button" className="cursor-pointer rounded-md bg-primary px-2 py-1.5 text-xs font-medium text-primary-foreground disabled:cursor-default disabled:opacity-50 pointer-coarse:min-h-10 max-md:flex-1"
        title={composer ? "Append to the draft without sending" : "Open this thread to use its composer"}
        disabled={!output || !composer || sharing} onClick={() => exportNotes("send")}>Send to composer</button></>}
    </div>
  </>;
}
