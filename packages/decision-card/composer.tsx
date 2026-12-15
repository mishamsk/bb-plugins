import { useEffect, useId, useRef, useState } from "react";
import { cx } from "./glyphs.tsx";
import { DraftBlock } from "./panel.tsx";
import { useWriteEntry } from "./react.ts";
import { sendBlock, writes } from "./store.ts";
import { targetChange, targetOf, type Target } from "./target.ts";
import type { CardItem, Writer, WriteResult } from "./types.ts";

type Comment = Pick<Writer, "scope" | "actor" | "attentionKey"> & { ref: string; body: string; requestId: string };
export type TaskActions = {
  comment: (input: Comment) => Promise<WriteResult>;
  resolve: (input: Comment & { revision: number; attention: string; message: string | null }) => Promise<WriteResult>;
};

/**
 * Answer an item that needs attention. Everything shown and sent comes from one detail read: the
 * item and its writer (scope, actor, attention keys). Comment posts as that actor. Resolve first
 * lists exactly what it will write and then acts on exactly that; when a newer read differs, the
 * confirmation closes and says why. The draft lives in the write store, bound to the scope it was
 * started under, so it survives switching items and a retry reuses its request id.
 */
export function Composer({ item, writer, actions }: { item: CardItem; writer: Writer; actions: TaskActions }) {
  const { draft, busy } = useWriteEntry(item.ref);
  const [confirming, setConfirming] = useState<Target | null>(null);
  const [closedWhy, setClosedWhy] = useState<string | null>(null);
  const fieldId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { setConfirming(null); setClosedWhy(null); }, [item.ref]);
  const current = targetOf(writer, item);
  const changed = confirming && busy !== "resolve" ? targetChange(confirming, current, writer.issue) : null;
  useEffect(() => { if (changed) { setConfirming(null); setClosedWhy(changed); } }, [changed]);
  const open = changed ? null : confirming;
  const block = sendBlock(draft, writer.scope);
  const ready = draft.body.trim().length > 0 && busy === null && block === null;
  const shown = { scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey };

  const comment = () => {
    setClosedWhy(null);
    void writes.send(item.ref, "comment", shown.scope, ({ body, requestId }) => actions.comment({ ref: item.ref, body, requestId, ...shown }));
  };
  /** Acts on the confirmation's own values, which are what it showed. */
  const resolve = (target: Target) => {
    void writes.send(item.ref, "resolve", target.scope, ({ body, requestId }) => actions.resolve({
      ref: item.ref, body, requestId, scope: target.scope, actor: target.actor, attentionKey: target.attentionKey,
      revision: target.revision ?? 0, attention: target.attention!, message: target.message,
    })).finally(() => setConfirming(null));
  };
  const button = "rounded-md px-3 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return <div className="mt-3 space-y-2">
    <label htmlFor={fieldId} className="flex items-center justify-between text-xs text-muted-foreground">
      <span>Reply</span><span>Post as <code className="rounded bg-surface-recessed px-1 font-mono text-[11px] text-foreground">{writer.actor}</code>{writer.actorFrom === "token" ? " (the Kata token's identity)" : null}</span>
    </label>
    <textarea ref={field} id={fieldId} value={draft.body} onChange={event => { writes.edit(item.ref, event.target.value, writer.scope); setConfirming(null); }} rows={3} maxLength={20_000}
      placeholder="What should happen next?" disabled={busy !== null}
      className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60" />
    <DraftBlock itemRef={item.ref} writer={writer} draft={draft} busy={busy} />
    {closedWhy && !open ? <p className="text-[11px] text-warning-text" role="status">{closedWhy}</p> : null}
    {open ? <div className="rounded-lg border border-border bg-surface-recessed p-3 text-xs" role="group" aria-label="Confirm resolve">
      <p className="mb-2 font-medium text-foreground">Resolve writes this to Kata:</p>
      <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
        <li>A comment on <code className="font-mono text-foreground">{item.ref}</code> as <code className="font-mono text-foreground">{open.actor}</code>.</li>
        <li>Clear <code className="font-mono text-foreground">{open.attentionKey}</code> (now <code className="font-mono text-foreground">{open.attention}</code>), only if the item is still at revision {open.revision ?? "?"}.</li>
        {open.attentionMessageKey ? <li>Clear <code className="font-mono text-foreground">{open.attentionMessageKey}</code>, if it is set, only if it still holds the value read.</li> : null}
      </ol>
      <p className="mt-2 text-muted-foreground">If the item changed since you opened it, nothing is cleared.</p>
      <div className="mt-3 flex gap-2">
        <button type="button" onClick={() => resolve(open)} disabled={!ready}
          className={cx(button, "bg-primary font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50")}>
          {busy === "resolve" ? "Resolving…" : "Resolve"}
        </button>
        <button type="button" autoFocus onClick={() => { setConfirming(null); field.current?.focus(); }} className={cx(button, "text-muted-foreground hover:bg-surface-raised hover:text-foreground")}>Cancel</button>
      </div>
    </div> : <div className="flex flex-wrap gap-2">
      <button type="button" onClick={comment} disabled={!ready}
        className={cx(button, "border border-border bg-card font-medium text-foreground hover:bg-surface-raised disabled:opacity-50")}>
        {busy === "comment" ? "Posting…" : "Comment"}
      </button>
      <button type="button" onClick={() => { setClosedWhy(null); setConfirming(current); }} disabled={!ready}
        className={cx(button, "bg-primary font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50")}>
        Resolve…
      </button>
    </div>}
  </div>;
}
