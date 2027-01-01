// Like bb's files.listPaths: a depth-first walk that stops at the limit, skips
// excluded names and fails on an unreadable folder. In `tree`, folders are
// nested objects and files are true.
export function listPaths(tree, { excludeNames = [], limit: max, query }) {
  let paths = [];
  const limit = query ? Infinity : max;
  function walk(folder, prefix) {
    if (folder === "unreadable") throw new Error("EACCES");
    for (const [name, child] of Object.entries(folder)) {
      if (paths.length > limit) return;
      const path = prefix + name;
      if (excludeNames.includes(name) || excludeNames.includes(path)) continue;
      paths.push({ kind: child === true ? "file" : "directory", name, path });
      if (child !== true) walk(child, path + "/");
    }
  }
  walk(tree, "");
  if (query) paths = paths.filter(row => row.kind === "file" && row.path.includes(query));
  return { paths: paths.slice(0, max), truncated: paths.length > max };
}

// A folder with `count` files.
export const many = (count, prefix) => Object.fromEntries(Array.from({ length: count }, (_, i) => [prefix + i, true]));
