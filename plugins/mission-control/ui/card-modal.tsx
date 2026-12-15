import { UrlLink, useSdk } from "@get-bb/plugin-sdk/app";
import { CardGlyph } from "bb-kata-decision-card/glyphs.tsx";
import { annotateTarget, CardSection, CardText, DecisionPanel, WriteOutcome } from "bb-kata-decision-card/panel.tsx";
import { useWriteEntry } from "bb-kata-decision-card/react.ts";
import type { ReplyCall } from "bb-kata-decision-card/types.ts";
import { Component, useCallback, useEffect, useId, useMemo, useRef, useState, type ErrorInfo, type KeyboardEvent, type ReactNode } from "react";
import { z } from "zod";
import { WebText } from "bb-kata-decision-card/web-text.tsx";
import { Composer, type TaskActions } from "bb-kata-decision-card/composer.tsx";
import { loadCard, nextView, replyGate, replyVia, taskActions, taskReadOnly, type ReviewEntry, type TaskEntry, TASK_VIEW, type CallTaskView, type CardView } from "./card.ts";
import { ago, cx, type TaskViewLinks } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { focusBoard, focusLost, overlayOpen } from "./focus.ts";
import { ErrorBanner, SkeletonRows } from "./primitives.tsx";

const FOCUSABLE = "a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex='-1'])";
/**
 * Whether a key belongs to this dialog: pressed inside it (not in a menu bb portals elsewhere,
 * whose React events still bubble here), while no other overlay of bb's is open. Those overlays
 * own their focus and Esc until they close; shut ones (the phone sidebar, closed sheets) and
 * plain lists do not count.
 */
export function ownsKey(target: EventTarget | null, dialog: HTMLElement, root: Document = document): boolean {
  return target instanceof Node && dialog.contains(target) && !overlayOpen(root, dialog);
}

/**
 * Keep keyboard focus inside the dialog: Tab and Shift+Tab move through its controls in order
 * and wrap around. The dialog moves focus itself, because WebKit's own Tab skips buttons and
 * links unless the user turned that on, and would leave the dialog from its last text box.
 */
export function trapTab(event: KeyboardEvent<HTMLElement>, dialog: HTMLElement) {
  if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
  if (!ownsKey(event.target, dialog)) return;
  event.preventDefault();
  const items = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(element => element.getClientRects().length > 0);
  if (items.length === 0) { dialog.focus(); return; }
  const index = items.indexOf(document.activeElement as HTMLElement);
  const next = event.shiftKey ? (index <= 0 ? items.length - 1 : index - 1) : (index < 0 || index === items.length - 1 ? 0 : index + 1);
  items[next]!.focus();
}

/** A failure inside the modal stays there, with Retry and Close, instead of losing the board. */
class ModalBoundary extends Component<{ resetKey: string; onRetry: () => void; onClose: () => void; children: ReactNode }, { error: Error | null; resetKey: string }> {
  override state = { error: null as Error | null, resetKey: this.props.resetKey };
  static getDerivedStateFromError(error: unknown) { return { error: error instanceof Error ? error : new Error(String(error)) }; }
  static getDerivedStateFromProps(props: { resetKey: string }, state: { resetKey: string }) {
    return props.resetKey === state.resetKey ? null : { error: null, resetKey: props.resetKey };
  }
  override componentDidCatch(error: Error, info: ErrorInfo) { console.warn(`[mission-control] the card could not be shown: ${error.message}`, info.componentStack); }
  override render() {
    if (!this.state.error) return this.props.children;
    const button = "rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
    return <div className="p-5"><ErrorBanner title="The card could not be shown">
      <p className="break-words">{this.state.error.message}</p>
      <div className="mt-2 flex gap-2">
        <button type="button" className={button} onClick={() => { this.props.onRetry(); this.setState({ error: null }); }}>Retry</button>
        <button type="button" className={button} onClick={this.props.onClose}>Close</button>
      </div>
    </ErrorBanner></div>;
  }
}

/** Calls the task view's RPCs as this page's client; the output is checked by the card itself. */
function useCallTaskView(): CallTaskView {
  const sdk = useSdk();
  return useCallback((method, input) => sdk.plugins.callRpc({ pluginId: TASK_VIEW, method, input: input as Parameters<typeof sdk.plugins.callRpc>[0]["input"], outputSchema: z.unknown() }), [sdk]);
}

/** The card as the task view reads it, read again on demand; the last card stays shown meanwhile. */
function useCard(ref: string, enabled: boolean, fresh: boolean) {
  const call = useCallTaskView();
  const [view, setView] = useState<CardView>({ kind: "loading" });
  const [refreshing, setRefreshing] = useState(false);
  const latest = useRef(0);
  const load = useCallback(async (refresh: boolean) => {
    if (!enabled) return;
    const id = ++latest.current;
    setRefreshing(true);
    const next = await loadCard(call, ref, refresh);
    if (id !== latest.current) return;
    // A failed read again keeps the card already shown, marked, with Reply off until a read succeeds.
    setView(current => nextView(current, next));
    setRefreshing(false);
  }, [call, ref, enabled]);
  useEffect(() => { void load(fresh); return () => { latest.current++; }; }, [load, fresh]);
  return { call, view, refreshing, load };
}

/**
 * One decision card over the board: the whole card from the Kata task view (question, options,
 * recommendation, links, body, comments) with its reply box, full screen on a phone. Reply goes
 * through the task view's `reply`, the one write path; the board then reads Kata again, so an
 * answered card leaves Needs you. Drafts live in the card's shared store: one closed and opened
 * again keeps its text and request id. Without the task view the board's own copy shows read-only.
 */
export function CardModal({ entry, links, onClose, onReplied }: {
  entry: ReviewEntry; links: TaskViewLinks; onClose: () => void;
  /** A reply settled, whatever it did: the board reads Kata again, so an answered card leaves Needs you. */
  onReplied: () => void;
}) {
  const task = "itemRef" in entry ? entry : null;
  const ref = "ref" in entry ? entry.ref : entry.itemRef;
  const title = "title" in entry ? entry.title : entry.itemTitle ?? ref;
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const { call, view, refreshing, load } = useCard(ref, links.read, !!task);
  const now = Date.now();

  // Focus moves into the dialog (the board behind is inert, so Tab cannot leave it there; the
  // rest of bb stays reachable). On close it goes back to the card's button, found by its card as
  // WebKit does not focus a button on click; when a reply took the card off the board, to the
  // Needs you section, or the tile when no card is left.
  useEffect(() => {
    dialogRef.current?.focus();
    return () => {
      requestAnimationFrame(() => { focusBoard(document, ref); });
    };
  }, [ref]);
  // A control that held focus and went away (Retry once a read succeeds) leaves focus on the
  // page body, where Esc and Tab no longer reach the dialog: take it back to the dialog.
  useEffect(() => {
    if (focusLost(document)) dialogRef.current?.focus();
  });
  // Esc on the dialog closes it, unless an input method composes text or bb's overlay has it.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (event.key === "Escape" && !event.nativeEvent.isComposing && !event.defaultPrevented && ownsKey(event.target, dialog)) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    trapTab(event, dialog);
  };

  // After a reply, whatever it did: the board reads Kata again (an answered card leaves Needs
  // you) and the card is read again, so the modal shows what Kata now holds.
  const reply = useMemo(() => replyVia(call, () => {
    onReplied();
    void load(false);
  }), [call, onReplied, load]);

  // A new reply result is brought into view: on a phone the reply box sits far below it.
  const { result } = useWriteEntry(ref);
  const outcomeRef = useRef<HTMLDivElement>(null);
  const shownResult = useRef(result);
  useEffect(() => {
    if (result && result !== shownResult.current) outcomeRef.current?.scrollIntoView({ block: "nearest" });
    shownResult.current = result;
  }, [result]);

  const card = view.kind === "card" ? view.detail : null;
  const item = card?.item ?? null;
  const url = item?.url ?? ("url" in entry ? entry.url : entry.itemUrl);
  const cardHref = (task ? links.item : links.card)?.(ref) ?? null;

  // bb draws its sidebar button in a fixed row at the window's top left (the safe-area insets
  // plus --bb-app-chrome-row-height square). The modal keeps clear of it by layout, not by
  // stacking: on a phone the header starts right of that square; on wider screens the dialog
  // starts below its row.
  return <div className="fixed inset-0 z-50 flex items-stretch justify-center sm:items-center sm:p-6 sm:pt-[calc(env(safe-area-inset-top)+var(--bb-app-chrome-row-height,3rem))]">
    <div aria-hidden className="absolute inset-0 bg-background/70 backdrop-blur-[2px]" onClick={onClose} />
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
      onKeyDown={onKeyDown}
      className="relative flex h-full w-full flex-col bg-card outline-none pb-[env(safe-area-inset-bottom)] pt-[env(safe-area-inset-top)] sm:h-auto sm:max-h-[min(90vh,64rem,calc(100dvh-env(safe-area-inset-top)-var(--bb-app-chrome-row-height,3rem)-1.5rem))] sm:max-w-3xl sm:rounded-xl sm:border sm:border-border sm:pb-0 sm:pt-0 sm:shadow-2xl">
      <header className="flex items-start gap-2 border-b border-border py-3 pl-[calc(env(safe-area-inset-left)+var(--bb-app-chrome-row-height,3rem)+0.5rem)] pr-5 sm:pl-5">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-x-2 font-mono text-[11px] text-muted-foreground">
            <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-foreground">{task ? "Kata request" : "Decision"}</span>
            {ref}{item ? <span>· {item.status}</span> : null}
            {card?.state === "stale" ? <span className="text-warning-text">· stale</span> : null}
          </p>
          <h2 id={titleId} className="mt-1 text-base font-semibold leading-snug text-foreground wrap-anywhere"><WebText text={item?.title ?? title} /></h2>
          {entry.initiativeTitle ? <p className="mt-0.5 text-xs text-muted-foreground wrap-anywhere">{entry.initiativeTitle}</p> : null}
        </div>
        {links.read ? <button type="button" onClick={() => { if (!refreshing) void load(true); }} aria-disabled={refreshing} aria-label="Read the card again"
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:opacity-60 sm:size-8">
          <Glyph name="refresh" className={cx("size-4", refreshing && "motion-safe:animate-spin")} />
        </button> : null}
        <button type="button" onClick={onClose} aria-label="Close (Esc)"
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-raised hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:size-8">
          <CardGlyph name="close" className="size-4" />
        </button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <ModalBoundary resetKey={`${ref}/${view.kind}`} onRetry={() => { void load(true); }} onClose={onClose}>
          {!links.known ? <SkeletonRows rows={6} />
            : !links.read ? <BoardCopy entry={entry} why={task ? "Tasks is unavailable. This request is read-only." : "Install the Kata task view plugin to see the whole card and reply from here. You can also answer in the decision thread."} />
            : view.kind === "loading" ? <SkeletonRows rows={6} />
            : view.kind === "unavailable" ? <BoardCopy entry={entry} why={view.message} retry={view.reason === "no-task-view" ? null : () => { void load(true); }} />
            : <div className="pt-4">
              {view.failure ? <div className="mx-5 mb-4"><ErrorBanner tone="warning" title="The card could not be read again · showing the last copy, read-only">
                {view.failure}
                <button type="button" onClick={() => { if (!refreshing) void load(true); }} aria-disabled={refreshing} className="mt-2 block rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-raised aria-disabled:opacity-60">{refreshing ? "Reading…" : "Retry"}</button>
              </ErrorBanner></div> : null}
              {view.detail.state === "error" && view.detail.error ? <div className="mx-5 mb-4"><ErrorBanner tone="warning" title={`Kata could not be read · showing the card from ${ago(view.detail.fetchedAt, now)}`}>{view.detail.error.message}</ErrorBanner></div> : null}
              <div ref={outcomeRef} className="scroll-mt-4"><WriteOutcome itemRef={view.detail.item.ref} /></div>
              {task ? <TaskPanel entry={task} view={view} enabled={links.taskWrites} actions={taskActions(call, task, view.detail.item, () => {
                onReplied();
                void load(true);
              })} /> : view.detail.decision
                ? <GatedPanel view={view} canReply={links.reply} reply={reply} onAnnotateOpen={onClose} />
                : <p className="mx-5 mb-4 rounded-lg border border-warning/40 p-3 text-xs text-warning-text">The Kata task view does not read this item as a decision card, so it cannot be answered here. Check that both plugins use the same <code className="font-mono">decisionLabel</code>.</p>}
              <CardText body={view.detail.body} comments={view.detail.comments} commentsTruncated={view.detail.commentsTruncated} ago={at => ago(at, now)}
                annotate={task ? null : annotateTarget(view.detail.item, view.detail.decision, replyGate(view, links.reply).writer)} />
              {task && view.detail.links?.length ? <CardSection title="Links">
                {view.detail.links.map(link => <p key={`${link.type}:${link.direction}:${link.ref}`} className="text-xs wrap-anywhere">
                  {link.type} {link.direction === "out" ? "→" : "←"} {links.item ? <a className="underline" href={links.item(link.ref)}>{link.ref}</a> : link.ref} {link.title ? <WebText text={link.title} /> : null}
                </p>)}
              </CardSection> : null}
            </div>}
        </ModalBoundary>
      </div>
      {cardHref || url ? <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border px-5 py-2 text-[11px] text-muted-foreground">
        {cardHref ? <a href={cardHref} className="inline-flex min-h-9 items-center hover:text-foreground hover:underline sm:min-h-0">Open in Tasks</a> : null}
        {url ? <UrlLink href={url} title="Opens this card in Kata's own web UI, in your browser" className="ml-auto inline-flex min-h-9 items-center gap-1 hover:text-foreground hover:underline sm:min-h-0">
          Open in Kata web UI<Glyph name="external" className="size-3" />
        </UrlLink> : null}
      </footer> : null}
    </div>
  </div>;
}

/** The board's own copy of the card (its question), read-only, with why the full card is missing. */
function BoardCopy({ entry, why, retry = null }: { entry: ReviewEntry; why: string; retry?: (() => void) | null }) {
  return <div className="space-y-4 p-5">
    <section aria-label="Request" className="rounded-xl border border-destructive/40 bg-surface-destructive/60 p-4">
      <span className="inline-flex items-center gap-1 rounded bg-surface-destructive px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-destructive-text">
        <Glyph name="warning" className="size-3" />Needs you
      </span>
      <p className="mt-2 text-base font-medium leading-snug text-foreground wrap-anywhere"><WebText text={"reason" in entry ? entry.reason : entry.question ?? entry.title} /></p>
    </section>
    <ErrorBanner tone="warning" title="Showing the board's copy only">
      {why}
      {retry ? <button type="button" onClick={retry} className="mt-2 block rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-raised">Retry</button> : null}
    </ErrorBanner>
  </div>;
}

/**
 * The card, with Reply only when the task view says it can reply now and this read has a writer.
 * Annotate on a linked document closes the modal once bb takes the open, so bb's file preview is
 * not behind it; the viewer keeps the card the open came from.
 */
function GatedPanel({ view, canReply, reply, onAnnotateOpen }: { view: Extract<CardView, { kind: "card" }>; canReply: boolean; reply: ReplyCall; onAnnotateOpen: () => void }) {
  const { writer, why } = replyGate(view, canReply);
  return <DecisionPanel item={view.detail.item} decision={view.detail.decision!} writer={writer} writesOff={why} reply={reply} description={view.detail.body} onAnnotateOpen={onAnnotateOpen} />;
}

function TaskPanel({ entry, view, enabled, actions }: {
  entry: TaskEntry; view: Extract<CardView, { kind: "card" }>; enabled: boolean; actions: TaskActions;
}) {
  const { item, writer } = view.detail;
  const why = taskReadOnly(entry, view, enabled);
  return <section aria-label="Request" className="mx-5 mb-4 rounded-xl border border-destructive/40 bg-surface-destructive/60 p-4 wrap-anywhere">
    <p className="font-mono text-[11px] text-muted-foreground">{item.attention ?? "No attention flag"} · revision {item.revision ?? "?"}</p>
    {item.attentionMessage ? <p className="mt-2 text-sm font-medium leading-snug text-foreground"><WebText text={item.attentionMessage} /></p> : null}
    {why ? <p role="status" className="mt-2 text-xs text-muted-foreground">{why}</p>
      : writer ? <Composer item={item} writer={writer} actions={actions} /> : null}
  </section>;
}
