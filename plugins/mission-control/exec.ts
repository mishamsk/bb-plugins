import { spawn } from "node:child_process";
import { accessSync, constants, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export type ExecResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean };

export type ExecOptions = {
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Output beyond this many bytes per stream is dropped and the process stopped. */
  maxBytes?: number;
};

/** The executable could not be started: missing, or not executable. */
export class ExecutableMissingError extends Error {
  readonly executable: string;
  constructor(executable: string, cause?: unknown) {
    super(`${executable} was not found or is not executable`, { cause });
    this.executable = executable;
    this.name = "ExecutableMissingError";
  }
}

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const KILL_GRACE_MS = 2000;

/** Run a child process without a shell, collecting bounded output. Rejects only when it cannot start. */
export function runProcess(executable: string, args: readonly string[], options: ExecOptions): Promise<ExecResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("aborted"));
    const child = spawn(executable, [...args], { env: options.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let outBytes = 0, errBytes = 0, timedOut = false, truncated = false, settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, options.timeoutMs);
    const onAbort = () => stop();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length > maxBytes) { truncated = true; stop(); return; }
      outBytes += chunk.length; out.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes + chunk.length > maxBytes) return;
      errBytes += chunk.length; err.push(chunk);
    });
    const finish = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    child.on("error", error => {
      if (settled) return;
      settled = true; finish();
      const code = (error as NodeJS.ErrnoException).code;
      reject(code === "ENOENT" || code === "EACCES" ? new ExecutableMissingError(executable, error) : error);
    });
    child.on("close", code => {
      if (settled) return;
      settled = true; finish();
      if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("aborted"));
      resolve({
        code, timedOut, truncated,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

export function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function isExecutable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

/** Find a bare command name on PATH. */
export function findOnPath(name: string, pathValue = process.env.PATH ?? ""): string | null {
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve a configured executable: a path is used as is (after `~` expansion); a bare name is
 * looked up on PATH, then in `fallbacks` in order. Returns the configured value when nothing
 * matches so the caller's spawn reports it missing.
 */
export function resolveExecutable(configured: string, fallbacks: readonly string[] = []): string {
  const value = expandHome(configured.trim());
  if (isAbsolute(value) || value.includes("/")) return value;
  return findOnPath(value) ?? fallbacks.map(expandHome).find(isExecutable) ?? value;
}

/** Rex's own install locations, used when a bare `rex` is not on the server's PATH. */
export function rexFallbacks(home = homedir()): string[] {
  const found = [join(home, ".local/bin/rex")];
  for (const apps of ["/Applications", join(home, "Applications")]) {
    let names: string[] = [];
    try { names = readdirSync(apps); } catch { continue; }
    for (const name of names.filter(entry => /^Rex.*\.app$/.test(entry)).sort()) {
      found.push(join(apps, name, "Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"));
    }
  }
  return found;
}

/** Parse multi-line `KEY=VALUE` text; blank lines and `#` comments are skipped. Throws on a bad line. */
export function parseEnvLines(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) throw new Error(`Line ${index + 1} is not KEY=VALUE`);
    env[match[1]!] = match[2]!;
  }
  return env;
}

/** Run `fn` over `items` with at most `limit` in flight, keeping order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
