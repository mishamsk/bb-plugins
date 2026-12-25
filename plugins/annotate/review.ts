import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { formatNotes, type Note } from "./annotations.ts";
import type { ChangedFile, Target } from "./git.ts";

const savedReview = z.array(z.object({
  path: z.string().min(1),
  revision: z.string().min(1),
  notes: z.array(z.object({
    start: z.int().nonnegative(), end: z.int().nonnegative(),
    mark: z.enum([" ", "+", "-"]), comment: z.string(),
  }).refine(note => note.start <= note.end)),
}));
export type FileNotes = z.infer<typeof savedReview>[number];
type FileRef = Pick<ChangedFile, "path" | "revision">;

function matches(entry: FileNotes, file: FileRef) {
  return entry.path === file.path && entry.revision === file.revision;
}

export function editFile(entries: FileNotes[], file: FileRef, edit: (notes: Note[]) => Note[]) {
  const current = entries.find(entry => matches(entry, file));
  const notes = edit(current?.notes ?? []);
  const next = entries.filter(entry => entry !== current);
  if (notes.length) next.push({ path: file.path, revision: file.revision, notes });
  return next;
}

function nonEmpty(entries: FileNotes[]) {
  return entries.map(entry => ({ ...entry, notes: entry.notes.filter(note => note.comment.trim()) }))
    .filter(entry => entry.notes.length);
}

export function collectReview(entries: FileNotes[], files: FileRef[]) {
  const revisions = new Map(files.map(file => [file.path, file.revision]));
  const current = new Map<string, Note[]>();
  const older: FileNotes[] = [];
  for (const entry of entries) {
    if (revisions.get(entry.path) === entry.revision) current.set(entry.path, entry.notes);
    else older.push(entry);
  }
  // Sort independently of edit order, tree expansion and Viewed visibility.
  const output = [...current.keys()].sort().map(path => formatNotes(path, current.get(path)!)).filter(Boolean).join("\n");
  return { current, output, older: nonEmpty(older) };
}

type Metadata = Pick<PluginBrowserBbSdk["threads"], "getPluginMetadata" | "updatePluginMetadata">;
type Snapshot = { entries: FileNotes[] | null; saving: boolean; error: string | null };
const limit = "Notes exceed the thread’s 256 KiB limit. Copy or shorten them before closing.";

// Keep just active, pending or unsaved drafts in this window. A quick reopen
// shares the writer, including edits made while an older write is in flight.
const drafts = new Map<string, ReturnType<typeof createDraft>>();

export type ReviewTarget = Target | { type: "file"; id: string };

export function reviewDraft(threads: Metadata, threadId: string, environmentId: string | null, target: ReviewTarget,
  onBackgroundError: (message: string) => void) {
  const key = "review.v1." + JSON.stringify([environmentId, target]);
  const id = JSON.stringify([threadId, key]);
  return drafts.get(id) ?? createDraft(threads, threadId, key, id, onBackgroundError);
}

function createDraft(threads: Metadata, threadId: string, key: string, id: string,
  onBackgroundError: (message: string) => void) {
  let state: Snapshot = { entries: null, saving: false, error: null };
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  function publish(next: Snapshot) {
    state = next;
    for (const listener of listeners) listener();
  }

  function release() {
    if (!listeners.size && !pending && !state.saving && !(state.error && state.entries)) drafts.delete(id);
  }

  async function load() {
    if (pending) return;
    pending = true;
    publish({ entries: null, saving: false, error: null });
    try {
      const metadata = await threads.getPluginMetadata({ threadId });
      const entries = savedReview.parse(Object.hasOwn(metadata, key) ? metadata[key] : []);
      publish({ entries, saving: false, error: null });
    } catch {
      publish({ entries: null, saving: false, error: "Could not load notes. Editing is paused to protect saved notes." });
    } finally {
      pending = false;
      release();
    }
  }

  async function flush() {
    clearTimeout(timer);
    if (pending || !state.entries || !state.saving) return;
    const entries = state.entries;
    pending = true;
    let error: string | null = null;
    try {
      const saved = nonEmpty(entries);
      const set = { [key]: saved };
      if (new TextEncoder().encode(JSON.stringify(set)).length > 256 * 1024) error = limit;
      else await threads.updatePluginMetadata({
        threadId, ...(saved.length ? { set } : { remove: [key] }),
      });
    } catch (cause) {
      error = (cause as { status?: number } | null)?.status === 413 ? limit
        : "Could not save notes. Retry or copy them before leaving this window.";
    }
    pending = false;
    if (state.entries !== entries) return void flush();
    publish({ entries, saving: false, error });
    if (error && !listeners.size) onBackgroundError(error);
    release();
  }

  function update(entries: FileNotes[]) {
    publish({ entries, saving: true, error: null });
    clearTimeout(timer);
    timer = setTimeout(flush, 350);
  }

  const draft = {
    snapshot: () => state,
    subscribe(listener: () => void) {
      drafts.set(id, draft);
      listeners.add(listener);
      if (!state.entries) void load();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) void flush();
        release();
      };
    },
    edit(file: FileRef, edit: (notes: Note[]) => Note[]) {
      if (state.entries) update(editFile(state.entries, file, edit));
    },
    clear() {
      if (!state.entries) return;
      update([]);
      void flush();
    },
    retry() {
      if (!state.entries) return void load();
      update(state.entries);
      void flush();
    },
  };
  return draft;
}
