import { useSdk } from "@get-bb/plugin-sdk/app";
import * as Pierre from "@pierre/trees/react";
import { button, FileReview, Message, type Context } from "bb-annotation";
import { FileBrowser, FileTreeProvider, isCurrentExtraFile } from "bb-file-tree";
import { useCallback, useState } from "react";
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
        {checkout && <FileBrowser checkout={checkout} selected={selected?.kind === "checkout" ? selected : null} onRefresh={reload}
          onSelect={target => open(target, target.path)} />}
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
      <CheckedFile key={generation} {...context} {...selection} checkout={checkout} close={close} reload={reload} />
    </section> : <div className="m-auto max-md:hidden"><Message>Choose a text file to annotate.</Message></div>}
  </div>;
}

function CheckedFile({ environmentId, checkout, target, label, ...props }: Context & Selection & {
  checkout?: Checkout; close: () => void; reload: () => void;
}) {
  const sdk = useSdk();
  const [id] = useState(() => fileId(target));
  const load = useCallback(async (signal: AbortSignal) => {
    if (target.kind === "host" && !await isCurrentExtraFile(sdk, environmentId, target, signal)) {
      return { error: "Could not confirm this file in the current folders. Refresh and select it again." };
    }
    signal.throwIfAborted();
    return readSource(sdk, target, signal);
  }, [sdk, environmentId, target]);
  return <FileReview {...props} environmentId={environmentId} id={id} label={label} load={load} digest={digest}
    context={checkout ? `${checkout.project} · ${checkout.label} · ${label}` : label} />;
}
