import { experimental_FilePreview as FilePreview, Markdown, type ExperimentalFilePreviewFile, type ExperimentalLiveFileTarget, type PluginFileOpenerProps } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cx } from "./glyphs.tsx";
import { cardsForDoc, cardsVersion, docKey, docKind, excerptOf, markdownPlace, meaningfulElement, openedRecord, selectorFor, sourceFor, subscribeCards, type CardForNotes, type DocKind } from "./linked.ts";
import { useWriteEntry } from "./react.ts";
import { newRequestId, notesOf, referenceOf, writes, type Annotation, type NoteSource } from "./store.ts";

export { DOC_VIEWER_ID, DOC_VIEWER_TITLE } from "./linked.ts";

/** A selection in the document, with where it is, waiting for its note. */
type Picked = { excerpt: string; at: NoteSource["at"]; start: number; end: number };

const smallButton = "inline-flex min-h-7 items-center rounded-md px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

/**
 * "Annotate for card": a linked Markdown or HTML document in bb's file preview, where you select
 * text and add a note. The note joins the reply draft of the card that opened the document (its
 * Annotate button), as a compact reference (lines or a CSS selector) and a short excerpt. HTML
 * shows in a sandboxed frame with no scripts. A plugin `fileOpener` with no extensions: only the
 * card opens files with it.
 */
export function DocNotesViewer({ path, source }: PluginFileOpenerProps) {
  useSyncExternalStore(subscribeCards, cardsVersion);
  const key = docKey({ kind: source.kind, threadId: source.threadId, path });
  const kind = docKind(path);
  const opened = key ? openedRecord(key) : null;
  const target: ExperimentalLiveFileTarget | null = opened?.target
    ?? (source.kind === "thread-storage" && source.threadId ? { kind: "thread-storage", threadId: source.threadId, path }
      : source.kind === "host" && source.experimental_hostId ? { kind: "host", hostId: source.experimental_hostId, path } : null);
  const { card: found, choices } = key ? cardsForDoc(key) : { card: null, choices: [] };
  const [chosen, setChosen] = useState<string | null>(null);
  const card = (chosen ? choices.find(each => each.ref === chosen) : null) ?? found;
  const [picked, setPicked] = useState<Picked | null>(null);
  const content = useRef<string | null>(null);

  const pick = useCallback((text: string, element: Element | null, unique: ((selector: string) => boolean) | null) => {
    const excerpt = excerptOf(text);
    if (!excerpt) return;
    if (kind === "markdown" && content.current !== null) {
      const place = markdownPlace(content.current, text);
      setPicked(place.kind === "lines" ? { excerpt, at: { kind: "lines" }, start: place.start, end: place.end } : { excerpt, at: place, start: 0, end: 0 });
    } else if (kind === "html" && element) {
      setPicked({ excerpt, at: { kind: "selector", selector: selectorFor(meaningfulElement(element), unique ?? undefined) }, start: 0, end: 0 });
    } else setPicked({ excerpt, at: { kind: "excerpt", why: "its place could not be read" }, start: 0, end: 0 });
  }, [kind]);

  if (!target || !key || !kind) return <p className="p-4 text-sm text-muted-foreground">This viewer annotates Markdown and HTML files a decision card links. Open it from the card's Annotate button.</p>;
  return <div className="flex h-full min-h-0 flex-col">
    <NoteBar docKey={key} path={path} card={card} choices={choices} onChoose={setChosen} picked={picked} onDone={() => setPicked(null)} />
    <div className="min-h-0 flex-1">
      <FilePreview target={target} renderPreview={file => <DocBody kind={kind} file={file} onContent={text => { content.current = text; }} onPick={pick} />} />
    </div>
  </div>;
}

/**
 * The document's Preview body: Markdown as bb renders it, HTML in a frame that runs no scripts
 * (same origin, so the selection can be read). A selection is picked when the mouse or a key lifts.
 */
function DocBody({ kind, file, onContent, onPick }: {
  kind: DocKind; file: ExperimentalFilePreviewFile; onContent: (text: string) => void;
  onPick: (text: string, element: Element | null, unique: ((selector: string) => boolean) | null) => void;
}) {
  onContent(file.content);
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const read = (doc: Document) => {
    const selection = doc.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
    const text = selection.toString();
    if (!text.trim()) return;
    const node = selection.getRangeAt(0).commonAncestorContainer;
    const element = node.nodeType === 1 ? node as Element : node.parentElement;
    if (kind === "markdown" && (!element || !box.current?.contains(element))) return;
    onPick(text, element, kind === "html" ? selector => { try { return doc.querySelectorAll(selector).length === 1; } catch { return false; } } : null);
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
      const listener = () => read(doc);
      doc.addEventListener("mouseup", listener);
      doc.addEventListener("keyup", listener);
      detach = () => { doc.removeEventListener("mouseup", listener); doc.removeEventListener("keyup", listener); };
    };
    iframe.addEventListener("load", attach);
    attach();
    return () => { iframe.removeEventListener("load", attach); detach(); };
  }, [kind, file.content]);
  if (kind === "html") {
    // Relative images and styles resolve next to the file; no `allow-scripts`, so the report's own code never runs.
    const html = /<head[\s>]/i.test(file.content) ? file.content.replace(/<head([\s>])/i, `<head$1<base href="${file.url.replace(/"/g, "&quot;")}">`) : `<base href="${file.url.replace(/"/g, "&quot;")}">${file.content}`;
    return <iframe ref={frame} title="Document" sandbox="allow-same-origin" srcDoc={html} className="size-full border-0 bg-white" />;
  }
  return <div ref={box} onMouseUp={() => read(document)} onKeyUp={() => read(document)} className="h-full overflow-y-auto p-4 select-text">
    <Markdown content={file.content} className="text-sm" />
  </div>;
}

/**
 * The bar above the document: which card the notes go to (a picker when no card opened it), the
 * selection waiting for its note, and the notes on this document already in that card's reply.
 */
function NoteBar({ docKey: key, path, card, choices, onChoose, picked, onDone }: {
  docKey: string; path: string; card: CardForNotes | null; choices: CardForNotes[]; onChoose: (ref: string) => void; picked: Picked | null; onDone: () => void;
}) {
  return <div className="max-h-[45%] shrink-0 space-y-2 overflow-y-auto border-b border-border bg-card px-3 py-2 text-xs">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-medium text-foreground">Notes for card</span>
      {choices.length > 0 ? <select value={card?.ref ?? ""} onChange={event => onChoose(event.target.value)} aria-label="Card the notes go to"
        className="min-w-0 max-w-full flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground">
        {card ? null : <option value="" disabled>Pick a card…</option>}
        {choices.map(each => <option key={each.ref} value={each.ref}>{each.ref} · {each.title}</option>)}
      </select> : <span className="text-muted-foreground">No card you can reply to is open. Open the card (Tasks → Decisions, or Mission control), then use Annotate on its link.</span>}
    </div>
    {card ? <CardNotes card={card} docKey={key} path={path} picked={picked} onDone={onDone} /> : null}
  </div>;
}

function CardNotes({ card, docKey: key, path, picked, onDone }: { card: CardForNotes; docKey: string; path: string; picked: Picked | null; onDone: () => void }) {
  const { draft, busy } = useWriteEntry(card.ref);
  const [note, setNote] = useState("");
  useEffect(() => setNote(""), [picked]);
  const source = (at: NoteSource["at"]) => sourceFor(card, key, path, at);
  const here = notesOf(draft).filter(each => each.source?.path === path);
  const add = () => {
    if (!picked || !note.trim()) return;
    const annotation: Annotation = { id: newRequestId(), start: picked.start, end: picked.end, quote: picked.excerpt, note: note.trim(), source: source(picked.at) };
    writes.annotate(card.ref, list => [...list, annotation], card.scope, card.target);
    onDone();
  };
  const remove = (id: string) => writes.annotate(card.ref, list => list.filter(each => each.id !== id), card.scope, card.target);
  return <>
    {picked ? <div className="space-y-1.5 rounded-md border border-border bg-background p-2" role="group" aria-label="New note">
      <p className="font-mono text-[11px] text-muted-foreground wrap-anywhere">{referenceOf(source(picked.at), picked)}</p>
      <blockquote className="border-l-2 border-border pl-2 text-foreground wrap-anywhere">“{picked.excerpt}”</blockquote>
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
