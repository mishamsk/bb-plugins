/**
 * Busy checks for cache tools: find running invocations of a tool in one process-table snapshot.
 * Read-only; processes are only described, never signalled.
 */
import { basename } from "node:path";
import type { ProcessInfo } from "../../shared/source.ts";

/** Programs that may run a tool's script, e.g. `node …/npm-cli.js install` or `bash …/brew.sh cleanup`. */
const interpreters = /^(node\d*|bun|bash|sh|zsh|ruby|env)$/;

/** `npm-cli.js` → `npm`, `pnpm.cjs` → `pnpm`, `brew.sh` → `brew`. */
function programName(token: string) {
  return basename(token).replace(/\.(c?js|mjs|sh|rb)$/, "").replace(/-cli$/, "");
}

export type Invocation = { pid: number; program: string; subcommand: string | null; args: string[] };

/** Running processes whose program is one of `names`, with the first non-flag argument after it. */
export function invocations(processes: readonly ProcessInfo[], names: readonly string[]): Invocation[] {
  const found: Invocation[] = [];
  for (const process of processes) {
    const tokens = process.args.trim() ? process.args.trim().split(/\s+/) : [process.command];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      const program = programName(token);
      if (names.includes(program)) {
        const args = tokens.slice(index + 1);
        found.push({ pid: process.pid, program, subcommand: args.find(arg => !arg.startsWith("-")) ?? null, args });
        break;
      }
      if (!token.startsWith("-") && !interpreters.test(programName(token))) break;
    }
  }
  return found;
}

/** A busy reason naming the matching processes, or null. */
export function busyReason(label: string, matches: readonly { pid: number; program: string; subcommand: string | null }[]): string | null {
  if (!matches.length) return null;
  const shown = matches.slice(0, 5).map(match => `${match.program}${match.subcommand ? ` ${match.subcommand}` : ""} (pid ${match.pid})`);
  return `${label} is in use: ${shown.join(", ")}${matches.length > shown.length ? ` and ${matches.length - shown.length} more` : ""}`;
}

/** Processes whose command line mentions a path inside one of `roots` (a program run from an install). */
export function usingPaths(processes: readonly ProcessInfo[], roots: readonly string[]) {
  return processes.filter(process => roots.some(root => `${process.args} `.includes(`${root}/`) || process.args.split(/\s+/).includes(root)))
    .map(process => ({ pid: process.pid, program: programName(process.args.trim().split(/\s+/)[0] || process.command), subcommand: null }));
}
