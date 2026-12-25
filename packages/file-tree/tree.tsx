import type { GitStatusEntry } from "@pierre/trees";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, type CSSProperties } from "react";
import { label, parents, treePaths } from "./paths";

// bb resolves runtime imports relative to the symlink's real path. Each
// plugin bundles its own Pierre dependency and supplies it at the root.
type Pierre = Pick<typeof import("@pierre/trees/react"), "FileTree" | "useFileTree">;
const PierreContext = createContext<Pierre | null>(null);
export const FileTreeProvider = PierreContext.Provider;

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

export function FileTree({ paths, selectedPath, onSelect, gitStatus, initialExpansion = "open", roots }:
  FileTreeProps & { roots?: readonly string[] }) {
  const pierre = useContext(PierreContext);
  if (!pierre) throw new Error("FileTree requires a FileTreeProvider");
  const { FileTree: PierreTree, useFileTree } = pierre;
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
    density: roots && globalThis.matchMedia?.("(any-pointer: coarse)").matches ? "relaxed" : "compact",
    rootOrder: roots?.map(label),
    initialExpansion: "closed",
    initialExpandedPaths: initialExpansion === "open" ? [...files.directories] : [],
    // A sole nested match must never swallow its root into a flattened row.
    flattenEmptyDirectories: !roots,
    flattenedSegmentsTruncation: "keep-last",
    // Keep the nearest guides and reserve room for the name at any depth.
    unsafeCSS: `
      [data-item-section="spacing"] {
        max-width: 32%;
        overflow: hidden;
        justify-content: flex-end;
      }
    `,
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

  // Pierre renders native buttons in a shadow root. Their click covers Enter
  // and Space, including repeat opens. Programmatic selection never opens a file.
  return <PierreTree model={model} style={theme} onClick={event => {
    for (const node of event.nativeEvent.composedPath()) {
      if (node === event.currentTarget) break;
      if (!(node instanceof HTMLElement) || !node.dataset.bbFile) continue;
      const path = files.byLabel.get(node.dataset.bbFile);
      if (path) onSelect(path);
      break;
    }
  }} />;
}
