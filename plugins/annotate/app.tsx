import {
  definePluginApp,
  experimental_THREAD_ACTION_GROUPS as groups,
  experimental_showErrorToast as showErrorToast,
  useComposer,
  useSdk,
  type PluginDiffRendererProps,
  type PluginFileOpenerProps,
  type PluginSourceCodeRendererProps,
} from "@get-bb/plugin-sdk/app";
import { createContext, useContext, useState } from "react";
import { formatNotes, type Note } from "./annotations";
import { button, Editor, ExportButtons, showDialog, type Viewer } from "./editor";
import { ChangesOverlay, openChanges } from "./changes";

export default definePluginApp(app => {
  app.slots.experimental_sourceCodeRenderer({ id: "source", title: "Annotate", component: ViewerWithAnnotate });
  app.slots.experimental_diffRenderer({ id: "diff", title: "Annotate", component: ViewerWithAnnotate });
  app.slots.fileOpener({ id: "markdown", title: "Annotate", extensions: ["md", "markdown"], component: MarkdownOpener });
  app.slots.experimental_threadAction({
    id: "annotate-changes", title: "Annotate changes", icon: "MessageSquare",
    group: groups.open, placement: "header",
    item: ({ thread }) => {
      const environmentId = thread.environment?.id;
      return environmentId ? {
        label: "Annotate changes", icon: "MessageSquare",
        run: () => openChanges({ threadId: thread.id, environmentId }),
      } : null;
    },
  });
  app.slots.experimental_appOverlay({ id: "changes", component: ChangesOverlay });
});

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
      <AnnotateButton load={() => viewer} diff={source ? undefined : viewer} />
    </div>
    <Original />
  </div>;
}

function ChangesButton({ path, patch }: Pick<PluginDiffRendererProps, "path" | "patch">) {
  // In a split view the panel's composer identifies its owner. The focused
  // route can belong to another thread. The renderer supplies no Git target.
  const { scope } = useComposer();
  if (scope.kind !== "thread" || !scope.environmentId) return null;
  const { threadId, environmentId } = scope;
  return <button type="button" className={button} title="Review this thread’s changes with saved notes"
    onClick={() => openChanges({ threadId, environmentId, source: { path, patch } })}>Annotate changes</button>;
}

function AnnotateButton({ load, diff }: { load: () => Viewer | Promise<Viewer>; diff?: PluginDiffRendererProps }) {
  const [snapshot, setSnapshot] = useState<Viewer | null>(null);
  async function open() {
    try {
      setSnapshot(await load());
    } catch (error) {
      showErrorToast({ error, fallbackMessage: "Could not open file for annotation" });
    }
  }
  return <div className="flex shrink-0 flex-wrap justify-end gap-1 bg-background px-2 py-1">
    <button type="button" className={button} title="Annotate this file until the dialog closes" onClick={open}>Annotate</button>
    {diff && <ChangesButton path={diff.path} patch={diff.patch} />}
    {snapshot && <Review viewer={snapshot} close={() => setSnapshot(null)} />}
  </div>;
}

function Review({ viewer, close }: { viewer: Viewer; close: () => void }) {
  const composer = useComposer();
  const [notes, setNotes] = useState<Note[]>([]);
  return <dialog ref={showDialog} onClose={close} aria-label={`Annotate ${viewer.path}`}
    className="m-auto h-[90dvh] w-[94vw] max-w-6xl flex-col overflow-hidden rounded-xl border border-border bg-background p-0 text-foreground shadow-xl backdrop:bg-black/50 open:flex">
    <Editor viewer={viewer} notes={notes} setNotes={setNotes}
      actions={<button type="button" className={button} onClick={close}>Close</button>} />
    <footer className="flex flex-wrap items-center gap-2 border-t border-border p-3">
      <span className="flex-1 text-xs text-muted-foreground">
        Click or drag + in the gutter to comment. Closing clears your notes.
      </span>
      <ExportButtons output={formatNotes(viewer.path, notes)} close={close}
        composer={composer.scope.kind === "thread" ? composer : undefined} />
    </footer>
  </dialog>;
}
