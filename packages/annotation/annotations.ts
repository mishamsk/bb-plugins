import type { FileDiffMetadata, SelectedLineRange } from "@pierre/diffs";

// A type rather than an interface, so that it also counts as JSON metadata.
export type Note = {
  start: number;
  end: number;
  mark: " " | "+" | "-";
  comment: string;
};

// Pierre labels both context and changed lines by pane. revdiff uses the
// new line number for context, even when selected in the old pane.
export function lineNote(range: SelectedLineRange, diff?: FileDiffMetadata): Note | null {
  const { side = "additions", endSide = side } = range;
  if (side !== endSide) return null;

  const start = Math.min(range.start, range.end);
  const end = Math.max(range.start, range.end);
  const note: Note = { start, end, mark: " ", comment: "" };
  if (!diff) return note;

  for (const hunk of diff.hunks) {
    let oldLine = hunk.deletionStart;
    let newLine = hunk.additionStart;
    for (const block of hunk.hunkContent) {
      if (block.type === "context") {
        const line = side === "deletions" ? oldLine : newLine;
        if (start >= line && end < line + block.lines) {
          const offset = newLine - line;
          return { ...note, start: start + offset, end: end + offset };
        }
        oldLine += block.lines;
        newLine += block.lines;
      } else {
        oldLine += block.deletions;
        newLine += block.additions;
      }
    }
  }
  return { ...note, mark: side === "deletions" ? "-" : "+" };
}

export function location(note: Note) {
  return note.start === 0 ? " (file-level)"
    : `:${note.start}${note.start === note.end ? "" : "-" + note.end} (${note.mark})`;
}

export function formatNotes(path: string, notes: Note[]) {
  return formatFiles(new Map([[path, notes]]));
}

export function formatFiles(files: Map<string, Note[]>) {
  // Number only included notes, independently of edit order or tree visibility.
  const records: string[] = [];
  for (const path of [...files.keys()].sort()) {
    const notes = files.get(path)!.filter(note => note.comment.trim())
      .sort((a, b) => a.start - b.start || a.end - b.end || a.mark.charCodeAt(0) - b.mark.charCodeAt(0));
    for (const note of notes) {
      // Escape potential record headers, including already indented ones.
      const body = note.comment.replace(/^ *## /gm, " $&");
      records.push(`## ${path}${location(note)}\n**#${records.length + 1}** ${body}\n`);
    }
  }
  return records.join("\n");
}

export function reviewMarkdown(context: string, output: string, generated: string) {
  return `# Annotate review · ${generated}\n\n${context}\n\n`
    + "Lines: (+) added/new, (-) deleted/old, ( ) context/new or source.\n\n" + output;
}
