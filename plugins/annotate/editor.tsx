import {
  experimental_copyToClipboard as copyToClipboard,
  experimental_showErrorToast as showErrorToast,
  experimental_useCodeTheme as useCodeTheme,
  type PluginComposerApi,
  type PluginDiffRendererProps,
  type PluginSourceCodeRendererProps,
} from "@get-bb/plugin-sdk/app";
import { getSingularPatch, type LineAnnotation, type SelectedLineRange } from "@pierre/diffs";
import { File, FileDiff } from "@pierre/diffs/react";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { lineNote, location, type Note } from "./annotations";

export type Viewer = Omit<PluginSourceCodeRendererProps, "Original">
  | Pick<PluginDiffRendererProps, "path" | "patch" | "overflow" | "view">;

export const button = "cursor-pointer rounded-md border border-border bg-card px-2 py-1 text-xs font-medium text-foreground hover:bg-state-hover disabled:cursor-default disabled:opacity-50 pointer-coarse:min-h-10";

export function showDialog(dialog: HTMLDialogElement | null) {
  dialog?.showModal();
}

export function Editor({ viewer, notes, setNotes, actions, unavailable }: {
  viewer: Viewer;
  notes: Note[];
  setNotes: (update: (current: Note[]) => Note[]) => void;
  actions: ReactNode;
  unavailable?: ReactNode;
}) {
  const theme = useCodeTheme();
  const target = "content" in viewer ? viewer.highlightedLines : null;
  const [selection, setSelection] = useState<SelectedLineRange | null>(target);
  const revealTarget = useCallback((node: HTMLElement, _instance: unknown, phase: string) => {
    if (target && phase === "mount") requestAnimationFrame(() => {
      node.shadowRoot?.querySelector(`[data-line="${target.start}"]`)?.scrollIntoView({ block: "center" });
    });
  }, [target]);
  const [status, setStatus] = useState("");
  const [focus, setFocus] = useState<Note | null>(null);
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
    enableLineSelection: true,
    enableGutterUtility: true,
    onLineSelectionStart: setSelection,
    onLineSelectionChange: setSelection,
    onPostRender: revealTarget,
    onGutterUtilityClick: useCallback((range: SelectedLineRange) => add(lineNote(range, diff)), [add, diff]),
  };

  function editor(note: Note) {
    return <div key={location(note)} className="flex items-start gap-2 border-y border-border bg-card p-2 font-sans text-xs text-foreground">
      <span className="pt-1 font-mono">{note.start ? location(note).slice(1) : "File"}</span>
      <textarea autoFocus={focus === note} rows={2} aria-label={`Comment on ${viewer.path}${location(note)}`}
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

export function ExportButtons({ output, composer, close, validate }: {
  output: string; composer?: PluginComposerApi; close: () => void; validate?: () => Promise<boolean>;
}) {
  const [copied, setCopied] = useState("");
  const [manual, setManual] = useState(false);
  async function copy() {
    if (validate && !await validate()) return;
    try {
      if (!await copyToClipboard({ text: output })) throw new Error("Copy failed.");
      setCopied(output);
    } catch {
      // Some browsers require a fresh gesture after an async file check.
      setManual(true);
    }
  }
  return <>
    {manual && <dialog ref={showDialog} aria-label="Copy notes manually"
      onClose={event => { event.stopPropagation(); setManual(false); }}
      className="m-auto w-[90vw] max-w-lg rounded-xl border border-border bg-background p-4 text-sm text-foreground shadow-xl backdrop:bg-black/50">
      <p>Clipboard unavailable. Select the notes and copy them manually.</p>
      <textarea readOnly autoFocus aria-label="Notes to copy" value={output} rows={8}
        onFocus={event => event.currentTarget.select()} className="my-3 w-full border border-border bg-card p-2 font-mono" />
      <button type="button" className={button} onClick={() => setManual(false)}>Done</button>
    </dialog>}
    <button type="button" className={button} disabled={!output} onClick={copy}>
      {output && copied === output ? "Copied" : "Copy to clipboard"}
    </button>
    <button type="button" className="cursor-pointer rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:cursor-default disabled:opacity-50 pointer-coarse:min-h-10"
      title={composer ? "Append to the draft without sending" : "Open this thread to use its composer"}
      disabled={!output || !composer} onClick={async () => {
        if (!composer) return;
        try {
          if (validate && !await validate()) return;
          composer.insert(output, { at: "end", block: true });
          close();
          composer.focus();
        } catch (error) {
          showErrorToast({ error, fallbackMessage: "Could not append notes to the composer" });
        }
      }}>Send to composer</button>
  </>;
}
