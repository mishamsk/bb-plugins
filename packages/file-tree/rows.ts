import type { Folder, Root } from "./listing";
import { isFilePath, label } from "./paths";

export const pageSize = 200;
// Real names never contain a raw direction mark (see `label`), and U+FEFF
// sorts after them, so these invisible characters make our own rows unique
// and place them last in their folder.
const mark = "\ufeff\u200e";

export type Row =
  | { kind: "folder"; root: Root; path: string }
  | { kind: "file"; root: Root; path: string }
  | { kind: "note" | "retry"; folder: string }
  // The last row of the page that is already shown.
  | { kind: "more"; folder: string; last: string };
export type LoadedFolder = ({ error?: undefined } & Folder | { error: true }) & {
  rootId: string; path: string; generation: number; startedAt: number;
};
export interface Filters { showIgnored: boolean; showDots: boolean }

// One row per visible entry, keyed by its display path in the tree. Folder
// keys end in a slash. Each folder says what it does not show.
export function buildRows(roots: Root[], folders: ReadonlyMap<string, LoadedFolder>,
  pages: ReadonlyMap<string, number>, { showIgnored, showDots }: Filters, opened = "") {
  const rows = new Map<string, Row>();

  function addFolder(root: Root, path: string, key: string) {
    rows.set(key, { kind: "folder", root, path });
    const add = (kind: "note" | "retry", text: string) => rows.set(key + mark + text, { kind, folder: key });
    const folder = folders.get(key);
    if (folder?.rootId !== root.id) return add("note", "Loading…");
    if (folder.error) return add("retry", "Could not load this folder. Try again");

    let ignored = 0, unchecked = 0, dots = 0, unsupported = 0;
    const visible = folder.entries.filter(({ name }) => {
      const child = path ? path + "/" + name : name;
      if (!isFilePath(child)) unsupported++;
      else if (!showIgnored && root.git && !root.git.listed.has(child)) root.git.complete ? ignored++ : unchecked++;
      else if (!showDots && name.startsWith(".")) dots++;
      else return true;
      return false;
    });
    const page = pageSize * (pages.get(key) ?? 1);
    const shown = visible.filter(({ name }, i) => i < page
      || (opened + "/").startsWith(root.label + "/" + (path && path + "/") + name + "/"));
    for (const { name, directory } of shown) {
      const child = path ? path + "/" + name : name;
      if (directory) addFolder(root, child, key + label(name) + "/");
      else rows.set(key + label(name), { kind: "file", root, path: child });
    }

    const paged = visible.length - shown.length;
    const reasons = ([
      [paged, "not loaded yet"], [dots, dots === 1 ? "dot entry" : "dot entries"], [ignored, "ignored"],
      [unchecked, "not checked for ignore rules"], [unsupported, "unsupported name"],
    ] as const).filter(([count]) => count);
    const hidden = reasons.reduce((total, [count]) => total + count, 0);
    const text = reasons.map(([count, reason]) =>
      (reasons.length > 1 ? count.toLocaleString("en") + " " : "") + reason);
    if (folder.limit) text.push(folder.limit);
    if (hidden) add("note", `… ${folder.limit ? "at least " : ""}${hidden.toLocaleString("en")} more hidden (${text.join(", ")})`);
    else if (folder.limit) add("note", `… more hidden (${folder.limit})`);
    if (paged) {
      const { name, directory } = visible[page - 1];
      rows.set(key + mark + "Load more", { kind: "more", folder: key, last: key + label(name) + (directory ? "/" : "") });
    }
  }

  for (const root of roots) addFolder(root, "", label(root.label) + "/");
  return rows;
}
