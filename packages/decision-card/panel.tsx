import { experimental_FileLink as FileLink, experimental_usePluginId as usePluginId, Markdown, UrlLink, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Component, lazy, Suspense, useEffect, useId, useState, type ReactNode } from "react";
import { WebText } from "./web-text.tsx";
import { DOC_VIEWER_ID, docTargetOf, isDocNote, offerCard, openedFrom, withdrawCard, type CardForNotes } from "./linked.ts";
import type { AnnotateTarget } from "./annotate.tsx";
import { CardGlyph as Glyph, cx } from "./glyphs.tsx";
import { useNoteCount, useWriteEntry } from "./react.ts";
import { answerInputOf, draftText, editedSinceSent, linkedNotes, notedAnnotations, notesOf, outgoingText, referenceOf, pickOption, REPLY_LIMIT, replyMode, replyTooLong, resendable, scopeMoved, sendBlock, targetFor, writes, type Annotation, type Draft, type DraftTarget, type ReplyMode, type WriteKind } from "./store.ts";
import { localClock, outcomeMessage } from "./outcome.ts";
import type { CardItem, Decision, DecisionDelivery, DecisionLink, ReplyCall, Writer, WriteResult } from "./types.ts";

const STATE_LABEL: Record<Decision["state"], string> = { "needs-you": "Needs you", answered: "Answered · awaiting the creator", open: "Open · not asking you", closed: "Handled" };

/** A decision card's state as a labelled badge. */
function StateBadge({ state }: { state: Decision["state"] }) {
  return <span className={cx("inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider",
    state === "needs-you" ? "bg-surface-destructive text-destructive-text" : "border border-border text-muted-foreground")}>
    {state === "needs-you" ? <Glyph name="warning" className="size-3" /> : state === "answered" || state === "closed" ? <Glyph name="check" className="size-3" /> : null}
    {STATE_LABEL[state]}
  </span>;
}

/**
 * A decision card: its state, the question, the options with the recommended one marked, its
 * links, the recorded answer and its delivery to the creator, and what you can do from here:
 * Reply while it needs you, Finish while an answer is left part way. On these cards Reply
 * replaces Comment and Resolve.
 */
export function DecisionPanel({ item, decision, writer, writesOff, reply, description = null, onAnnotateOpen, ago }: {
  item: CardItem; decision: Decision; writer: Writer | null; writesOff: string | null;
  /** Sends a reply, or with no text a Finish: the task view's own `reply` RPC. */
  reply: ReplyCall;
  /** The card's description as shown below it: notes on it go out in the order they show there. */
  description?: string | null;
  /** Called once bb took an Annotate open, so a page over bb's panel can get out of its way. */
  onAnnotateOpen?: (() => void) | undefined;
  /** Formats a comment's time ("4m ago"). */
  ago?: ((at: string | null) => string) | undefined;
}) {
  const { draft, busy } = useWriteEntry(item.ref);
  const mode = replyMode(item, decision, writer);
  const canReply = mode === "reply";
  const target = targetFor(item, decision);
  const keys = decision.options.map(option => option.key);
  const pick = (key: string) => { if (writer && busy === null) writes.edit(item.ref, pickOption(draft.body, key, keys), writer.scope, target); };
  // A card you can reply to is listed in the "Annotate for card" viewer's picker while it is
  // shown; Annotate on one of its links binds that document's notes to this reply. Shown without
  // Reply, it ends those bindings too.
  const offered = canReply && writer ? JSON.stringify({ ref: item.ref, title: item.title, scope: writer.scope, target, links: decision.links } satisfies CardForNotes) : null;
  useEffect(() => {
    if (!offered) { withdrawCard(item.ref, "done"); return; }
    offerCard(JSON.parse(offered));
    return () => withdrawCard(item.ref, "gone");
  }, [offered, item.ref]);
  const linked = notesOf(draft).filter(isDocNote);
  const answer = decision.answer ?? null;
  return <section aria-label="Decision" className={cx("mx-5 mb-4 min-w-0 rounded-xl border p-4", decision.state === "needs-you" ? "border-destructive/40 bg-surface-destructive/60" : "border-border bg-surface-recessed/40")}>
    <div className="flex flex-wrap items-center gap-2">
      <StateBadge state={decision.state} />
      <span className="text-[11px] text-muted-foreground">Decision</span>
    </div>
    <p className="mt-2 text-base font-medium leading-snug text-foreground wrap-anywhere"><WebText text={decision.question ?? item.title} /></p>
    {decision.options.length > 0 ? <div className="mt-3">
      <p className="mb-1.5 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">Options{canReply ? <span className="font-normal normal-case tracking-normal"> · tap one to reply with it</span> : null}</p>
      <ul className="space-y-1.5">{decision.options.map(option => {
        const recommended = option.key === decision.recommendedKey;
        const picked = canReply && (draft.body.trim() === option.key || draft.body.trim().startsWith(`${option.key}:`));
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
    {decision.recommendation ? <p className="mt-3 text-sm text-foreground wrap-anywhere"><span className="font-medium">Recommended: </span><WebText text={decision.recommendation} /></p> : null}
    {decision.links.length > 0 ? <div className="mt-3">
      <p className="mb-1 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">Links</p>
      <ul className="space-y-1">{decision.links.map((link, index) => <li key={index} className="flex min-w-0 items-baseline gap-2 text-sm wrap-anywhere">
        <span className="min-w-0"><DecisionLinkView link={link} /></span>
        {offered ? <AnnotateLink card={offered} link={link} onOpen={onAnnotateOpen} /> : null}
      </li>)}</ul>
    </div> : null}
    {linked.length > 0 ? <LinkedNotes itemRef={item.ref} notes={linked} links={decision.links} writer={canReply ? writer : null} target={target} busy={busy} /> : null}
    {decision.unreadable.length > 0 ? <p className="mt-3 text-xs text-warning-text">Could not read {decision.unreadable.join(", ")} on this card; the description below has the full text.</p> : null}
    {answer ? <AnswerView answer={answer} delivery={decision.delivery ?? null} ago={ago} /> : null}
    <DraftLeft itemRef={item.ref} draft={draft} busy={busy} mode={mode} takesReply={decision.state === "needs-you" && !decision.saving} description={description} links={decision.links} />
    {mode === "finish" ? <FinishBox item={item} decision={decision} writer={writer!} reply={reply} />
      : mode === "reply" ? <ReplyBox item={item} decision={decision} writer={writer!} target={target} reply={reply} description={description} />
      : <ModeNote item={item} decision={decision} writer={writer} writesOff={writesOff} />}
  </section>;
}

/** Why the card offers nothing to do here. */
function ModeNote({ item, decision, writer, writesOff }: { item: CardItem; decision: Decision; writer: Writer | null; writesOff: string | null }) {
  const note = "mt-3 text-xs text-muted-foreground";
  if (decision.state === "closed") return <p className={note}>Handled: its creator closed this decision.{decision.answer ? "" : " No answer was recorded on it."}</p>;
  if (decision.state === "open") return <p className={note}>Not asking you: the card is open without a needs-human flag or an answer{item.attention ? ` (flag: ${item.attention})` : ""}. Reply opens once its creator flags it needs-human.</p>;
  if (decision.state === "answered") {
    const stuck = decision.leftover || decision.saving || resendable(decision);
    if (!stuck) return <p className={note}>Its creator has the answer and closes the decision once it is handled.</p>;
  }
  if (writesOff) return <p className="mt-3 text-xs text-warning-text">{writesOff}</p>;
  if (!writer) return <p className={note}>Read-only: set the Kata task view's <code className="font-mono">writeActor</code> to reply from here, or answer in the decision thread.</p>;
  return null;
}

/** The recorded answer, found by `decision.answer_id`, and where its delivery to the creator stands. */
function AnswerView({ answer, delivery, ago }: { answer: NonNullable<Decision["answer"]>; delivery: DecisionDelivery | null; ago: ((at: string | null) => string) | undefined }) {
  return <div className="mt-4 rounded-lg border border-border bg-card p-3" role="group" aria-label="Recorded answer">
    <p className="flex flex-wrap items-baseline justify-between gap-2 text-[11px] text-muted-foreground">
      <span><span className="font-medium uppercase tracking-[0.14em]">Answer</span>{answer.author ? <> · <span className="text-foreground">{answer.author}</span></> : null}</span>
      <span title={answer.at ?? undefined}>{answer.at ? ago ? ago(answer.at) : answer.at : null} <code className="font-mono">{answer.id}</code></span>
    </p>
    {answer.body !== null ? <Markdown content={answer.body} className="mt-1.5 text-sm" />
      : <p className="mt-1.5 text-xs text-warning-text">The comment this answer names is not among the comments read. Open the card in Kata to read it.</p>}
    {delivery ? <p className={cx("mt-2 text-xs", delivery.state === "failed" || delivery.state === "unconfirmed" ? "text-warning-text" : "text-muted-foreground")}>{deliveryText(delivery)}</p> : null}
  </div>;
}

/** Where the answer's delivery to the creator stands, in a sentence. */
export function deliveryText(delivery: DecisionDelivery, clock: (at: number) => string = localClock): string {
  const to = delivery.to ? ` to ${delivery.to}` : " to its creator";
  switch (delivery.state) {
    case "pending": return `Not sent${to} yet.`;
    case "sending": return `Sending${to}…`;
    case "sent": return `Sent${to}${delivery.at ? ` at ${clock(delivery.at)}` : ""}.`;
    case "queued": return `Queued${to}${delivery.at ? ` for ${clock(delivery.at)}` : ""}.`;
    case "failed": return `Not sent${to}: ${delivery.reason ?? "the send did not start"} The answer stays on the card.`;
    case "unconfirmed": return `A send${to} started, and whether it arrived is not known. It is never sent twice: check ${delivery.to ?? "the creator's thread"}.`;
  }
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

/**
 * Annotate on a linked Markdown or HTML document: opens it in the "Annotate for card" viewer,
 * where notes on selected text join this card's reply.
 */
function AnnotateLink({ card, link, onOpen }: { card: string; link: DecisionLink; onOpen: (() => void) | undefined }) {
  const navigate = useBbNavigate();
  const pluginId = usePluginId();
  const target = docTargetOf(link);
  if (!target) return null;
  const open = () => {
    // Each open is a new binding of this plugin's viewer tab for the file: it wins over a card
    // picked there for an earlier one; another plugin's tab for the same file keeps its own.
    openedFrom(pluginId, JSON.parse(card), target);
    if (navigate.experimental_openFilePreview({ target, location: null, opener: DOC_VIEWER_ID })) onOpen?.();
  };
  return <button type="button" onClick={open} title="Open it to select text and add notes to this reply"
    className="shrink-0 rounded px-1.5 text-[11px] font-medium text-muted-foreground hover:bg-surface-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Annotate</button>;
}

/** Notes on the card's linked documents, in the order Reply sends them: reference, excerpt, note, Edit and Remove. */
function LinkedNotes({ itemRef, notes, links, writer, target, busy }: { itemRef: string; notes: Annotation[]; links: DecisionLink[]; writer: Writer | null; target: DraftTarget; busy: WriteKind | null }) {
  const [editing, setEditing] = useState<string | null>(null);
  const shown = [...linkedNotes(notes, links), ...notes.filter(each => !each.note.trim())];
  const edit = (change: (list: Annotation[]) => Annotation[]) => { if (writer) writes.annotate(itemRef, change, writer.scope, target); };
  // A note left empty is dropped: it would send nothing.
  const done = (id: string) => { edit(list => list.filter(each => each.id !== id || each.note.trim() !== "")); setEditing(null); };
  const small = "shrink-0 rounded px-1.5 text-[11px] text-muted-foreground hover:bg-surface-raised hover:text-foreground disabled:opacity-50";
  return <div className="mt-3" role="group" aria-label="Notes on linked documents">
    <p className="mb-1 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">Notes on linked documents</p>
    <ul className="space-y-1.5">{shown.map(each => <li key={each.id} className="rounded-lg border border-border bg-card px-2.5 py-2 text-xs">
      <div className="flex items-start gap-1">
        <p className="min-w-0 flex-1 font-mono text-[11px] text-muted-foreground wrap-anywhere">{referenceOf(each.source!, each)}</p>
        {writer ? <>
          {editing === each.id ? <button type="button" onClick={() => done(each.id)} disabled={busy !== null} className={small}>Done</button>
            : <button type="button" onClick={() => setEditing(each.id)} disabled={busy !== null} className={small}>Edit</button>}
          <button type="button" onClick={() => edit(list => list.filter(note => note.id !== each.id))} disabled={busy !== null} className={small}>Remove</button>
        </> : null}
      </div>
      <blockquote className="mt-1 border-l-2 border-border pl-2 text-muted-foreground wrap-anywhere">“{each.source!.excerpt}”</blockquote>
      {editing === each.id ? <textarea value={each.note} onChange={event => edit(list => list.map(note => note.id === each.id ? { ...note, note: event.target.value } : note))} autoFocus rows={2} maxLength={6_000} disabled={busy !== null}
        aria-label="Note" onKeyDown={event => { if (event.key === "Escape" || (event.key === "Enter" && (event.metaKey || event.ctrlKey))) { event.preventDefault(); event.stopPropagation(); done(each.id); } }}
        className="mt-1 w-full resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 sm:text-sm" />
        : <p className="mt-1 whitespace-pre-wrap text-sm text-foreground wrap-anywhere">{each.note.trim() || <span className="text-xs text-muted-foreground">Empty note: Reply leaves it out.</span>}</p>}
    </li>)}</ul>
  </div>;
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

/** Sends the draft as this card's reply (with text) or Finish (without), for the card as this read shows it. */
function useReply(item: CardItem, decision: Decision, writer: Writer, reply: ReplyCall, description: string | null) {
  const target = targetFor(item, decision);
  return (finish: boolean) => void writes.send(item.ref, "reply", writer.scope, (draft, text) => reply(answerInputOf(item, writer, draft, text)), {
    target, finish, description, links: decision.links,
  });
}

/**
 * Text the draft holds that the card no longer takes as a reply: edits made after the answer on
 * the card was sent, a reply written while the card stopped asking, or a send whose outcome was
 * never confirmed. It stays here to copy or discard, never sent on its own.
 */
function DraftLeft({ itemRef, draft, busy, mode, takesReply, description, links }: { itemRef: string; draft: Draft; busy: WriteKind | null; mode: ReplyMode; takesReply: boolean; description: string | null; links: DecisionLink[] }) {
  const [copied, setCopied] = useState(false);
  const text = draftText(draft, description, links);
  if (takesReply || busy !== null || !text.trim() || (mode === "finish" && draft.submitted)) return null;
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { setCopied(false); }
  };
  const why = draft.unsent === "own" ? "Your answer is on the card; these later edits were not sent."
    : draft.submitted ? "An earlier send of this reply never confirmed its outcome. Compare it with the card's answer above, then discard it."
    : "This reply was not sent: the card no longer takes one.";
  return <div className="mt-3 rounded-lg border border-warning/40 p-3 text-xs text-warning-text" role="group" aria-label="Reply not sent">
    <p>{why}</p>
    <blockquote className="mt-2 max-h-60 overflow-y-auto whitespace-pre-wrap border-l-2 border-warning/40 pl-2 text-foreground select-text wrap-anywhere">{text}</blockquote>
    <div className="mt-2 flex flex-wrap gap-2">
      <button type="button" onClick={() => { void copy(); }} className={cx(buttonClass, "min-h-11 border border-border bg-card font-medium text-foreground hover:bg-surface-raised sm:min-h-0")}>{copied ? "Copied" : "Copy"}</button>
      <button type="button" onClick={() => writes.discard(itemRef)} className={cx(buttonClass, "min-h-11 text-muted-foreground hover:bg-surface-raised hover:text-foreground sm:min-h-0")}>Discard</button>
    </div>
  </div>;
}

/**
 * Reply to a card that needs you. One tap posts the reply, with its notes, as one comment, records
 * that comment's UID in `decision.answer_id`, clears the flag and message only if the card is as
 * this read showed it, and sends the answer once to the card's creator. The draft keeps its
 * request id across retries, and the task view saves the answer under it, so it posts at most once.
 */
function ReplyBox({ item, decision, writer, target, reply: call, description }: { item: CardItem; decision: Decision; writer: Writer; target: DraftTarget; reply: ReplyCall; description: string | null }) {
  const { draft, busy } = useWriteEntry(item.ref);
  const fieldId = useId();
  const block = sendBlock(draft, writer.scope, target);
  // What Reply sends: the text it sent before while that may be on the card, else the draft now.
  const text = outgoingText(draft, description, decision.links);
  const resend = draft.submitted !== undefined;
  const held = resend ? draft.submitted!.annotations : notesOf(draft);
  const onLines = notedAnnotations(held).length;
  const onDocs = linkedNotes(held).length;
  const notes = onLines + onDocs;
  const tooLong = replyTooLong(text);
  const ready = text.trim().length > 0 && !tooLong && busy === null && block === null;
  const reply = useReply(item, decision, writer, call, description);
  return <div className="mt-4 space-y-2">
    <label htmlFor={fieldId} className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">Your reply</span>
      <span>Posts as <code className="rounded bg-surface-recessed px-1 font-mono text-[11px] text-foreground">{writer.actor}</code>{writer.actorFrom === "token" ? " (the Kata token's identity)" : null}</span>
    </label>
    {/* 16px text on phones, so iOS does not zoom into the box. */}
    <textarea id={fieldId} value={draft.body} onChange={event => writes.edit(item.ref, event.target.value, writer.scope, target)} rows={3} maxLength={18_000}
      placeholder={notes > 0 ? "Anything else (optional): it goes after your notes" : decision.options.length > 0 ? "Pick an option above, or write your answer" : "Write your answer"} disabled={busy !== null}
      className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-base text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 sm:text-sm" />
    {notes > 0 ? <details className="rounded-lg border border-border bg-card px-3 py-2 text-xs">
      <summary className="cursor-pointer text-foreground">{notesSummary(onLines, onDocs)} · <span className="text-muted-foreground">{resend ? "Preview what Reply sends again" : "Preview the reply"}</span></summary>
      <pre className="mt-2 max-h-72 overflow-y-auto whitespace-pre-wrap font-mono text-[11.5px] text-foreground wrap-anywhere">{text}</pre>
    </details> : null}
    {tooLong ? <p className="text-xs text-warning-text">This reply is too long for a Kata comment: with the lines your notes quote it must fit in {REPLY_LIMIT.toLocaleString("en")} characters. Shorten it, or note fewer lines.</p> : null}
    <DraftBlock itemRef={item.ref} writer={writer} draft={draft} busy={busy} target={target} />
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <button type="button" onClick={() => reply(false)} disabled={!ready}
        className="min-h-11 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-0 sm:py-1.5 sm:text-xs">
        {busy === "reply" ? "Replying…" : "Reply"}
      </button>
      <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">Posts your answer as one comment, records it as the card's answer and clears the flag if the card is unchanged, then sends it once to the card's creator. The card stays open for its creator.</span>
    </div>
  </div>;
}

/**
 * An answer left part way: being saved but not recorded, recorded with the flag or message still
 * set, or recorded and not yet sent to the creator. Finish completes what is left, under the
 * same guards, and posts nothing new; it sends the answer at most once.
 */
function FinishBox({ item, decision, writer, reply: call }: { item: CardItem; decision: Decision; writer: Writer; reply: ReplyCall }) {
  const { busy } = useWriteEntry(item.ref);
  const reply = useReply(item, decision, writer, call, null);
  const delivery = decision.delivery ?? null;
  const steps = [
    decision.saving ? "record the answer started here (posted at most once)" : null,
    decision.saving || decision.leftover ? "clear the needs-human flag and message if the card is unchanged" : null,
    decision.saving || resendable(decision) ? `send the answer once to ${delivery?.to ?? "the card's creator"}` : null,
  ].filter(Boolean);
  const label = decision.saving ? "Finish saving the answer" : decision.leftover ? "Finish" : "Send to the creator";
  return <div className="mt-4 space-y-2 rounded-lg border border-border bg-card p-3">
    <p className="text-sm text-foreground">{decision.saving ? "An answer to this card was started and is not recorded yet." : decision.leftover ? "The answer is recorded, but the card still asks for you." : "The answer is recorded and not sent to its creator yet."}</p>
    <p className="text-xs text-muted-foreground">Finish will {steps.join(", then ")}.</p>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <button type="button" onClick={() => reply(true)} disabled={busy !== null}
        className="min-h-11 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-0 sm:py-1.5 sm:text-xs">
        {busy === "reply" ? "Finishing…" : label}
      </button>
      <span className="min-w-0 flex-1 text-[11px] text-muted-foreground">Posts as <code className="font-mono">{writer.actor}</code>. Nothing is posted twice and nothing goes to anyone but the creator.</span>
    </div>
  </div>;
}

const buttonClass = "rounded-md px-3 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/**
 * Why the draft cannot go out as it is, with what to do: keep it for new write settings, review
 * it for the card's question as it is now, or check the card and start again when it may already
 * be posted. Shared by Comment and Reply.
 */
export function DraftBlock({ itemRef, writer, draft, busy, target = null }: {
  itemRef: string; writer: Writer; draft: Draft; busy: WriteKind | null; target?: DraftTarget | null;
}): ReactNode {
  const block = sendBlock(draft, writer.scope, target);
  if (block === "retarget" && target && draft.target) {
    const was = draft.target;
    const otherCard = (was.uid ?? null) !== (target.uid ?? null);
    return <div className="rounded-lg border border-warning/40 p-3 text-xs text-warning-text" role="group" aria-label="Review before sending">
      <p>This reply was written for {otherCard ? "another card at this ref" : "an earlier question"}{was.question ? <>: <q className="wrap-anywhere">{was.question}</q></> : null}.
        {" "}The card now asks{target.question ? <>: <q className="wrap-anywhere">{target.question}</q></> : " something else"}.
        {draft.submitted ? " It was already sent for that question: discard it here, and check the card's comments." : " Review the text above, then use it for this card as it is now, or discard it."}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {draft.submitted ? null : <button type="button" onClick={() => writes.retarget(itemRef, writer.scope, target)} disabled={busy !== null} className={cx(buttonClass, "min-h-11 border border-border bg-card font-medium text-foreground hover:bg-surface-raised sm:min-h-0")}>Use for this question</button>}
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
        ? "An earlier version of this text was already posted under the same request, so Kata will not take this text under it. Reload and check the comments, then start again to send this text, or discard it."
        : target
          ? `This reply may already be saved, and since then ${scopeMoved(writer.issue)}. Start again to send it under the new settings: the task view still saves at most one answer, and the card offers Finish for one already started.`
          : `This comment may already be posted, and since then ${scopeMoved(writer.issue)}, so sending it again could post it twice. Reload and check the comments, then start again to send this text, or discard it.`}</p>
      <div className="mt-2 flex gap-2">
        <button type="button" onClick={() => writes.startNew(itemRef, writer.scope)} disabled={busy !== null} className={cx(buttonClass, "border border-border bg-card font-medium text-foreground hover:bg-surface-raised")}>Start again</button>
        <button type="button" onClick={() => writes.discard(itemRef)} disabled={busy !== null} className={cx(buttonClass, "text-muted-foreground hover:bg-surface-raised hover:text-foreground")}>Discard</button>
      </div>
    </div>;
  }
  // Edits since the send stay on the draft; a retry sends what was sent, never them.
  const edits = editedSinceSent(draft) ? " Your edits since then are kept but not sent with it." : "";
  if (draft.sent === "posted") return <p className="text-[11px] text-muted-foreground">Your answer is posted; Finish completes the rest without posting it again.{edits}</p>;
  if (draft.sent === "unknown") return <p className="text-[11px] text-muted-foreground">This may already be posted. Sending it again sends the same text under the same request, so it posts at most once.{edits}</p>;
  return null;
}

const OUTCOME_LABEL: Record<WriteResult["status"], string> = { ok: "Done", conflict: "Item changed", partial: "Partly written", unknown: "Outcome unknown", error: "Not written" };

/** The last write's result for an item; shown outside the reply box, so it outlives it. */
export function WriteOutcome({ itemRef, className = "mx-5 mb-4" }: { itemRef: string; className?: string }) {
  const { result } = useWriteEntry(itemRef);
  const warning = result && (result.wroteAs || result.notified === "failed");
  const tone = !result ? "" : result.status === "ok" && !warning ? "border-success/40 text-success" : result.status === "partial" || result.status === "unknown" || warning ? "border-warning/40 text-warning-text" : "border-destructive/40 text-destructive-text";
  return <div aria-live="polite" role="status" className={result ? className : undefined}>
    {result ? <div className={cx("flex items-start gap-2 rounded-lg border px-3 py-2 text-xs", tone)}>
      <p className="min-w-0 flex-1">
        {/* A reply reports its Kata and delivery outcomes separately. */}
        {result.notified && result.status === "ok" && !result.wroteAs ? null : <span className="font-medium">{result.wroteAs ? "Written as another actor" : OUTCOME_LABEL[result.status]}: </span>}
        {outcomeMessage(result)}
        {result.status === "conflict" && result.fresh ? <span className="block opacity-80">Kata now has revision {result.fresh.revision}{result.fresh.attention ? `, ${result.fresh.attention}` : ", no attention flag"}.</span> : null}
      </p>
      <button type="button" onClick={() => writes.dismiss(itemRef)} aria-label="Dismiss" className="-my-0.5 shrink-0 rounded p-0.5 opacity-70 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <Glyph name="close" className="size-3" />
      </button>
    </div> : null}
  </div>;
}

/** A titled section of an item's detail, below the card. */
export function CardSection({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return <section className="border-t border-border px-5 py-4">
    <div className="mb-2 flex items-baseline justify-between gap-3">
      <h3 className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">{title}</h3>
      {aside ? <span className="text-[11px] text-muted-foreground">{aside}</span> : null}
    </div>
    {children}
  </section>;
}

/** A comment as the card shows it; `id` is its UID, which `decision.answer_id` names. */
export type CardComment = { id?: string | null | undefined; author: string; body: string; at: string | null };

/**
 * The annotate view, in a chunk of its own: it needs bb's code view (Pierre), which bb then
 * fetches only when a card you can reply to shows its description, not for every page load.
 */
const AnnotatedBody = lazy(() => import("./annotate.tsx").then(module => ({ default: module.AnnotatedBody })));

/** Shows the description as Markdown when the annotate view cannot load or crashes, saying so. */
class AnnotateBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override render() {
    if (!this.state.failed) return this.props.children;
    return <>
      <p className="mb-2 text-[11px] text-warning-text">The annotate view could not load here, so notes on lines are off. Your reply above still works.</p>
      {this.props.fallback}
    </>;
  }
}

/**
 * Where notes on a card's description go, or null: only a card you can reply to now takes them,
 * and they go into its reply draft. `writer` is the one the page passes the card.
 */
export function annotateTarget(item: CardItem, decision: Decision | null, writer: Writer | null): AnnotateTarget | null {
  if (!decision || !writer || replyMode(item, decision, writer) !== "reply") return null;
  return { itemRef: item.ref, writer, target: targetFor(item, decision) };
}

/**
 * The item's body and its comments, oldest first, every one shown as plain history. The comment
 * a decision's `answer_id` names is marked as its answer. The body shows as Markdown; on a card you
 * can reply to, it also shows as source lines to annotate (the default there), and a toggle
 * switches between the two.
 */
export function CardText({ body, comments, commentsTruncated, ago, annotate = null, answerId = null }: {
  body: string | null; comments: readonly CardComment[]; commentsTruncated: boolean;
  /** Formats a comment's time ("4m ago"). */
  ago: (at: string | null) => string;
  /** Where notes on the body go (see `annotateTarget`); null shows the body only as Markdown. */
  annotate?: AnnotateTarget | null;
  /** The UID of the comment a decision records as its answer. */
  answerId?: string | null;
}) {
  const [view, setView] = useState<"annotate" | "rendered">("annotate");
  const notes = useNoteCount(annotate?.itemRef ?? null);
  const described = !!body?.trim();
  // Notes stay reviewable and removable even when the description is gone.
  const annotating = annotate !== null && (described || notes > 0);
  const toggle = annotating && described ? <span role="group" aria-label="Show the description" className="inline-flex rounded-md border border-border p-0.5">
    {(["annotate", "rendered"] as const).map(each => <button key={each} type="button" aria-pressed={view === each} onClick={() => setView(each)}
      className={cx("min-h-8 rounded px-2.5 text-[11px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-6", view === each ? "bg-surface-raised text-foreground" : "text-muted-foreground hover:text-foreground")}>
      {each === "annotate" ? "Annotate" : "Rendered"}
    </button>)}
  </span> : null;
  return <>
    <CardSection title="Description" aside={toggle}>
      {annotating && (view === "annotate" || !described)
        ? <AnnotateBoundary fallback={described ? <Markdown content={body!} className="text-sm" /> : <p className="text-xs text-muted-foreground">No description.</p>}>
          <Suspense fallback={described ? <Markdown content={body!} className="text-sm" /> : null}><AnnotatedBody body={body ?? ""} annotate={annotate!} /></Suspense>
        </AnnotateBoundary>
        : body?.trim() ? <Markdown content={body} className="text-sm" /> : <p className="text-xs text-muted-foreground">No description.</p>}
    </CardSection>
    <CardSection title="Comments" aside={comments.length ? `${comments.length}${commentsTruncated ? "+" : ""}` : null}>
      {comments.length > 0 ? <ol className="space-y-3">{comments.map((comment, index) => {
        const isAnswer = Boolean(answerId && comment.id === answerId);
        return <li key={comment.id ?? index} className={cx("rounded-lg px-3 py-2", isAnswer ? "border border-primary/40 bg-card" : "bg-surface-recessed/60")}>
          <p className="mb-1 flex items-baseline justify-between gap-2 text-[11px] text-muted-foreground">
            <span><span className="font-medium text-foreground">{comment.author || "unknown"}</span>{isAnswer ? <span className="ml-1.5 rounded-full border border-primary/50 px-1.5 text-[10px] font-medium text-foreground">Answer</span> : null}</span>
            <span title={comment.at ?? undefined}>{ago(comment.at)}</span>
          </p>
          <Markdown content={comment.body} className="text-sm" />
        </li>;
      })}</ol> : <p className="text-xs text-muted-foreground">No comments.</p>}
    </CardSection>
  </>;
}

/** What the reply preview says goes before the reply box's text. */
export function notesSummary(onLines: number, onDocs: number): string {
  const count = (n: number) => n === 1 ? "1 note" : `${n} notes`;
  if (onDocs === 0) return `${count(onLines)} on the description go first, each after the lines it quotes`;
  if (onLines === 0) return `${count(onDocs)} on linked documents go first, each after its reference and excerpt`;
  return `${count(onLines)} on the description, then ${count(onDocs)} on linked documents, go first`;
}
