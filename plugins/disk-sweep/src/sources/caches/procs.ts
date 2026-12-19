/**
 * Busy checks for cache tools: find running invocations of a tool in one process-table snapshot.
 * Read-only; processes are only described, never signalled. Reasons carry a PID and a recognized
 * command name only, never other arguments (they can hold private paths or secrets).
 */
import { basename } from "node:path";
import type { ProcessInfo } from "../../shared/source.ts";

/** Programs that may run a tool's script, e.g. `node …/npm-cli.js install` or `bash …/brew.sh cleanup`. */
const interpreters = /^(node\d*|bun|bash|sh|zsh|ruby|env)$/;

/** `npm-cli.js` → `npm`, `pnpm.cjs` → `pnpm`, `brew.sh` → `brew`. */
function programName(token: string) {
  return basename(token).replace(/\.(c?js|mjs|sh|rb)$/, "").replace(/-cli$/, "");
}

export type Invocation = { pid: number; program: string; args: string[] };
/** What a busy reason may show: a PID and a name this module chose, such as `npm install`. */
export type Holder = { pid: number; name: string };

/** Running processes whose program is one of `names` (directly or through an interpreter). */
export function invocations(processes: readonly ProcessInfo[], names: readonly string[]): Invocation[] {
  const found: Invocation[] = [];
  for (const process of processes) {
    const tokens = process.args.trim() ? process.args.trim().split(/\s+/) : [process.command];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      const program = programName(token);
      if (names.includes(program)) {
        found.push({ pid: process.pid, program, args: tokens.slice(index + 1) });
        break;
      }
      if (!token.startsWith("-") && !interpreters.test(program)) break;
    }
  }
  return found;
}

/**
 * Invocations that name one of `words` anywhere in their arguments. Conservative on purpose:
 * `npm --prefix dir install` still counts as an install, and a stray match only blocks the row.
 */
export function naming(matches: readonly Invocation[], words: ReadonlySet<string>): Holder[] {
  return matches.flatMap(match => {
    const word = match.args.find(arg => words.has(arg));
    return word ? [{ pid: match.pid, name: `${match.program} ${word}` }] : [];
  });
}

export const anyOf = (matches: readonly Invocation[]): Holder[] => matches.map(match => ({ pid: match.pid, name: match.program }));

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, match => `\\${match}`);

/**
 * Processes whose command line mentions a path inside one of the labelled roots, named by the
 * label. The whole command line is searched, so paths with spaces match too.
 */
export function usingPaths(processes: readonly ProcessInfo[], roots: readonly { path: string; label: string }[]): Holder[] {
  return processes.flatMap(process => {
    const text = process.args || process.command;
    const root = roots.find(({ path }) => text.includes(`${path}/`) || new RegExp(`(^|[\\s=])${escapeRegExp(path)}(\\s|$)`).test(text));
    return root ? [{ pid: process.pid, name: `a program from ${root.label}` }] : [];
  });
}

/** A busy reason naming the holders, or null. */
export function busyReason(label: string, holders: readonly Holder[]): string | null {
  if (!holders.length) return null;
  const shown = holders.slice(0, 5).map(holder => `${holder.name} (pid ${holder.pid})`);
  return `${label} is in use: ${shown.join(", ")}${holders.length > shown.length ? ` and ${holders.length - shown.length} more` : ""}`;
}
