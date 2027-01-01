import type { GitStatusEntry } from "@pierre/trees";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, type CSSProperties, type MouseEvent } from "react";
import { label, parents, treePaths } from "./paths";
import type { Row } from "./rows";

// bb resolves runtime imports relative to the symlink's real path. Each
// plugin bundles its own Pierre dependency and supplies it at the root.
type Pierre = Pick<typeof import("@pierre/trees/react"), "FileTree" | "useFileTree">;
const PierreContext = createContext<Pierre | null>(null);
export const FileTreeProvider = PierreContext.Provider;

function usePierre() {
  const pierre = useContext(PierreContext);
  if (!pierre) throw new Error("FileTree requires a FileTreeProvider");
  return pierre;
}

export interface FileTreeProps {
  paths: string[];
  selectedPath?: string | null;
  onSelect: (path: string) => void;
  gitStatus?: readonly GitStatusEntry[];
  initialExpansion?: "open" | "closed";
}

const theme = {
  display: "block", height: "100%", width: "100%", minWidth: 0, minHeight: 0,
  "--trees-font-family-override": "inherit",
  "--trees-font-size-override": "13px",
  "--trees-bg-override": "var(--background, Canvas)",
  "--trees-fg-override": "var(--foreground, CanvasText)",
  "--trees-fg-muted-override": "var(--muted-foreground, GrayText)",
  "--trees-border-color-override": "var(--border, GrayText)",
  "--trees-selected-bg-override": "var(--accent, Highlight)",
  "--trees-selected-fg-override": "var(--accent-foreground, HighlightText)",
  "--trees-focus-ring-color-override": "var(--ring, Highlight)",
  "--trees-level-gap-override": "4px",
  "--trees-scrollbar-gutter-override": "0px",
} as CSSProperties;

const unsafeCSS = `
  /* Keep the nearest guides and reserve room for the name at any depth. */
  [data-item-section="spacing"] {
    max-width: 32%;
    overflow: hidden;
    justify-content: flex-end;
  }
  [data-bb-row] [data-item-section="icon"] { visibility: hidden }
  /* Cut a long line at its end, after the count, and not at its start. */
  [data-bb-row] [data-truncate-container] { direction: ltr }
  [data-bb-row="note"] { color: var(--trees-fg-muted-override); cursor: default }
  [data-bb-row="more"], [data-bb-row="retry"] { text-decoration: underline; text-underline-offset: 3px }
`;

const density = () => globalThis.matchMedia?.("(any-pointer: coarse)").matches ? "relaxed" : "compact";

// Pierre renders native buttons in a shadow root. Their click covers Enter
// and Space, including repeat opens. Programmatic selection never opens a file.
function clickedPath(event: MouseEvent) {
  for (const node of event.nativeEvent.composedPath()) {
    if (node === event.currentTarget) break;
    if (node instanceof HTMLElement && node.dataset.bbFile) return node.dataset.bbFile;
  }
}

export function FileTree({ paths, selectedPath, onSelect, gitStatus, initialExpansion = "open", roots }:
  FileTreeProps & { roots?: readonly string[] }) {
  const { FileTree: PierreTree, useFileTree } = usePierre();
  const files = useMemo(() => {
    const files = treePaths(paths);
    for (const root of roots ?? []) {
      const directory = label(root) + "/";
      if (!files.directories.has(directory)) files.paths.push(directory);
    }
    return files;
  }, [paths, roots]);
  const { model } = useFileTree({
    paths: files.paths,
    density: roots ? density() : "compact",
    rootOrder: roots?.map(label),
    initialExpansion: "closed",
    initialExpandedPaths: initialExpansion === "open" ? [...files.directories] : [],
    // A sole nested match must never swallow its root into a flattened row.
    flattenEmptyDirectories: !roots,
    flattenedSegmentsTruncation: "keep-last",
    unsafeCSS,
    getRowAttributes: row => row.kind === "file" ? { "data-bb-file": row.path } : null,
  });
  const previous = useRef(files);
  useLayoutEffect(() => {
    if (previous.current !== files) {
      // Preserve manual collapses when a review filter or refresh changes the list.
      const expanded = [...model.getExpandedPaths()];
      if (initialExpansion === "open") {
        for (const dir of files.directories) {
          if (!previous.current.directories.has(dir)) expanded.push(dir);
        }
      }
      model.resetPaths(files.paths, { initialExpandedPaths: expanded });
      previous.current = files;
    }
    const path = selectedPath && files.byPath.get(selectedPath);
    if (path) {
      model.setExpandedPaths([...model.getExpandedPaths(), ...parents(path)]);
      model.restoreSelection([path], path);
      model.scrollToPath(path, { offset: "nearest" });
    } else {
      model.restoreSelection([], null);
    }
  }, [model, files, selectedPath, initialExpansion]);

  useLayoutEffect(() => {
    model.setGitStatus(gitStatus?.flatMap(entry => {
      const path = files.byPath.get(entry.path);
      return path ? [{ path, status: entry.status }] : [];
    }));
  }, [model, files, gitStatus]);

  return <PierreTree model={model} style={theme} onClick={event => {
    const path = files.byLabel.get(clickedPath(event) ?? "");
    if (path) onSelect(path);
  }} />;
}

// Shows rows that the caller adds as folders open. The caller owns expansion.
export function LazyTree({ rows, roots, expanded, selected, onToggle, onActivate }: {
  rows: ReadonlyMap<string, Row>;
  roots: readonly string[];
  expanded: ReadonlySet<string>;
  selected?: string;
  onToggle: (folder: string, open: boolean) => void;
  onActivate: (path: string, row: Row) => void;
}) {
  const { FileTree: PierreTree, useFileTree } = usePierre();
  const latest = useRef({ rows, onToggle });
  latest.current = { rows, onToggle };
  const { model } = useFileTree({
    paths: [...rows.keys()],
    density: density(),
    rootOrder: roots.map(label),
    initialExpansion: "closed",
    initialExpandedPaths: [...expanded].filter(path => rows.has(path)),
    flattenEmptyDirectories: false,
    unsafeCSS,
    onExpandedChange: (path, open) => latest.current.onToggle(path, open),
    getRowAttributes: ({ path }) => {
      const kind = latest.current.rows.get(path)?.kind;
      if (!kind || kind === "folder") return null;
      return { "data-bb-file": path, "data-bb-row": kind === "file" ? undefined : kind };
    },
  });
  const current = useRef(rows);
  const revealed = useRef<string>(undefined);
  useLayoutEffect(() => {
    if (current.current !== rows) {
      model.resetPaths([...rows.keys()], { initialExpandedPaths: [...expanded].filter(path => rows.has(path)) });
      current.current = rows;
    }
    const path = selected && rows.has(selected) ? selected : undefined;
    model.restoreSelection(path ? [path] : [], path ?? null);
    // Later loads must not scroll back to a file that was already revealed.
    if (path && revealed.current !== path) model.scrollToPath(path, { offset: "nearest" });
    if (path || !selected) revealed.current = path;
  }, [model, rows, selected]);

  return <PierreTree model={model} style={theme} onClick={event => {
    const path = clickedPath(event);
    const row = path && rows.get(path);
    if (!row) return;
    if (row.kind !== "file") model.restoreSelection(selected ? [selected] : [], selected ?? null);
    if (row.kind === "more") {
      // This row goes away with the last page. Stay beside the new entries.
      const last = [...rows].filter(([key, { kind }]) => (kind === "file" || kind === "folder")
        && parents(key.replace(/\/$/, "")).at(-1) === row.folder).at(-1);
      if (last) model.focusPath(last[0]);
    }
    onActivate(path, row);
  }} />;
}
