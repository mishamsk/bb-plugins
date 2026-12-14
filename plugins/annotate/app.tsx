import {
  definePluginApp,
  experimental_copyToClipboard as copyToClipboard,
  experimental_showErrorToast as showErrorToast,
  experimental_useCodeTheme as useCodeTheme,
  useComposer,
  useSdk,
  type PluginDiffRendererProps,
  type PluginFileOpenerProps,
  type PluginSourceCodeRendererProps,
} from "@get-bb/plugin-sdk/app";
import { getSingularPatch, type LineAnnotation, type SelectedLineRange } from "@pierre/diffs";
import { File, FileDiff } from "@pierre/diffs/react";
import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { formatNotes, lineNote, location, type Note } from "./annotations";

type Viewer = Omit<PluginSourceCodeRendererProps, "Original"> | PluginDiffRendererProps;

export default definePluginApp(app => {
  app.slots.experimental_sourceCodeRenderer({ id: "source", title: "Annotate", component: ViewerWithAnnotate });
  app.slots.experimental_diffRenderer({ id: "diff", title: "Annotate", component: ViewerWithAnnotate });
  app.slots.fileOpener({ id: "markdown", title: "Annotate", extensions: ["md", "markdown"], component: MarkdownOpener });
});

const button = "cursor-pointer rounded-md border border-border bg-card px-2 py-1 text-xs font-medium text-foreground hover:bg-state-hover disabled:cursor-default disabled:opacity-50";

// Markdown Preview bypasses the source renderer. Keep bb's preview (including
// its links and quote action) and load the Markdown source only on Annotate.
const InMarkdownOpener = createContext(false);

function MarkdownOpener({ path, source, experimental_lineRange: range, Original }: PluginFileOpenerProps) {
  const sdk = useSdk();
  async function read() {
    const { kind, projectId, environmentId, threadId, experimental_hostId: hostId } = source;
    if (kind === "workspace" && environmentId) {
      const project = projectId ?? (await sdk.environments.get({ environmentId })).projectId;
      return sdk.projects.fileContent({ projectId: project, environmentId, path });
    }
    if (kind === "workspace" && projectId) {
      return sdk.projects.fileContent(hostId ? { projectId, hostId, path } : { projectId, path });
    }
    if (kind === "host") return sdk.files.read({ hostId, path });
    if (kind === "thread-storage" && threadId) {
      const storage = await sdk.threads.storageLocation({ threadId });
      const rootPath = storage.storageRootPath;
      return sdk.files.read({ hostId: storage.hostId, rootPath, path: `${rootPath}/${path}` });
    }
    throw new Error("File location unavailable");
  }
  async function load(): Promise<Viewer> {
    const file = await read();
    if (file.contentEncoding !== "utf8") throw new Error("Expected a text file");
    return {
      path, content: file.content, overflow: "wrap",
      highlightedLines: range ? { start: range.startLineNumber, end: range.endLineNumber } : null,
    };
  }
  return <InMarkdownOpener.Provider value={true}>
    <div className="flex h-full min-h-0 flex-col">
      <AnnotateButton load={load} />
      <div className="min-h-0 flex-1 overflow-auto"><Original /></div>
    </div>
  </InMarkdownOpener.Provider>;
}

function ViewerWithAnnotate(viewer: PluginSourceCodeRendererProps | PluginDiffRendererProps) {
  const { Original } = viewer;
  const source = "content" in viewer;
  if (useContext(InMarkdownOpener) && source) return <Original />;
  // Pin the action below bb's file header when a chat link scrolls to a line.
  return <div className={source ? "flex h-full min-h-0 flex-col" : undefined}>
    <div className={source ? "sticky top-9 z-10 shrink-0 max-md:pointer-coarse:top-12" : undefined}>
      <AnnotateButton load={() => viewer} />
    </div>
    <Original />
  </div>;
}

function AnnotateButton({ load }: { load: () => Viewer | Promise<Viewer> }) {
  const [snapshot, setSnapshot] = useState<Viewer | null>(null);
  async function open() {
    try {
      setSnapshot(await load());
    } catch (error) {
      showErrorToast({ error, fallbackMessage: "Could not open file for annotation" });
    }
  }
  return <div className="flex shrink-0 justify-end bg-background px-2 py-1">
    <button type="button" className={button} onClick={open}>Annotate</button>
    {snapshot && <Review viewer={snapshot} close={() => setSnapshot(null)} />}
  </div>;
}

function showDialog(dialog: HTMLDialogElement | null) {
  dialog?.showModal();
}

function Review({ viewer, close }: { viewer: Viewer; close: () => void }) {
  const composer = useComposer();
  const theme = useCodeTheme();
  const [notes, setNotes] = useState<Note[]>([]);
  const target = "content" in viewer ? viewer.highlightedLines : null;
  const [selection, setSelection] = useState<SelectedLineRange | null>(target);
  const revealTarget = useCallback((node: HTMLElement, _instance: unknown, phase: string) => {
    if (target && phase === "mount") requestAnimationFrame(() => {
      node.shadowRoot?.querySelector(`[data-line="${target.start}"]`)?.scrollIntoView({ block: "center" });
    });
  }, [target]);
  const [status, setStatus] = useState("");
  const diff = useMemo(() => "patch" in viewer ? getSingularPatch(viewer.patch) : undefined, [viewer]);
  const output = formatNotes(viewer.path, notes);

  const add = useCallback((note: Note | null) => {
    setSelection(null);
    if (!note) {
      setStatus("Choose a range on one side of the diff.");
      return;
    }
    setStatus("");
    setNotes(current => {
      const existing = current.find(item => item.start === note.start && item.mark === note.mark);
      return existing
        ? current.map(item => item === existing ? { ...note, comment: item.comment } : item)
        : [...current, note];
    });
  }, []);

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
    return <div className="flex items-start gap-2 border-y border-border bg-card p-2 font-sans text-xs text-foreground">
      <span className="pt-1 font-mono">{note.start ? location(note).slice(1) : "File"}</span>
      <textarea autoFocus rows={2} aria-label={`Comment on ${viewer.path}${location(note)}`}
        className="min-w-0 flex-1 resize-y rounded-md border border-border bg-background p-2 text-sm"
        placeholder="Add a comment…" value={note.comment}
        onChange={event => {
          setStatus("");
          setNotes(notes.map(item => item === note ? { ...item, comment: event.target.value } : item));
        }} />
      <button type="button" className={button} onClick={() => {
        setStatus("");
        setNotes(notes.filter(item => item !== note));
      }}>Remove</button>
    </div>;
  }

  const lines = notes.filter(note => note.start > 0);
  const fileNote = notes.find(note => note.start === 0);
  const renderAnnotation = ({ metadata }: LineAnnotation<Note>) => editor(metadata);
  const props = { options, selectedLines: selection, renderAnnotation };
  return <dialog ref={showDialog} onClose={close} aria-label={`Annotate ${viewer.path}`}
    className="m-auto h-[90dvh] w-[94vw] max-w-6xl flex-col overflow-hidden rounded-xl border border-border bg-background p-0 text-foreground shadow-xl backdrop:bg-black/50 open:flex">
    <header className="flex flex-wrap items-center gap-2 border-b border-border p-3">
      <strong className="min-w-0 flex-1 truncate font-mono text-sm" title={viewer.path}>{viewer.path}</strong>
      {!fileNote && <button type="button" className={button}
        onClick={() => add({ start: 0, end: 0, mark: " ", comment: "" })}>Comment on file</button>}
      <button type="button" className={button} onClick={close}>Close</button>
    </header>
    {fileNote && editor(fileNote)}
    <div className="min-h-0 flex-1 overflow-auto">
      {"content" in viewer
        ? <File {...props} file={{ name: viewer.path, contents: viewer.content }}
            lineAnnotations={lines.map(metadata => ({ lineNumber: metadata.end, metadata }))} />
        : diff && <FileDiff {...props} fileDiff={diff} options={{ ...options, diffStyle: viewer.view }}
            lineAnnotations={lines.map(metadata => ({
              lineNumber: metadata.end, side: metadata.mark === "-" ? "deletions" : "additions", metadata,
            }))} />}
    </div>
    <footer className="flex flex-wrap items-center gap-2 border-t border-border p-3">
      <span role="status" className="flex-1 text-xs text-muted-foreground">
        {status || "Click or drag + in the gutter to comment. Closing clears your notes."}
      </span>
      <button type="button" className={button} disabled={!output}
        onClick={async () => setStatus(await copyToClipboard({ text: output }) ? "Copied." : "Copy failed.")}>
        Copy to clipboard
      </button>
      <button type="button" className="cursor-pointer rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:cursor-default disabled:opacity-50"
        disabled={!output || composer.scope.kind !== "thread"} onClick={() => {
          composer.insert(output, { at: "end", block: true });
          close();
          composer.focus();
        }}>Send to composer</button>
    </footer>
  </dialog>;
}
