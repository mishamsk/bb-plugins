import { experimental_useRpcQuery as useRpcQuery, UrlLink, useRpc } from "@get-bb/plugin-sdk/app";
import { annotateTarget, CardSection as Section, CardText, DecisionPanel, WriteOutcome } from "bb-kata-decision-card/panel.tsx";
import type { ReplyCall } from "bb-kata-decision-card/types.ts";
import { useCallback, useEffect, useMemo } from "react";
import { rpcContract } from "../contract.ts";
import { CloseActions } from "./close.tsx";
import { currentDetail, currentWriteResult } from "./current.ts";
import { ago, cx } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { CopyButton, CopyRef, ErrorBanner, IconButton, SkeletonRows } from "./primitives.tsx";
import { Composer } from "bb-kata-decision-card/composer.tsx";
import { WebText } from "bb-kata-decision-card/web-text.tsx";
import { unavailableReply } from "./draft.ts";
import { NamesProvider, ThreadName } from "./names.tsx";
import { AttentionBadge, PriorityMark } from "./rows.tsx";
import { detailInput } from "./state.ts";

/** The card's Reply and Finish, through this plugin's own reply RPC; the answer is checked for shape like the reads. */
function useReplyCall(): ReplyCall {
  const rpc = useRpc<typeof rpcContract>();
  return useCallback(async input => {
    const status = await rpc.call("replyStatus", {}).catch(() => null);
    if (!input.uid || status?.directReply !== true) return unavailableReply();
    if (!status.reply) return { status: "error", posted: "no", step: "preflight", fresh: null, message: "Reply is disabled in Tasks. Nothing was sent." } as const;
    return currentWriteResult(await rpc.call("reply", { ...input, uid: input.uid }));
  }, [rpc]);
}

/** One item: header, attention with the composer, body, comments, links and recent activity. */
export function DetailPane({ itemRef, uid, onClose, onOpen, now }: {
  itemRef: string; uid: string | null; onClose: () => void; onOpen: (ref: string, uid?: string | null) => void; now: number;
}) {
  const query = useRpcQuery({ contract: rpcContract, method: "detail", input: detailInput(itemRef, uid) });
  const detail = useMemo(() => currentDetail(query.data), [query.data]);
  // A copy an older build of the plugin read: read it again rather than render it.
  const outdated = query.data !== undefined && detail === undefined;
  useEffect(() => { if (outdated) void query.refetch(); }, [outdated]);
  const item = detail?.item ?? null;
  const reply = useReplyCall();
  const rpc = useRpc<typeof rpcContract>();
  const person = (id: string) => <ThreadName id={id} />;
  return <NamesProvider names={detail?.threadNames}><article className="flex h-full min-h-0 flex-col" aria-label={`Item ${itemRef}`}>
    <header className="flex items-start gap-2 border-b border-border px-5 py-3">
      <button type="button" onClick={onClose} className="-ml-2 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-surface-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring @min-[900px]/page:hidden">
        <Glyph name="back" className="size-3.5" />Back
      </button>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
          <CopyRef refText={itemRef} />{item ? <span>· {item.status}</span> : null}
          {detail?.state === "stale" ? <span className="text-warning-text">· stale</span> : null}
        </p>
        <h2 className="mt-0.5 text-base font-semibold leading-snug text-foreground wrap-anywhere"><WebText text={item?.title ?? (query.isLoading ? "Loading…" : itemRef)} /></h2>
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
      {detail?.missing ? <div className="p-5"><ErrorBanner title="This card is not here">
        {detail.error?.message} Nothing else is shown in its place.
        {detail.missing.movedTo ? <button type="button" onClick={() => onOpen(detail.missing!.movedTo!, uid)} className="mt-2 block rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-raised">Open it at {detail.missing.movedTo}</button> : null}
      </ErrorBanner></div>
        : detail?.state === "error" ? <div className="p-5"><ErrorBanner title="Kata could not be read">{detail.error?.message}</ErrorBanner></div> : null}
      {item ? <>
        <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 px-5 py-4 text-xs">
          <dt className="text-muted-foreground">Priority</dt><dd><PriorityMark priority={item.priority} /></dd>
          <dt className="text-muted-foreground">Owner</dt><dd className="min-w-0 text-foreground">{item.owner ? <ThreadName id={item.owner} /> : "—"}</dd>
          <dt className="text-muted-foreground">Project</dt><dd className="font-mono text-foreground">{item.project}</dd>
          {item.parent ? <><dt className="text-muted-foreground">Parent</dt><dd><RefButton refText={item.parent.ref} title={item.parent.title} onOpen={onOpen} /></dd></> : null}
          {item.initiative && item.initiative.ref !== item.parent?.ref ? <><dt className="text-muted-foreground">Initiative</dt><dd><RefButton refText={item.initiative.ref} title={item.initiative.title} onOpen={onOpen} />{item.initiative.stage ? <span className="ml-1.5 text-muted-foreground">· {item.initiative.stage}</span> : null}</dd></> : null}
          {item.labels.length > 0 ? <><dt className="text-muted-foreground">Labels</dt><dd className="flex flex-wrap gap-1">{item.labels.map(label => <span key={label} className="rounded-full border border-border px-1.5 text-[10.5px] text-muted-foreground">{label}</span>)}</dd></> : null}
          <dt className="text-muted-foreground">Updated</dt><dd className="text-foreground" title={item.updatedAt ?? undefined}>{ago(item.updatedAt, now)}</dd>
          {item.close ? <><dt className="text-muted-foreground">Closed</dt><dd className="text-foreground">{item.close.reason ?? "closed"}{item.close.actor ? <> by <ThreadName id={item.close.actor} /></> : null}{item.close.evidence.length ? ` · ${item.close.evidence.join(", ")}` : ""}{item.close.message ? <span className="mt-0.5 block text-muted-foreground">{item.close.message}</span> : null}</dd></> : null}
        </dl>
        <WriteOutcome itemRef={item.ref} />
        {detail?.state === "stale" ? <div className="mx-5 mb-4"><ErrorBanner tone="warning" title="An older copy of this card">Kata could not be read just now, so this may be out of date; writes check the card again first.</ErrorBanner></div> : null}
        {detail?.decision ? <DecisionPanel item={item} decision={detail.decision} writer={item.status !== "closed" ? detail.writer : null} writesOff={detail.writesOff} reply={reply} description={detail.body} ago={at => ago(at, now)} author={person} />
          : item.attention ? <section className="mx-5 mb-4 rounded-xl border border-destructive/40 bg-surface-destructive/60 p-4">
          <div className="flex flex-wrap items-center gap-2"><AttentionBadge value={item.attention} /><span className="text-[11px] text-muted-foreground">revision {item.revision ?? "?"}</span></div>
          <p className="mt-2 text-sm font-medium leading-snug text-foreground wrap-anywhere"><WebText text={item.attentionMessage ?? "Flagged without a message."} /></p>
          {detail?.writer && item.status !== "closed" ? <Composer item={item} writer={detail.writer} actions={{ comment: input => rpc.call("comment", input), resolve: input => rpc.call("resolve", input) }} />
            : detail?.writesOff ? <p className="mt-2 text-xs text-warning-text">{detail.writesOff}</p>
            : <p className="mt-2 text-xs text-muted-foreground">Read-only: set <code className="font-mono">writeActor</code> to answer from here.</p>}
        </section> : null}
        <CloseActions item={item} writer={detail?.writer ?? null} writesOff={item.attention || detail?.decision ? null : detail?.writesOff ?? null} />
        {item.blockedBy.length > 0 ? <Section title="Blocked by">
          <ul className="space-y-1">{item.blockedBy.map(peer => <li key={peer.ref}><RefButton refText={peer.ref} title={peer.title} onOpen={onOpen} /></li>)}</ul>
        </Section> : null}
        <CardText body={detail?.body ?? null} comments={detail?.comments ?? []} commentsTruncated={detail?.commentsTruncated ?? false} ago={at => ago(at, now)}
          annotate={detail ? annotateTarget(item, detail.decision, item.status !== "closed" ? detail.writer : null) : null} answerId={detail?.decision?.answer?.id ?? null} author={person} />
        {detail && detail.links.length > 0 ? <Section title="Links">
          <ul className="space-y-1">{detail.links.map(link => <li key={`${link.type}:${link.direction}:${link.ref}`} className="flex items-baseline gap-2 text-xs">
            <span className="w-20 shrink-0 text-muted-foreground">{linkLabel(link.type, link.direction)}</span>
            <RefButton refText={link.ref} title={link.title} onOpen={onOpen} closed={link.status === "closed"} />
          </li>)}</ul>
        </Section> : null}
        <Section title={`Activity · last ${detail?.activityDays ?? 7} days`}>
          {detail?.activityError ? <p className="text-xs text-warning-text">Activity could not be read: {detail.activityError}</p>
            : detail && detail.activity.length > 0 ? <ul className="space-y-1.5">{detail.activity.map(entry => <li key={entry.actor} className="text-xs">
              <ThreadName id={entry.actor} className="font-medium text-foreground" />{" "}
              <span className="font-mono text-[11px] text-muted-foreground">{entry.actions.join(" · ")}</span>
            </li>)}</ul> : <p className="text-xs text-muted-foreground">No activity in this window.</p>}
        </Section>
      </> : null}
    </div></div>
  </article></NamesProvider>;
}

function linkLabel(type: string, direction: "out" | "in") {
  if (type === "parent") return direction === "out" ? "Parent" : "Child";
  if (type === "blocks") return direction === "out" ? "Blocks" : "Blocked by";
  return type;
}

function RefButton({ refText, title, onOpen, closed }: { refText: string; title: string | null; onOpen: (ref: string) => void; closed?: boolean }) {
  return <span className="group/copy relative inline-flex min-w-0 max-w-full text-[11px]"><button type="button" onClick={() => onOpen(refText)} className="inline-flex min-w-0 max-w-full items-baseline gap-4 text-left text-xs hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{refText}</span>
    {title ? <span className={cx("truncate text-foreground", closed && "line-through opacity-70")}>{title}</span> : closed ? <span className="text-muted-foreground">(closed)</span> : null}
  </button><CopyButton refText={refText} afterRef /></span>;
}
