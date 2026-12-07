import { experimental_FilePreview as FilePreview, experimental_usePluginId as usePluginId, Markdown, type ExperimentalFilePreviewFile, type ExperimentalLiveFileTarget, type PluginFileOpenerProps } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cx } from "./glyphs.tsx";
import { cardFor, cardsVersion, choicesFor, docKey, docKind, excerptOf, isDocNote, markdownPlace, meaningfulElement, openedRecord, selectorFor, sourceFor, subscribeCards, tabKey, type CardForNotes, type DocKind } from "./linked.ts";
import { useWriteEntry } from "./react.ts";
import { linkedQuote, newRequestId, notesOf, referenceOf, writes, type Annotation, type NoteDoc, type NoteSource } from "./store.ts";

export { DOC_VIEWER_ID, DOC_VIEWER_TITLE } from "./linked.ts";

/** A selection in the document, waiting for its note, for the card it was made for. */
type Picked = { ref: string; excerpt: string; at: NoteSource["at"]; start: number; end: number };

/**
 * The report as static markup: parsed inertly (nothing runs or loads while parsing), with a
 * policy that loads nothing as the head's first child, and without what could move or reload the
 * frame (scripts, `base`, `meta refresh`), then serialized again.
 */
const STATIC_ONLY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
function staticHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const node of Array.from(doc.querySelectorAll("script, base, meta[http-equiv]"))) {
    if (node.tagName !== "META" || /refresh|content-security-policy/i.test(node.getAttribute("http-equiv") ?? "")) node.remove();
  }
  const policy = doc.createElement("meta");
  policy.setAttribute("http-equiv", "Content-Security-Policy");
  policy.setAttribute("content", STATIC_ONLY);
  doc.head.prepend(policy);
  return `${doc.doctype ? "<!doctype html>" : ""}${doc.documentElement.outerHTML}`;
}

const smallButton = "inline-flex min-h-7 items-center rounded-md px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

/**
 * "Annotate for card": a linked Markdown or HTML document in bb's file preview, where you select
 * text and add a note. The note joins the reply draft of the card whose Annotate opened the
 * document, or of a card you pick for that open, as a compact reference (lines or a CSS selector)
 * and a short excerpt. HTML shows as static markup in a sandboxed frame. A plugin `fileOpener` with
 * no extensions: only the card opens files with it.
 */
export function DocNotesViewer({ path, source }: PluginFileOpenerProps) {
  useSyncExternalStore(subscribeCards, cardsVersion);
  // This plugin's tab for this file: an Annotate open from either plugin binds only its own tab.
  const tab = tabKey(usePluginId(), { kind: source.kind, threadId: source.threadId, path });
  const kind = docKind(path);
  const opened = tab ? openedRecord(tab) : null;
  const target: ExperimentalLiveFileTarget | null = opened?.target
    ?? (source.kind === "thread-storage" && source.threadId ? { kind: "thread-storage", threadId: source.threadId, path }
      : source.kind === "host" && source.experimental_hostId ? { kind: "host", hostId: source.experimental_hostId, path } : null);
  const doc: NoteDoc | null = target?.kind === "thread-storage" ? target : target?.kind === "host" ? { kind: "host", hostId: target.hostId, path: target.path } : null;
  // A pick counts for the Annotate open it was made under: a later Annotate wins over it.
  const [picked, setPicked] = useState<{ ref: string; open: number | null } | null>(null);
  const card = tab ? cardFor(tab, picked) : null;
  const choices = tab ? choicesFor({ kind: source.kind, threadId: source.threadId, path }) : [];
  const [selection, setSelection] = useState<Picked | null>(null);
  const content = useRef<string | null>(null);
  const cardRef = useRef<string | null>(null);
  cardRef.current = card?.ref ?? null;

  const pick = useCallback((text: string, element: Element | null, resolves: ((selector: string, element: Element) => boolean) | null) => {
    const ref = cardRef.current;
    const excerpt = excerptOf(text);
    if (!ref || !excerpt) return;
    if (kind === "markdown" && content.current !== null) {
      const place = markdownPlace(content.current, text);
      setSelection(place.kind === "lines" ? { ref, excerpt, at: { kind: "lines" }, start: place.start, end: place.end } : { ref, excerpt, at: place, start: 0, end: 0 });
      return;
    }
    const block = kind === "html" && element && resolves ? meaningfulElement(element) : null;
    const selector = block ? selectorFor(block, candidate => resolves!(candidate, block)) : null;
    setSelection({ ref, excerpt, at: selector ? { kind: "selector", selector } : { kind: "excerpt", why: "its element could not be named" }, start: 0, end: 0 });
  }, [kind]);

  if (!target || !tab || !kind || !doc) return <p className="p-4 text-sm text-muted-foreground">This viewer annotates Markdown and HTML files a decision card links. Open it from the card's Annotate button.</p>;
  return <div className="flex h-full min-h-0 flex-col">
    <div className="max-h-[45%] shrink-0 space-y-2 overflow-y-auto border-b border-border bg-card px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">Notes for card</span>
        {choices.length > 0 || card ? <select value={card?.ref ?? ""} onChange={event => { setPicked({ ref: event.target.value, open: opened?.open ?? null }); setSelection(null); }} aria-label="Card the notes go to"
          className="min-w-0 max-w-full flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground">
          {card ? null : <option value="" disabled>Pick a card…</option>}
          {card && !choices.some(each => each.ref === card.ref) ? <option value={card.ref}>{card.ref} · {card.title}</option> : null}
          {choices.map(each => <option key={each.ref} value={each.ref}>{each.ref} · {each.title}</option>)}
        </select> : <span className="text-muted-foreground">No card you can reply to is open. Open the card (Tasks → Decisions, or Mission control), then use Annotate on its link.</span>}
      </div>
      {card ? <CardNotes key={card.ref} card={card} doc={doc} selection={selection?.ref === card.ref ? selection : null} onDone={() => setSelection(null)} />
        : choices.length > 0 ? <p className="text-muted-foreground">Pick the card your notes go to, then select text below.</p> : null}
    </div>
    <div className="min-h-0 flex-1">
      <FilePreview target={target} renderPreview={file => <DocBody kind={kind} file={file} onContent={text => { content.current = text; }} onPick={pick} />} />
    </div>
  </div>;
}

/**
 * The document's Preview body: Markdown as bb renders it, HTML as static markup in a frame that
 * runs no scripts (same origin, so the selection can be read). Links in it only move within the
 * document. A selection is picked when the mouse or a key lifts.
 */
function DocBody({ kind, file, onContent, onPick }: {
  kind: DocKind; file: ExperimentalFilePreviewFile; onContent: (text: string) => void;
  onPick: (text: string, element: Element | null, resolves: ((selector: string, element: Element) => boolean) | null) => void;
}) {
  onContent(file.content);
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const read = (doc: Document) => {
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const text = selection.toString();
    if (!text.trim()) return;
    // The block the selection starts in, not the one around all of it.
    const node = selection.getRangeAt(0).startContainer;
    const element = node.nodeType === 1 ? node as Element : node.parentElement;
    if (kind === "markdown" && (!element || !box.current?.contains(element))) return;
    onPick(text, element, kind === "html" ? (selector, block) => { try { const found = doc.querySelectorAll(selector); return found.length === 1 && found[0] === block; } catch { return false; } } : null);
  };
  useEffect(() => {
    if (kind !== "html") return;
    const iframe = frame.current;
    if (!iframe) return;
    let detach = () => {};
    const attach = () => {
      detach();
      const doc = iframe.contentDocument;
      if (!doc) return;
      const lift = () => read(doc);
      // Nothing leaves the document: a `#part` link (an image map's area or SVG link too) scrolls
      // to it, any other link does nothing, and forms never submit.
      const click = (event: MouseEvent) => {
        const link = (event.target as Element | null)?.closest?.("a, area, [href]");
        if (!link) return;
        event.preventDefault();
        const href = link.getAttribute("href") ?? link.getAttributeNS("http://www.w3.org/1999/xlink", "href") ?? "";
        if (!href.startsWith("#") || href.length < 2) return;
        const id = decodeURIComponent(href.slice(1));
        (doc.getElementById(id) ?? doc.getElementsByName(id)[0])?.scrollIntoView({ block: "start" });
      };
      const submit = (event: Event) => event.preventDefault();
      doc.addEventListener("mouseup", lift);
      doc.addEventListener("keyup", lift);
      doc.addEventListener("click", click, true);
      doc.addEventListener("submit", submit, true);
      detach = () => { doc.removeEventListener("mouseup", lift); doc.removeEventListener("keyup", lift); doc.removeEventListener("click", click, true); doc.removeEventListener("submit", submit, true); };
    };
    iframe.addEventListener("load", attach);
    attach();
    return () => { iframe.removeEventListener("load", attach); detach(); };
  }, [kind, file.content]);
  if (kind === "html") return <iframe ref={frame} title="Document" sandbox="allow-same-origin" srcDoc={staticHtml(file.content)} className="size-full border-0 bg-white" />;
  return <div ref={box} onMouseUp={() => read(document)} onKeyUp={() => read(document)} className="h-full overflow-y-auto p-4 select-text">
    <Markdown content={file.content} className="text-sm" />
  </div>;
}

/** The selection waiting for its note, and the notes on this document already in the card's reply. */
function CardNotes({ card, doc, selection, onDone }: { card: CardForNotes; doc: NoteDoc; selection: Picked | null; onDone: () => void }) {
  const { draft, busy } = useWriteEntry(card.ref);
  const [note, setNote] = useState("");
  useEffect(() => setNote(""), [selection]);
  const source = (picked: Picked) => sourceFor(card, doc, picked.excerpt, picked.at);
  const key = docKey(doc);
  const here = notesOf(draft).filter(isDocNote).filter(each => docKey(each.source.doc) === key);
  const add = () => {
    if (!selection || !note.trim()) return;
    const from = source(selection);
    // The quote holds the reference too: a bundle built before sources still sends it.
    const annotation: Annotation = { id: newRequestId(), start: selection.start, end: selection.end, quote: linkedQuote(from, selection), note: note.trim(), source: from };
    writes.annotate(card.ref, list => [...list, annotation], card.scope, card.target);
    onDone();
  };
  const remove = (id: string) => writes.annotate(card.ref, list => list.filter(each => each.id !== id), card.scope, card.target);
  return <>
    {selection ? <div className="space-y-1.5 rounded-md border border-border bg-background p-2" role="group" aria-label="New note">
      <p className="font-mono text-[11px] text-muted-foreground wrap-anywhere">{referenceOf(source(selection), selection)}</p>
      <blockquote className="border-l-2 border-border pl-2 text-foreground wrap-anywhere">“{selection.excerpt}”</blockquote>
      <textarea value={note} onChange={event => setNote(event.target.value)} autoFocus rows={2} maxLength={6_000} disabled={busy !== null} placeholder="Your note on this"
        onKeyDown={event => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); add(); } if (event.key === "Escape") onDone(); }}
        className="w-full resize-y rounded-md border border-border bg-background px-2 py-1 text-sm text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      <div className="flex gap-1">
        <button type="button" onClick={add} disabled={!note.trim() || busy !== null} className={cx(smallButton, "bg-primary font-medium text-primary-foreground hover:opacity-90")}>Add note</button>
        <button type="button" onClick={onDone} className={cx(smallButton, "text-muted-foreground hover:bg-surface-raised hover:text-foreground")}>Cancel</button>
      </div>
    </div> : <p className="text-muted-foreground">Select text in the preview below, then add a note. It goes into {card.ref}'s reply, with where it is and a short excerpt.</p>}
    {here.length > 0 ? <ul className="space-y-1" aria-label="Notes on this document">{here.map(each => <li key={each.id} className="flex items-start gap-2">
      <span className="min-w-0 flex-1 wrap-anywhere"><span className="font-mono text-[11px] text-muted-foreground">{referenceOf(each.source!, each)}</span> · {each.note}</span>
      <button type="button" onClick={() => remove(each.id)} disabled={busy !== null} className={cx(smallButton, "min-h-6 text-muted-foreground hover:bg-surface-raised hover:text-foreground")}>Remove</button>
    </li>)}</ul> : null}
  </>;
}
