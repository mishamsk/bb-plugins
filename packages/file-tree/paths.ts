// Keep the SDK's exact relative path. Never trim, decode, or resolve a path
// supplied by a diff or reinterpret a literal backslash as a folder.
export function isFilePath(path: string) {
  if (typeof path !== "string" || !path || /[\0\p{Surrogate}]/u.test(path)) return false;
  if (/^(?:[a-z]:)?[\\/]/i.test(path) || path.endsWith("/") || path.includes("//")) return false;
  return !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(path);
}

export function parents(path: string) {
  const result: string[] = [];
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
    result.push(path.slice(0, i + 1));
  }
  return result;
}

// Escape invisible controls and direction overrides in labels only. Escaping
// the escape character keeps e.g. a literal "\u000a" distinct from a newline.
export function label(path: string) {
  return path.replace(/[\\\p{Cc}\p{Bidi_Control}\u2028\u2029]/gu, c =>
    c === "\\" ? "\\\\" : "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function treePaths(paths: string[]) {
  const byPath = new Map<string, string>();
  const byLabel = new Map<string, string>();
  const directories = new Set<string>();
  for (const path of paths) {
    if (!isFilePath(path) || byPath.has(path)) continue;
    const name = label(path);
    byPath.set(path, name);
    byLabel.set(name, path);
    // Stop at the first known ancestor in a shared directory chain.
    for (let end = name.lastIndexOf("/"); end >= 0; end = name.lastIndexOf("/", end - 1)) {
      const directory = name.slice(0, end + 1);
      if (directories.has(directory)) break;
      directories.add(directory);
    }
  }
  // A diff can replace a file with a directory (or vice versa). Pierre
  // requires distinct names, even when the old file is marked deleted.
  for (const [path, name] of byPath) {
    if (!directories.has(name + "/")) continue;
    let alias = name + " (file)";
    while (directories.has(alias + "/") || byLabel.has(alias)) alias += " (file)";
    byLabel.delete(name);
    byLabel.set(alias, path);
    byPath.set(path, alias);
  }
  return { byPath, byLabel, paths: [...byLabel.keys()], directories };
}

// Pierre's default order within a folder, so that each page follows the last.
export function compareNames(names: Iterable<string>) {
  const keys = new Map<string, string[]>();
  for (const name of names) keys.set(name, name.toLowerCase().match(/\d+|\D+/g) ?? []);
  return (a: string, b: string) => {
    const left = keys.get(a)!, right = keys.get(b)!;
    for (let i = 0; i < Math.min(left.length, right.length); i++) {
      if (left[i] === right[i]) continue;
      const numbers = /^\d/.test(left[i]) && /^\d/.test(right[i]) ? Number(left[i]) - Number(right[i]) : 0;
      return numbers || (left[i] < right[i] ? -1 : 1);
    }
    return left.length - right.length || (a < b ? -1 : 1);
  };
}
