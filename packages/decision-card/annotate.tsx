import { experimental_useCodeTheme as useCodeTheme } from "@get-bb/plugin-sdk/app";
import type { DiffsThemeNames, FileContents, LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import { File, type FileOptions } from "@pierre/diffs/react";
import { useCallback, useMemo, useState, type CSSProperties } from "react";
import { cx } from "./glyphs.tsx";
import { useWriteEntry } from "./react.ts";
import { byPlace, headingAbove, linesOf, matchesOf, newRequestId, notesOf, onDescription, placeAnnotation, writes, type Annotation, type DraftTarget } from "./store.ts";
import type { Writer } from "./types.ts";

/** What annotating a card's description writes to: the card's reply draft, as Reply would bind it. */
export type AnnotateTarget = { itemRef: string; writer: Writer; target: DraftTarget };

/** What Pierre draws under a line: one of your notes, or the bar that turns a picked range into one. */
type Slot = { kind: "note"; id: string } | { kind: "pick"; start: number; end: number };

const rangeLabel = (start: number, end: number) => start === end ? `Line ${start}` : `Lines ${start}–${end}`;
const ordered = (range: SelectedLineRange) => ({ start: Math.min(range.start, range.end), end: Math.max(range.start, range.end) });

const smallButton = "inline-flex min-h-9 items-center rounded-md px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:min-h-7";

/**
 * The card's description as source lines in bb's code view (Pierre), where you pick a line or a
 * range by tapping or dragging the line numbers and attach a note to it. Notes live on the reply
 * draft; Reply sends each one's lines as a quote, then the note, before your overall reply.
 */
export function AnnotatedBody({ body, annotate }: { body: string; annotate: AnnotateTarget }) {
  const { itemRef, writer, target } = annotate;
  const { draft, busy } = useWriteEntry(itemRef);
  const theme = useCodeTheme();
  const [picked, setPicked] = useState<SelectedLineRange | null>(null);
  const [dragging, setDragging] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const edit = useCallback((change: (annotations: Annotation[]) => Annotation[]) => writes.annotate(itemRef, change, writer.scope, target), [itemRef, writer.scope, target.round, target.question, target.binding]);

  const file = useMemo<FileContents>(() => ({ name: "description.md", contents: body, cacheKey: `kata-card:${itemRef}:${body.length}:${hash(body)}` }), [itemRef, body]);
  // In the order Reply sends them: under their last line, by that line, then by their first.
  const placed = notesOf(draft).filter(onDescription).flatMap(annotation => { const at = placeAnnotation(body, annotation); return at ? [{ annotation, at }] : []; }).sort((a, b) => byPlace(a.at, b.at));
  // Notes whose lines are gone (or now match in two places equally near), in the order Reply sends them.
  const detached = notesOf(draft).filter(annotation => onDescription(annotation) && placeAnnotation(body, annotation) === null).sort(byPlace);
  // Pierre redraws its annotation rows when this list changes, so it changes only when a note
  // moves, appears or goes, never while you type one (each note reads its text from the draft).
  const pick = picked && !dragging && busy === null ? ordered(picked) : null;
  const layout = placed.flatMap(each => each.at ? [`${each.annotation.id}@${each.at.end}`] : []).join(",") + (pick ? `|${pick.start}-${pick.end}` : "");
  const lineAnnotations = useMemo<LineAnnotation<Slot>[]>(() => [
    ...placed.flatMap(each => each.at ? [{ lineNumber: each.at.end, metadata: { kind: "note" as const, id: each.annotation.id } }] : []),
    ...(pick ? [{ lineNumber: pick.end, metadata: { kind: "pick" as const, start: pick.start, end: pick.end } }] : []),
  ], [layout]);

  // bb's code theme, once its document has resolved: a custom theme's name means nothing to the
  // code view before then, so until it has, the code view keeps its own default.
  const resolved = theme.theme;
  const options = useMemo<FileOptions<Slot>>(() => ({
    ...resolved ? { theme: resolved.name as DiffsThemeNames, themeType: resolved.type } : { themeType: theme.mode },
    overflow: "wrap",
    disableFileHeader: true,
    enableLineSelection: busy === null,
    lineHoverHighlight: "number",
    onLineSelectionStart: range => { setDragging(true); setPicked(range); },
    onLineSelectionChange: range => setPicked(range),
    onLineSelectionEnd: range => { setDragging(false); setPicked(range); },
  }), [resolved?.name, resolved?.type, theme.mode, busy]);

  const add = (start: number, end: number) => {
    const id = newRequestId();
    edit(annotations => [...annotations, { id, start, end, quote: linesOf(body, start, end), note: "" }]);
    setPicked(null);
    setEditing(id);
  };
  const remove = (id: string) => { edit(annotations => annotations.filter(each => each.id !== id)); if (editing === id) setEditing(null); };
  const done = (id: string) => {
    // A note left empty is dropped: it would send nothing.
    edit(annotations => annotations.filter(each => each.id !== id || each.note.trim() !== ""));
    setEditing(null);
  };

  const renderAnnotation = useCallback((slot: LineAnnotation<Slot>) => {
    const meta = slot.metadata;
    if (!meta) return null;
    if (meta.kind === "pick") return <PickBar body={body} start={meta.start} end={meta.end} onAdd={() => add(meta.start, meta.end)} onCancel={() => setPicked(null)}
      onExtend={start => setPicked({ start, end: meta.end })} />;
    return <NoteSlot itemRef={itemRef} id={meta.id} body={body} editing={editing === meta.id} onEdit={() => setEditing(meta.id)} onDone={() => done(meta.id)} onRemove={() => remove(meta.id)} onChange={note => edit(annotations => annotations.map(each => each.id === meta.id ? { ...each, note } : each))} />;
  }, [itemRef, body, editing, edit]);

  return <div className="space-y-2">
    {body.trim() ? <p className="text-[11px] text-muted-foreground">Tap or drag the line numbers to pick lines, then add a note. Reply sends each note after the lines it quotes, before your reply.</p> : null}
    {body.trim() ? <div className="overflow-hidden rounded-lg border border-border" style={{ "--diffs-font-size": "12.5px", "--diffs-line-height": "19px" } as CSSProperties}>
      <File file={file} options={options} selectedLines={picked} lineAnnotations={lineAnnotations} renderAnnotation={renderAnnotation} />
    </div> : <p className="text-xs text-muted-foreground">No description.</p>}
    {detached.length > 0 ? <div className="space-y-2 rounded-lg border border-warning/40 p-3" role="group" aria-label="Notes on text no longer in the description">
      <p className="text-xs text-warning-text">The description changed: {detached.length === 1 ? "this note's lines are" : "these notes' lines are"} no longer in it, or now appear in more than one place. Reply still sends {detached.length === 1 ? "it" : "them"} after the notes above, quoting the lines you picked; remove {detached.length === 1 ? "it" : "them"} if that no longer fits.</p>
      {detached.map(annotation => <NoteSlot key={annotation.id} itemRef={itemRef} id={annotation.id} body={body} editing={editing === annotation.id} detached
        onEdit={() => setEditing(annotation.id)} onDone={() => done(annotation.id)} onRemove={() => remove(annotation.id)}
        onChange={note => edit(annotations => annotations.map(each => each.id === annotation.id ? { ...each, note } : each))} />)}
    </div> : null}
  </div>;
}

/**
 * The bar under a picked range: turn it into a note, or let it go. Lines with no text take no
 * note (the reply would quote nothing). Text that appears more than once in the description would
 * not say which item the note is about, so the bar says so and offers to start the pick at the
 * item's heading or numbered line; the pick stays as you made it unless you take that.
 */
function PickBar({ body, start, end, onAdd, onCancel, onExtend }: { body: string; start: number; end: number; onAdd: () => void; onCancel: () => void; onExtend: (start: number) => void }) {
  const text = linesOf(body, start, end);
  const blank = text.trim() === "";
  const repeats = blank ? 0 : matchesOf(body, text).length;
  const heading = repeats > 1 ? headingAbove(body, start) : null;
  return <div className="space-y-2 border-y border-border bg-card px-3 py-2 font-sans" role="group" aria-label={`${rangeLabel(start, end)} picked`}>
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs font-medium text-foreground">{rangeLabel(start, end)}</span>
      <button type="button" onClick={onAdd} disabled={blank} className={cx(smallButton, "bg-primary font-medium text-primary-foreground hover:opacity-90")}>Add note</button>
      <button type="button" onClick={onCancel} className={cx(smallButton, "text-muted-foreground hover:bg-surface-raised hover:text-foreground")}>Cancel</button>
    </div>
    {blank ? <p className="text-[11px] text-muted-foreground">These lines have no text to quote; pick lines with text.</p> : null}
    {repeats > 1 ? <div className="flex flex-wrap items-center gap-2 text-[11px] text-warning-text">
      <span>This text appears {repeats} times; extend the selection to include the item's heading so the reply is clear.</span>
      {heading !== null ? <button type="button" onClick={() => onExtend(heading)} className={cx(smallButton, "border border-border bg-background font-medium text-foreground hover:bg-surface-raised")}>Include heading (from line {heading})</button> : null}
    </div> : null}
  </div>;
}

/** One note under its lines: the note to edit, or as written with Edit and Remove. */
function NoteSlot({ itemRef, id, body, editing, detached = false, onEdit, onDone, onRemove, onChange }: {
  itemRef: string; id: string; body: string; editing: boolean; detached?: boolean;
  onEdit: () => void; onDone: () => void; onRemove: () => void; onChange: (note: string) => void;
}) {
  const { draft, busy } = useWriteEntry(itemRef);
  const annotation = notesOf(draft).find(each => each.id === id);
  if (!annotation) return null;
  const at = detached ? null : placeAnnotation(body, annotation);
  const label = rangeLabel(at?.start ?? annotation.start, at?.end ?? annotation.end);
  return <div className={cx("space-y-2 bg-card px-3 py-2.5 font-sans", detached ? "rounded-md border border-border" : "border-y border-border")} role="group" aria-label={`Note on ${label.toLowerCase()}`}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-[11px] font-medium uppercase tracking-[0.12em] text-muted-foreground">Note · {label}</span>
      <span className="flex gap-1">
        {editing ? <button type="button" onClick={onDone} disabled={busy !== null} className={cx(smallButton, "border border-border bg-background font-medium text-foreground hover:bg-surface-raised")}>Done</button>
          : <button type="button" onClick={onEdit} disabled={busy !== null} className={cx(smallButton, "text-foreground hover:bg-surface-raised")}>Edit</button>}
        <button type="button" onClick={onRemove} disabled={busy !== null} className={cx(smallButton, "text-muted-foreground hover:bg-surface-raised hover:text-foreground")}>Remove</button>
      </span>
    </div>
    {detached ? <blockquote className="whitespace-pre-wrap border-l-2 border-border pl-2 font-mono text-[11.5px] text-muted-foreground wrap-anywhere">{annotation.quote}</blockquote> : null}
    {/* 16px text on phones, so iOS does not zoom into the box. */}
    {editing ? <textarea value={annotation.note} onChange={event => onChange(event.target.value)} autoFocus rows={2} maxLength={6_000} disabled={busy !== null}
      aria-label={`Note on ${label.toLowerCase()}`} placeholder="Your note on these lines"
      onKeyDown={event => { if (event.key === "Escape" || (event.key === "Enter" && (event.metaKey || event.ctrlKey))) { event.preventDefault(); event.stopPropagation(); onDone(); } }}
      className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-base text-foreground placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 sm:text-sm" />
      : annotation.note.trim() ? <p className="whitespace-pre-wrap text-sm text-foreground wrap-anywhere">{annotation.note}</p>
      : <p className="text-xs text-muted-foreground">Empty note: Reply leaves it out.</p>}
  </div>;
}

/** A short, stable fingerprint of the description, so Pierre's highlight cache never serves another text. */
function hash(text: string) {
  let value = 5381;
  for (let index = 0; index < text.length; index++) value = ((value << 5) + value + text.charCodeAt(index)) | 0;
  return (value >>> 0).toString(36);
}
