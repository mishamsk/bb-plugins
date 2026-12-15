import { experimental_useRpcQuery as useRpcQuery, UrlLink, useRpc } from "@get-bb/plugin-sdk/app";
import { annotateTarget, CardSection as Section, CardText, DecisionPanel, DraftBlock, WriteOutcome } from "bb-kata-decision-card/panel.tsx";
import type { ReplyCall } from "bb-kata-decision-card/types.ts";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { rpcContract, type Item, type Writer } from "../contract.ts";
import { currentDetail, currentWriteResult } from "./current.ts";
import { ago, cx } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { ErrorBanner, IconButton, SkeletonRows } from "./primitives.tsx";
import { sendBlock, targetChange, targetOf, unavailableReply, writes, useWriteEntry, type Target } from "./draft.ts";
import { AttentionBadge, PriorityMark } from "./rows.tsx";

/** The card's Reply, through this plugin's own reply RPC; the answer is checked for shape like the reads. */
function useReplyCall(): ReplyCall {
  const rpc = useRpc<typeof rpcContract>();
  return useCallback(async input => {
    const status = await rpc.call("replyStatus", {}).catch(() => null);
    if (!input.binding || status?.directReply !== true) return unavailableReply();
    if (!status.reply) return { status: "error", posted: "no", step: "preflight", fresh: null, message: "Reply is disabled in Tasks. Nothing was sent." } as const;
    return currentWriteResult(await rpc.call("reply", input));
  }, [rpc]);
}

/**
 * Answer an item that needs attention. Everything shown and sent comes from one detail read: the
 * item and its writer (scope, actor, attention keys). Comment posts as that actor. Resolve first
 * lists exactly what it will write and then acts on exactly that; when a newer read differs, the
 * confirmation closes and says why. The draft lives in the write store, bound to the scope it was
 * started under, so it survives switching items and a retry reuses its request id.
 */
function Composer({ item, writer }: { item: Item; writer: Writer }) {
  const rpc = useRpc<typeof rpcContract>();
  const { draft, busy } = useWriteEntry(item.ref);
  const [confirming, setConfirming] = useState<Target | null>(null);
  const [closedWhy, setClosedWhy] = useState<string | null>(null);
  const fieldId = useId();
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
    void writes.send(item.ref, "comment", shown.scope, ({ body, requestId }) => rpc.call("comment", { ref: item.ref, body, requestId, ...shown }));
  };
  /** Acts on the confirmation's own values, which are what it showed. */
  const resolve = (target: Target) => {
    void writes.send(item.ref, "resolve", target.scope, ({ body, requestId }) => rpc.call("resolve", {
      ref: item.ref, body, requestId, scope: target.scope, actor: target.actor, attentionKey: target.attentionKey,
      revision: target.revision ?? 0, attention: target.attention!, message: target.message,
    })).finally(() => setConfirming(null));
  };
  const button = "rounded-md px-3 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return <div className="mt-3 space-y-2">
    <label htmlFor={fieldId} className="flex items-center justify-between text-xs text-muted-foreground">
      <span>Reply</span><span>Post as <code className="rounded bg-surface-recessed px-1 font-mono text-[11px] text-foreground">{writer.actor}</code>{writer.actorFrom === "token" ? " (the Kata token's identity)" : null}</span>
    </label>
    <textarea id={fieldId} value={draft.body} onChange={event => { writes.edit(item.ref, event.target.value, writer.scope); setConfirming(null); }} rows={3} maxLength={20_000}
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
        <button type="button" onClick={() => setConfirming(null)} className={cx(button, "text-muted-foreground hover:bg-surface-raised hover:text-foreground")}>Cancel</button>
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

/** One item: header, attention with the composer, body, comments, links and recent activity. */
export function DetailPane({ itemRef, onClose, onOpen, now }: {
  itemRef: string; onClose: () => void; onOpen: (ref: string) => void; now: number;
}) {
  const query = useRpcQuery({ contract: rpcContract, method: "detail", input: { ref: itemRef, refresh: false } });
  const detail = useMemo(() => currentDetail(query.data), [query.data]);
  // A copy an older build of the plugin read: read it again rather than render it.
  const outdated = query.data !== undefined && detail === undefined;
  useEffect(() => { if (outdated) void query.refetch(); }, [outdated]);
  const item = detail?.item ?? null;
  const reply = useReplyCall();
  return <article className="flex h-full min-h-0 flex-col" aria-label={`Item ${itemRef}`}>
    <header className="flex items-start gap-2 border-b border-border px-5 py-3">
      <button type="button" onClick={onClose} className="-ml-2 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring @min-[900px]/page:hidden">
        <Glyph name="back" className="size-3.5" />Back
      </button>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
          {itemRef}{item ? <span>· {item.status}</span> : null}
          {detail?.state === "stale" ? <span className="text-warning-text">· stale</span> : null}
        </p>
        <h2 className="mt-0.5 text-base font-semibold leading-snug text-foreground wrap-anywhere">{item?.title ?? (query.isLoading ? "Loading…" : itemRef)}</h2>
      </div>
      {item?.url ? <UrlLink href={item.url} title="Opens this item in Kata's own web UI, in your browser" className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-raised hover:text-foreground">
        Kata web UI<Glyph name="external" className="size-3" />
      </UrlLink> : null}
      <span className="hidden @min-[900px]/page:inline-flex"><IconButton icon="close" label="Close (Esc)" onClick={onClose} /></span>
    </header>
    {/* The detail is the wide side of the split: its text keeps a readable measure. */}
    <div className="min-h-0 flex-1 overflow-y-auto"><div className="max-w-4xl">
      {query.error && !detail ? <div className="p-5"><ErrorBanner title="The item could not be loaded">{query.error.message}</ErrorBanner></div>
        : !detail && outdated && !query.isFetching ? <div className="p-5"><ErrorBanner title="This item's data does not match this version of the page">
          Retry, or reload bb if it stays like this.
          <button type="button" onClick={() => { void query.refetch(); }} className="mt-2 block rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-raised">Retry</button>
        </ErrorBanner></div>
        : !detail ? <SkeletonRows rows={6} /> : null}
      {detail?.state === "error" ? <div className="p-5"><ErrorBanner title="Kata could not be read">{detail.error?.message}</ErrorBanner></div> : null}
      {item ? <>
        <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 px-5 py-4 text-xs">
          <dt className="text-muted-foreground">Priority</dt><dd><PriorityMark priority={item.priority} /></dd>
          <dt className="text-muted-foreground">Owner</dt><dd className="text-foreground">{item.owner ?? "—"}</dd>
          <dt className="text-muted-foreground">Project</dt><dd className="font-mono text-foreground">{item.project}</dd>
          {item.parent ? <><dt className="text-muted-foreground">Parent</dt><dd><RefButton refText={item.parent.ref} title={item.parent.title} onOpen={onOpen} /></dd></> : null}
          {item.initiative && item.initiative.ref !== item.parent?.ref ? <><dt className="text-muted-foreground">Initiative</dt><dd><RefButton refText={item.initiative.ref} title={item.initiative.title} onOpen={onOpen} /></dd></> : null}
          {item.labels.length > 0 ? <><dt className="text-muted-foreground">Labels</dt><dd className="flex flex-wrap gap-1">{item.labels.map(label => <span key={label} className="rounded-full border border-border px-1.5 text-[10.5px] text-muted-foreground">{label}</span>)}</dd></> : null}
          <dt className="text-muted-foreground">Updated</dt><dd className="text-foreground" title={item.updatedAt ?? undefined}>{ago(item.updatedAt, now)}</dd>
          {item.close ? <><dt className="text-muted-foreground">Closed</dt><dd className="text-foreground">{item.close.reason ?? "closed"}{item.close.actor ? ` by ${item.close.actor}` : ""}{item.close.evidence.length ? ` · ${item.close.evidence.join(", ")}` : ""}{item.close.message ? <span className="mt-0.5 block text-muted-foreground">{item.close.message}</span> : null}</dd></> : null}
        </dl>
        <WriteOutcome itemRef={item.ref} />
        {detail?.decision ? <DecisionPanel item={item} decision={detail.decision} writer={item.status !== "closed" ? detail.writer : null} writesOff={detail.writesOff} reply={reply} description={detail.body} />
          : item.attention ? <section className="mx-5 mb-4 rounded-xl border border-destructive/40 bg-surface-destructive/60 p-4">
          <div className="flex flex-wrap items-center gap-2"><AttentionBadge value={item.attention} /><span className="text-[11px] text-muted-foreground">revision {item.revision ?? "?"}</span></div>
          <p className="mt-2 text-sm font-medium leading-snug text-foreground">{item.attentionMessage ?? "Flagged without a message."}</p>
          {detail?.writer && item.status !== "closed" ? <Composer item={item} writer={detail.writer} />
            : detail?.writesOff ? <p className="mt-2 text-xs text-warning-text">{detail.writesOff}</p>
            : <p className="mt-2 text-xs text-muted-foreground">Read-only: set <code className="font-mono">writeActor</code> to answer from here.</p>}
        </section> : null}
        {item.blockedBy.length > 0 ? <Section title="Blocked by">
          <ul className="space-y-1">{item.blockedBy.map(peer => <li key={peer.ref}><RefButton refText={peer.ref} title={peer.title} onOpen={onOpen} /></li>)}</ul>
        </Section> : null}
        <CardText body={detail?.body ?? null} comments={detail?.comments ?? []} commentsTruncated={detail?.commentsTruncated ?? false} ago={at => ago(at, now)}
          annotate={detail ? annotateTarget(item, detail.decision, item.status !== "closed" ? detail.writer : null) : null} />
        {detail && detail.links.length > 0 ? <Section title="Links">
          <ul className="space-y-1">{detail.links.map(link => <li key={`${link.type}:${link.direction}:${link.ref}`} className="flex items-baseline gap-2 text-xs">
            <span className="w-20 shrink-0 text-muted-foreground">{linkLabel(link.type, link.direction)}</span>
            <RefButton refText={link.ref} title={link.title} onOpen={onOpen} closed={link.status === "closed"} />
          </li>)}</ul>
        </Section> : null}
        <Section title={`Activity · last ${detail?.activityDays ?? 7} days`}>
          {detail?.activityError ? <p className="text-xs text-warning-text">Activity could not be read: {detail.activityError}</p>
            : detail && detail.activity.length > 0 ? <ul className="space-y-1.5">{detail.activity.map(entry => <li key={entry.actor} className="text-xs">
              <span className="font-medium text-foreground">{entry.actor}</span>{" "}
              <span className="font-mono text-[11px] text-muted-foreground">{entry.actions.join(" · ")}</span>
            </li>)}</ul> : <p className="text-xs text-muted-foreground">No activity in this window.</p>}
        </Section>
      </> : null}
    </div></div>
  </article>;
}

function linkLabel(type: string, direction: "out" | "in") {
  if (type === "parent") return direction === "out" ? "Parent" : "Child";
  if (type === "blocks") return direction === "out" ? "Blocks" : "Blocked by";
  return type;
}

function RefButton({ refText, title, onOpen, closed }: { refText: string; title: string | null; onOpen: (ref: string) => void; closed?: boolean }) {
  return <button type="button" onClick={() => onOpen(refText)} className="inline-flex min-w-0 max-w-full items-baseline gap-1.5 text-left text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{refText}</span>
    {title ? <span className={cx("truncate text-foreground", closed && "line-through opacity-70")}>{title}</span> : closed ? <span className="text-muted-foreground">(closed)</span> : null}
  </button>;
}
