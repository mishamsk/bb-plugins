import {
  useSdk, type ExperimentalLiveFileTarget, type PluginBrowserBbSdk, type PluginFileOpenerProps,
} from "@get-bb/plugin-sdk/app";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { button, fileKey, FileReview, Message, readFile, Warning } from "bb-annotation";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

// The file types that bb's own preview renders instead of showing their text.
const rendered = /\.(?:md|markdown|html?|csv)$/i;
// SVG is the one image format that would also open as text.
const image = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i;
const digest = (text: string) => bytesToHex(sha256(utf8ToBytes(text)));

/** bb names no host for a file on the thread's own machine. */
async function locate(sdk: PluginBrowserBbSdk, path: string, source: PluginFileOpenerProps["source"]): Promise<ExperimentalLiveFileTarget> {
  const { kind, environmentId, threadId, experimental_hostId: hostId } = source;
  if (kind === "thread-storage" && threadId) return { kind, threadId, path };
  if (kind === "workspace" && environmentId) return { kind, environmentId, path };
  if (kind === "host" && hostId) return { kind, hostId, path };
  if (kind === "host" && environmentId) return { kind, hostId: (await sdk.environments.get({ environmentId })).hostId, path };
  throw new Error("File location unavailable");
}

// bb can show another file in an open viewer. Each file starts in its own view.
export function FileViewer(props: PluginFileOpenerProps) {
  return <Viewer key={JSON.stringify([props.source, props.path])} {...props} />;
}

function Viewer({ path, source, experimental_lineRange: range = null, Original }: PluginFileOpenerProps) {
  const canRender = rendered.test(path);
  const [view, setView] = useState({ range, preview: canRender && !range });
  // Lines are in the source, so a request for them leaves the preview.
  if (view.range !== range) setView({ range, preview: view.preview && !range });
  const [lineNumbers, setLineNumbers] = useState(true);
  const [generation, refresh] = useState(0);
  const lines = useMemo(() => range && { start: range.startLineNumber, end: range.endLineNumber }, [range]);

  const original = <div className="min-h-0 flex-1 overflow-auto"><Original /></div>;
  const mode = canRender && <div role="group" aria-label="View" className="flex gap-1">
    {[true, false].map(preview => <button key={String(preview)} type="button" aria-pressed={view.preview === preview}
      className={button + " aria-pressed:bg-primary aria-pressed:text-primary-foreground"}
      onClick={() => setView({ range, preview })}>{preview ? "Preview" : "Source"}</button>)}
  </div>;
  return <div className="flex h-full min-h-0 flex-col">
    {image.test(path) ? original : view.preview ? <>
      <div className="flex justify-end border-b border-border px-3 py-2">{mode}</div>
      {original}
    </> : <TextFile path={path} source={source} generation={generation}
      reload={() => refresh(n => n + 1)} highlightedLines={lines} lineNumbers={lineNumbers} fallback={<>
        {mode && <div className="flex justify-end border-b border-border px-3 py-2">{mode}</div>}
        {original}
      </>} actions={<>
        <label className="flex cursor-pointer items-center gap-1 text-xs">
          <input type="checkbox" checked={lineNumbers} onChange={event => setLineNumbers(event.target.checked)} />
          Line numbers
        </label>
        <button type="button" className={button} onClick={() => refresh(n => n + 1)}>Refresh</button>
        {mode}
      </>} />}
  </div>;
}

function TextFile({ path, source, generation, reload, fallback, ...view }: Pick<PluginFileOpenerProps, "path" | "source"> & {
  generation: number; reload: () => void; fallback: ReactNode; actions: ReactNode;
  highlightedLines: { start: number; end: number } | null; lineNumbers: boolean;
}) {
  const sdk = useSdk();
  const [target, setTarget] = useState<ExperimentalLiveFileTarget | null>();
  useEffect(() => {
    let current = true;
    locate(sdk, path, source).catch(() => null).then(target => { if (current) setTarget(target); });
    return () => { current = false; };
  }, [sdk, path, source, generation]);
  const load = useCallback((signal: AbortSignal) => readFile(sdk, target!, signal), [sdk, target]);

  if (target === undefined) return <Message>Loading {path}…</Message>;
  if (!target) return <>
    <Warning retry={reload}>Comments are unavailable. bb could not find this file’s machine.</Warning>
    {fallback}
  </>;
  return <FileReview {...view} threadId={source.threadId ?? undefined} environmentId={source.environmentId ?? ""}
    id={digest(fileKey(target))} label={source.kind === "thread-storage" ? `Thread storage/${path}` : path}
    load={load} digest={digest} reload={reload} fallback={fallback} close={() => {}} />;
}
