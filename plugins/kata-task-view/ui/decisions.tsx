import { experimental_FileLink as FileLink, UrlLink, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { useId, useState, type ReactNode } from "react";
import { rpcContract, type Decision, type DecisionGroups, type DecisionLink, type Item, type Writer } from "../contract.ts";
import { currentWriteResult } from "./current.ts";
import { pickOption, replyMode, scopeMoved, sendBlock, useWriteEntry, writes, type Draft, type DraftTarget, type WriteKind } from "./draft.ts";
import { cx } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { EmptyState } from "./primitives.tsx";
import { GroupHeader, ItemRow } from "./rows.tsx";

/** The Decisions tab: cards that need you, cards answered and awaiting follow-up, and recent closes. */
export function DecisionList({ groups, selected, compact, now, onOpen, recentDays, complete, closedUnavailable }: {
  groups: DecisionGroups; selected: string | null; compact: boolean; now: number; onOpen: (ref: string) => void; recentDays: number; complete: boolean;
  /** The recent closes could not be read; the open cards still show. */
  closedUnavailable: boolean;
}) {
  const rows = (items: Item[]) => <ul className="divide-y divide-border/60">{items.map(item =>
    <ItemRow key={item.ref} item={item} tab="decisions" selected={selected === item.ref} compact={compact} now={now} onOpen={onOpen} />)}</ul>;
  const closedNote = closedUnavailable
    ? <p className="border-t border-border px-4 py-2.5 text-xs text-warning-text">Cards closed in the last {recentDays} days could not be read.</p> : null;
  if (groups.needsYou.length + groups.answered.length + groups.closed.length === 0) {
    return <>
      <EmptyState icon="inbox" title={complete ? "No decision cards" : "No decision cards found"}>
        {complete ? closedUnavailable ? "Nothing needs you and nothing is waiting on an answer." : `Nothing needs you, nothing is waiting on an answer, and no card closed in the last ${recentDays} days.` : "The list was cut off or is an older copy, so some may be missing; see above."}
      </EmptyState>
      {closedNote}
    </>;
  }
  return <>
    <section aria-label="Needs you">
      <GroupHeader label="Needs you" count={groups.needsYou.length} />
      {groups.needsYou.length > 0 ? rows(groups.needsYou) : <p className="px-4 py-3 text-xs text-muted-foreground">Nothing needs you right now.</p>}
    </section>
    {groups.answered.length > 0 ? <section aria-label="Answered, awaiting follow-up">
      <GroupHeader label="Answered, awaiting follow-up" hint="open until it is acted on" count={groups.answered.length} />
      {rows(groups.answered)}
    </section> : null}
    {groups.closed.length > 0 ? <details className="group border-t border-border">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-xs text-muted-foreground hover:text-foreground">
        <Glyph name="chevron" className="size-3 transition-transform group-open:rotate-90" />
        Closed in the last {recentDays} days <span className="ml-auto font-mono tabular-nums">{groups.closed.length}</span>
      </summary>
      <div className="border-t border-border">{rows(groups.closed)}</div>
    </details> : null}
    {closedNote}
  </>;
}

const STATE_LABEL: Record<Decision["state"], string> = { "needs-you": "Needs you", answered: "Answered, awaiting follow-up", closed: "Closed" };

/** A decision card's state as a labelled badge. */
function StateBadge({ state }: { state: Decision["state"] }) {
  return <span className={cx("inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider",
    state === "needs-you" ? "bg-surface-destructive text-destructive-text" : "border border-border text-muted-foreground")}>
    {state === "needs-you" ? <Glyph name="warning" className="size-3" /> : state === "answered" ? <Glyph name="check" className="size-3" /> : null}
    {STATE_LABEL[state]}
  </span>;
}

/**
 * A decision card: its state, the question, the options with the recommended one marked, its
 * links, and Reply while it needs you. On these cards Reply replaces Comment and Resolve.
 */
export function DecisionPanel({ item, decision, writer, writesOff }: { item: Item; decision: Decision; writer: Writer | null; writesOff: string | null }) {
  const { draft, busy } = useWriteEntry(item.ref);
  const mode = replyMode(item, decision, writer);
  const canReply = mode === "reply";
  const target: DraftTarget = { round: decision.round, question: decision.question };
  const keys = decision.options.map(option => option.key);
  const pick = (key: string) => { if (writer && busy === null) writes.edit(item.ref, pickOption(draft.body, key, keys), writer.scope, target); };
  return <section aria-label="Decision" className={cx("mx-5 mb-4 min-w-0 rounded-xl border p-4", decision.state === "needs-you" ? "border-destructive/40 bg-surface-destructive/60" : "border-border bg-surface-recessed/40")}>
    <div className="flex flex-wrap items-center gap-2">
      <StateBadge state={decision.state} />
      <span className="text-[11px] text-muted-foreground">Decision{mode === "round" ? null : ` · round ${decision.round}`}</span>
    </div>
    <p className="mt-2 text-base font-medium leading-snug text-foreground wrap-anywhere">{decision.question ?? item.title}</p>
    {decision.options.length > 0 ? <div className="mt-3">
      <p className="mb-1.5 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">Options{canReply ? <span className="font-normal normal-case tracking-normal"> · tap one to reply with it</span> : null}</p>
      <ul className="space-y-1.5">{decision.options.map(option => {
        const recommended = option.key === decision.recommendedKey;
        const picked = draft.body.trim() === option.key || draft.body.trim().startsWith(`${option.key}:`);
        const content = <>
          {/* A long key is cut short at its end in the chip; the full key is its title. */}
          <span title={option.key} className={cx("inline-flex h-6 min-w-6 max-w-[5.5rem] shrink-0 items-center rounded-md px-1 font-mono text-xs font-semibold",
            recommended ? "bg-primary text-primary-foreground" : "bg-surface-recessed text-foreground")}><span className="min-w-0 flex-1 truncate text-center">{option.key}</span></span>
          {/* The badge sits beside a short label and wraps under a long one, so the label keeps the row's width. */}
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 text-sm text-foreground wrap-anywhere">{option.label || <span className="text-muted-foreground">No label</span>}</span>
            {recommended ? <span className="shrink-0 rounded-full border border-primary/50 px-1.5 text-[10.5px] font-medium text-foreground">★ Recommended</span> : null}
          </span>
        </>;
        const box = cx("flex w-full min-w-0 items-center gap-2 rounded-lg border px-2.5 py-2 text-left", recommended ? "border-primary/60" : "border-border", picked && "ring-2 ring-ring");
        return <li key={option.key}>{canReply
          ? <button type="button" onClick={() => pick(option.key)} disabled={busy !== null} aria-pressed={picked} className={cx(box, "min-h-11 bg-card hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60")}>{content}</button>
          : <div className={cx(box, "bg-card")}>{content}</div>}</li>;
      })}</ul>
    </div> : null}
    {decision.recommendation ? <p className="mt-3 text-sm text-foreground wrap-anywhere"><span className="font-medium">Recommended: </span>{decision.recommendation}</p> : null}
    {decision.links.length > 0 ? <div className="mt-3">
      <p className="mb-1 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">Links</p>
      <ul className="space-y-1">{decision.links.map((link, index) => <li key={index} className="min-w-0 text-sm wrap-anywhere"><DecisionLinkView link={link} /></li>)}</ul>
    </div> : null}
    {decision.unreadable.length > 0 ? <p className="mt-3 text-xs text-warning-text">Could not read {decision.unreadable.join(", ")} on this card; the description below has the full text.</p> : null}
    {mode === "round" ? <p className="mt-3 text-xs text-warning-text">Reply is off: the card's round cannot be read, so an answer could not name it. Answer in the decision thread.</p>
      : mode === "finish" ? <FinishBox item={item} decision={decision} writer={writer!} target={target} />
      : mode === "reply" ? <ReplyBox item={item} decision={decision} writer={writer!} target={target} />
      : decision.state !== "needs-you" ? null
      : writesOff ? <p className="mt-3 text-xs text-warning-text">{writesOff}</p>
      : <p className="mt-3 text-xs text-muted-foreground">Read-only: set <code className="font-mono">writeActor</code> to reply from here, or answer in the decision thread.</p>}
  </section>;
}

const linkClass = "inline-flex min-w-0 max-w-full items-center gap-1 text-foreground underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground";

/** One card link, opened in bb where bb can: a thread, a thread's file, a file on a bb host, a web page. */
function DecisionLinkView({ link }: { link: DecisionLink }) {
  const navigate = useBbNavigate();
  switch (link.kind) {
    case "thread":
      return <button type="button" onClick={() => navigate.toThread(link.threadId)} className={cx(linkClass, "text-left")}>
        <Glyph name="thread" className="size-3.5 shrink-0" /><span className="truncate">{link.label}</span>
      </button>;
    case "thread-storage":
      return <FileLink target={{ kind: "thread-storage", threadId: link.threadId, path: link.path }} className={linkClass}>
        <Glyph name="link" className="size-3.5 shrink-0" /><span className="truncate">{link.label}</span>
      </FileLink>;
    case "file":
      return link.hostId
        ? <FileLink target={{ kind: "host", hostId: link.hostId, path: link.path }} className={linkClass} title={link.path}>
          <Glyph name="link" className="size-3.5 shrink-0" /><span className="truncate">{link.label}</span>
        </FileLink>
        : <CopyPath label={link.label} path={link.path} />;
    case "url":
      return <UrlLink href={link.href} className={linkClass}><span className="truncate">{link.label}</span><Glyph name="external" className="size-3 shrink-0" /></UrlLink>;
    case "text":
      return <span className="text-muted-foreground">{link.label}</span>;
  }
}

/** A path bb cannot open here: shown whole, selectable, with Copy. */
function CopyPath({ label, path }: { label: string; path: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(path); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setCopied(false); }
  };
  return <span className="block min-w-0">
    {label !== path ? <span className="block text-foreground">{label}</span> : null}
    <span className="flex min-w-0 items-start gap-2">
      <code className="min-w-0 flex-1 select-all break-all rounded bg-surface-recessed px-1.5 py-0.5 font-mono text-[11px] text-foreground">{path}</code>
      <button type="button" onClick={() => { void copy(); }} className="shrink-0 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] text-foreground hover:bg-surface-raised">{copied ? "Copied" : "Copy"}</button>
    </span>
  </span>;
}

/** Sends the draft as this card's reply, for the card as this read shows it. */
function useReply(item: Item, decision: Decision, writer: Writer, target: DraftTarget) {
  const rpc = useRpc<typeof rpcContract>();
  return (finish: boolean) => void writes.send(item.ref, "reply", writer.scope, async ({ body, requestId, priorRequestIds }) => currentWriteResult(await rpc.call("reply", {
    ref: item.ref, body, requestId, priorRequestIds, scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey,
    revision: item.revision ?? 0, attention: item.attention, message: item.attention !== null ? item.attentionMessage : decision.question, round: decision.round,
  })), { target, finish });
}

/**
 * Reply to a card that needs you. One tap posts the reply as an answer comment, clears the flag
 * and message only if the card is as this read showed it (revision, flag, message, round), and
 * tells the decision thread. It reuses the draft store, so a retry keeps the request id and Kata
 * posts the answer at most once; a draft written for another round or question waits for review.
 */
function ReplyBox({ item, decision, writer, target }: { item: Item; decision: Decision; writer: Writer; target: DraftTarget }) {
  const { draft, busy } = useWriteEntry(item.ref);
  const fieldId = useId();
  const block = sendBlock(draft, writer.scope, target);
  const ready = draft.body.trim().length > 0 && busy === null && block === null;
  const reply = useReply(item, decision, writer, target);
  return <div className="mt-4 space-y-2">
    <label htmlFor={fieldId} className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">Your reply</span>
      <span>Posts as <code className="rounded bg-surface-recessed px-1 font-mono text-[11px] text-foreground">{writer.actor}</code>{writer.actorFrom === "token" ? " (the Kata token's identity)" : null}</span>
    </label>
    {/* 16px text on phones, so iOS does not zoom into the box. */}
    <textarea id={fieldId} value={draft.body} onChange={event => writes.edit(item.ref, event.target.value, writer.scope, target)} rows={3} maxLength={18_000}
      placeholder={decision.options.length > 0 ? "Pick an option above, or write your answer" : "Write your answer"} disabled={busy !== null}
      className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-base text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 sm:text-sm" />
    <DraftBlock itemRef={item.ref} writer={writer} draft={draft} busy={busy} target={target} />
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <button type="button" onClick={() => reply(false)} disabled={!ready}
        className="min-h-11 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-0 sm:py-1.5 sm:text-xs">
        {busy === "reply" ? "Replying…" : "Reply"}
      </button>
      <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">Posts your answer on the card, clears the flag if the card has not changed, and tells the decision thread.</span>
    </div>
  </div>;
}

/**
 * An answer for this round is already on the card, but its flag or message is still set: Reply
 * clears what is left, under the same guards, and posts nothing.
 */
function FinishBox({ item, decision, writer, target }: { item: Item; decision: Decision; writer: Writer; target: DraftTarget }) {
  const { draft, busy } = useWriteEntry(item.ref);
  const reply = useReply(item, decision, writer, target);
  const blocked = sendBlock(draft, writer.scope, target) !== null;
  const left = item.attention !== null ? "its flag is still set" : "its question is still set";
  return <div className="mt-4 space-y-2 rounded-lg border border-border bg-card p-3">
    <p className="text-sm text-foreground">An answer for round {decision.round} is already on the card (see the comments), but {left}.</p>
    <DraftBlock itemRef={item.ref} writer={writer} draft={draft} busy={busy} target={target} field={false} />
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <button type="button" onClick={() => reply(true)} disabled={busy !== null || blocked}
        className="min-h-11 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-0 sm:py-1.5 sm:text-xs">
        {busy === "reply" ? "Finishing…" : "Reply: finish"}
      </button>
      <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">Clears the flag and question if the card has not changed. Posts no second answer.</span>
    </div>
  </div>;
}

const buttonClass = "rounded-md px-3 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Why the draft cannot go out as it is, with what to do: keep it for new write settings, or
 * check the comments and start again when it may already be posted. Shared by Comment and Reply.
 */
export function DraftBlock({ itemRef, writer, draft, busy, target = null, field = true }: {
  itemRef: string; writer: Writer; draft: Draft; busy: WriteKind | null; target?: DraftTarget | null;
  /** Whether the draft's text is in a box above; without one (Finish), the text is shown here. */
  field?: boolean;
}): ReactNode {
  const block = sendBlock(draft, writer.scope, target);
  if (block === "retarget" && target && draft.target) {
    const was = draft.target;
    return <div className="rounded-lg border border-warning/40 p-3 text-xs text-warning-text" role="group" aria-label="Review before sending">
      <p>This reply was written for {was.round !== target.round ? `round ${was.round}` : "an earlier question"}{was.question ? <>: <q className="wrap-anywhere">{was.question}</q></> : null}.
        {" "}The card is now on {was.round !== target.round ? `round ${target.round}` : "a new question"}{target.question ? <>: <q className="wrap-anywhere">{target.question}</q></> : null}.
        {draft.sent === "unknown" || draft.sent === "posted" ? ` It may already be on the card as the round ${was.round} answer; check the comments.` : null}
        {field ? " Review the text above, then use it for this card as it is now, or discard it." : null}</p>
      {!field && draft.body.trim() ? <blockquote className="mt-2 whitespace-pre-wrap border-l-2 border-warning/40 pl-2 text-foreground wrap-anywhere">{draft.body}</blockquote> : null}
      {!field ? <p className="mt-2">Use it for this card as it is now, or discard it.</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" onClick={() => writes.retarget(itemRef, writer.scope, target)} disabled={busy !== null} className={cx(buttonClass, "min-h-11 border border-border bg-card font-medium text-foreground hover:bg-surface-raised sm:min-h-0")}>Use for {was.round !== target.round ? `round ${target.round}` : "this question"}</button>
        <button type="button" onClick={() => writes.discard(itemRef)} disabled={busy !== null} className={cx(buttonClass, "min-h-11 text-muted-foreground hover:bg-surface-raised hover:text-foreground sm:min-h-0")}>Discard</button>
      </div>
    </div>;
  }
  if (block === "moved") {
    return <div className="rounded-lg border border-warning/40 p-3 text-xs text-warning-text" role="group" aria-label="Check before sending">
      <p>This reply was started before {scopeMoved(writer.issue)}. It now posts as <code className="font-mono">{writer.actor}</code>; nothing of it was posted before.</p>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={() => writes.keep(itemRef, writer.scope)} disabled={busy !== null} className={cx(buttonClass, "border border-border bg-card font-medium text-foreground hover:bg-surface-raised")}>Keep for the new settings</button>
        <button type="button" onClick={() => writes.discard(itemRef)} disabled={busy !== null} className={cx(buttonClass, "text-muted-foreground hover:bg-surface-raised hover:text-foreground")}>Discard</button>
      </div>
    </div>;
  }
  if (block) {
    return <div className="rounded-lg border border-warning/40 p-3 text-xs text-warning-text" role="group" aria-label="Check before sending">
      <p>{block === "mismatch"
        ? "An earlier version of this reply was already posted under the same request, so Kata will not take this text under it. Reload and check the comments, then start a new reply to send this text, or discard it."
        : draft.sent === "posted"
          ? `Your answer is on the card, and since then ${scopeMoved(writer.issue)}. Start a new reply to finish it under the new settings: Reply finds the answer on the card and does not post it again.`
          : target
            ? `This reply may already be posted, and since then ${scopeMoved(writer.issue)}. Start a new reply to send it under the new settings: Reply first looks for its answer on the card, so it is not posted twice; or discard it.`
            : `This reply may already be posted, and since then ${scopeMoved(writer.issue)}, so sending it again would be a new request and could post it twice. Reload and check the comments, then start a new reply to send this text, or discard it.`}</p>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={() => writes.startNew(itemRef, writer.scope)} disabled={busy !== null} className={cx(buttonClass, "border border-border bg-card font-medium text-foreground hover:bg-surface-raised")}>Start a new reply</button>
        <button type="button" onClick={() => writes.discard(itemRef)} disabled={busy !== null} className={cx(buttonClass, "text-muted-foreground hover:bg-surface-raised hover:text-foreground")}>Discard</button>
      </div>
    </div>;
  }
  if (draft.sent === "posted") return <p className="text-[11px] text-muted-foreground">Your answer is posted; Reply finishes the remaining step without posting it again.</p>;
  return draft.sent === "unknown" ? <p className="text-[11px] text-muted-foreground">This reply may already be posted. Sending it again reuses the same request, so Kata posts it at most once.</p> : null;
}
