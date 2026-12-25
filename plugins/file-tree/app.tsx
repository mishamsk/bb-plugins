import {
  definePluginApp, useBbNavigate,
  type ExperimentalLiveFileTarget, type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import * as Pierre from "@pierre/trees/react";
import { FileBrowser, FileTreeProvider } from "bb-file-tree";
import { useState } from "react";

export default definePluginApp(app => {
  app.slots.experimental_tab({
    context: { kind: "thread" }, availability: "fixed", layout: "flush",
    id: "files", title: "Files", icon: "FolderOpen", component: FilesTab,
  });
});

function FilesTab({ threadId, environment }: ExperimentalThreadTabProps) {
  const environmentId = environment?.id ?? null;
  return <FileTreeProvider value={Pierre}>
    <Files key={JSON.stringify([threadId, environmentId])} threadId={threadId} environmentId={environmentId} />
  </FileTreeProvider>;
}

function Files({ threadId, environmentId }: { threadId: string; environmentId: string | null }) {
  const navigate = useBbNavigate();
  const [selected, setSelected] = useState<ExperimentalLiveFileTarget>();
  const [failed, setFailed] = useState(false);

  function open(target: ExperimentalLiveFileTarget) {
    const opened = navigate.experimental_openFilePreview({ target, location: null });
    if (opened) setSelected(target);
    setFailed(!opened);
  }

  return <div className="flex h-full min-h-0 flex-col">
    {failed && <p role="alert" className="p-3 text-xs text-destructive">
      bb could not open this file. Refresh the list and try again.
    </p>}
    <FileBrowser threadId={threadId} environmentId={environmentId} selected={selected}
      onSelect={open} onRefresh={() => setFailed(false)} />
  </div>;
}
