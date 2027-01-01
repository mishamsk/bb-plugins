import { useRpc } from "@get-bb/plugin-sdk/app";
import { newRequestId } from "bb-kata-decision-card/store.ts";
import { useSyncExternalStore } from "react";
import type { CloseKind, Item, rpcContract, Writer, WriteResult } from "../contract.ts";
import { currentWriteResult } from "./current.ts";
import { ErrorBanner } from "./primitives.tsx";

const CLOSES: [CloseKind, string][] = [["not-doing", "Close as not doing"], ["duplicate", "Close as duplicate"], ["already-done", "Close as already done"]];
const TITLES: Record<WriteResult["status"], string> = { ok: "Closed", conflict: "Item changed", partial: "Partly written", unknown: "Outcome unknown", error: "Not closed" };

/** Each item's close in flight or its result. Kept outside the component, so it still shows after you look at another item. */
const closes = new Map<string, "busy" | WriteResult>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const record = (ref: string, state: "busy" | WriteResult) => { closes.set(ref, state); for (const listener of listeners) listener(); };

/** The three one-click closes of an open item, and how the last one went. */
export function CloseActions({ item, writer, writesOff }: { item: Item; writer: Writer | null; writesOff: string | null }) {
  const rpc = useRpc<typeof rpcContract>();
  const state = useSyncExternalStore(subscribe, () => closes.get(item.ref));
  const open = item.status !== "closed";
  // Only while it still says something about the item: a failure on an open one, a close on a closed one.
  const result = state === undefined || state === "busy" || (state.status === "ok") === open ? null : state;
  const { ref, revision } = item;
  const close = async (as: CloseKind) => {
    if (!writer || revision === null || closes.get(ref) === "busy") return;
    record(ref, "busy");
    record(ref, await rpc.call("close", { ref, as, requestId: newRequestId(), revision, scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey })
      .then(currentWriteResult, (error: unknown): WriteResult => ({
        status: "unknown", step: null, posted: "no", fresh: null,
        message: `The page got no answer (${error instanceof Error ? error.message : String(error)}), so whether the item was closed is not known. Reload to check.`,
      })));
  };
  return <div className="px-5 pb-4 empty:hidden">
    {open && writer && revision !== null ? <div className="flex flex-wrap gap-2">
      {CLOSES.map(([as, label]) => <button key={as} type="button" disabled={state === "busy"} onClick={() => { void close(as); }}
        className="rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">{label}</button>)}
    </div> : open && writesOff ? <p className="text-xs text-warning-text">{writesOff}</p> : null}
    {result && (open || result.wroteAs) ? <div className={open ? "mt-2" : undefined}>
      <ErrorBanner tone={result.status === "error" || result.status === "conflict" ? "critical" : "warning"} title={TITLES[result.status]}>{result.message}</ErrorBanner>
    </div> : result ? <p role="status" className="text-xs text-success">{result.message}</p> : null}
  </div>;
}
