import { spawn } from "node:child_process";
import { accessSync, constants, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export type ExecResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The time limit stopped the process. */
  timedOut: boolean;
  /**
   * The output is incomplete: it went past `maxBytes` (and the process was stopped), or the
   * result settled before stdout and stderr ended, such as when a descendant kept them open.
   */
  truncated: boolean;
};

export type ExecOptions = {
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Output beyond this many bytes per stream stops the process and marks the result truncated. */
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
/** How long to wait for the pipes after the process exits; a descendant may still hold them. */
const EXIT_DRAIN_MS = 500;

/**
 * Run a child process without a shell, collecting bounded output. Rejects only when it cannot
 * start or `signal` aborts. Always settles: on close, shortly after exit when a descendant keeps
 * the pipes open, or at a hard deadline after the process was told to stop.
 */
export function runProcess(executable: string, args: readonly string[], options: ExecOptions): Promise<ExecResult> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("aborted"));
    const child = spawn(executable, [...args], { env: options.env ?? process.env, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    let outBytes = 0, errBytes = 0, timedOut = false, truncated = false, settled = false, stopping = false;
    let exitCode: number | null | undefined;
    const timers: NodeJS.Timeout[] = [];
    const later = (ms: number, fn: () => void) => { timers.push(setTimeout(fn, ms)); };
    const settle = () => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      // Settling on a timer while a stream is still open means output may still have been coming.
      if (!child.stdout.readableEnded || !child.stderr.readableEnded) truncated = true;
      child.stdout.destroy();
      child.stderr.destroy();
      if (options.signal?.aborted) return reject(options.signal.reason ?? new Error("aborted"));
      const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString("utf8");
      resolve({ code: exitCode ?? null, timedOut, truncated, stdout: text(out), stderr: text(err) });
    };
    function stop() {
      if (stopping) return;
      stopping = true;
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        later(KILL_GRACE_MS, () => child.kill("SIGKILL"));
      }
      later(KILL_GRACE_MS + 1000, settle);
    }
    later(options.timeoutMs, () => { timedOut = true; stop(); });
    options.signal?.addEventListener("abort", stop, { once: true });
    const collect = (chunks: Buffer[], add: (length: number) => number) => (chunk: Buffer) => {
      if (truncated) return;
      if (add(chunk.length) > maxBytes) { truncated = true; stop(); return; }
      chunks.push(chunk);
    };
    child.stdout.on("data", collect(out, length => (outBytes += length)));
    child.stderr.on("data", collect(err, length => (errBytes += length)));
    child.on("error", error => {
      if (settled) return;
      const code = (error as NodeJS.ErrnoException).code;
      if (child.pid === undefined || code === "ENOENT" || code === "EACCES") {
        settled = true;
        for (const timer of timers) clearTimeout(timer);
        options.signal?.removeEventListener("abort", stop);
        reject(code === "ENOENT" || code === "EACCES" ? new ExecutableMissingError(executable, error) : error);
      }
    });
    child.on("exit", code => {
      exitCode = code;
      later(EXIT_DRAIN_MS, settle);
    });
    child.on("close", code => {
      exitCode ??= code;
      settle();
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
 * looked up on `pathValue` (the PATH the child will get), then in `fallbacks` in order. Returns
 * the configured value when nothing matches so the caller's spawn reports it missing.
 */
export function resolveExecutable(configured: string, fallbacks: readonly string[] = [], pathValue = process.env.PATH): string {
  const value = expandHome(configured.trim());
  if (isAbsolute(value) || value.includes("/")) return value;
  return findOnPath(value, pathValue ?? "") ?? fallbacks.map(expandHome).find(isExecutable) ?? value;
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

/** Parse `KEY=VALUE` entries separated by `;` or newlines; blank entries are skipped. Throws on a bad entry. */
export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [index, raw] of text.split(/;|\r?\n/).entries()) {
    const entry = raw.trim();
    if (!entry) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(entry);
    if (!match) throw new Error(`Entry ${index + 1} is not KEY=VALUE`);
    env[match[1]!] = match[2]!.trim();
  }
  return env;
}

const REDACTED = "[redacted]";
const SENSITIVE_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH|CREDENTIAL|PRIVATE/i;

/**
 * The secret values in a child's environment: every value set from a secret setting
 * (`configured`), and every value under a credential-like name, including inherited ones such as
 * KATA_AUTH_TOKEN.
 */
export function effectiveSecrets(env: NodeJS.ProcessEnv, configured: Record<string, string>): string[] {
  const values = new Set(Object.values(configured));
  for (const [name, value] of Object.entries(env)) if (value && SENSITIVE_NAME.test(name)) values.add(value);
  return [...values];
}

/** Replace every secret value in `text`; values shorter than 4 characters are left, as they would mangle ordinary words. */
export function redact(text: string, secrets: Iterable<string | null | undefined>): string {
  let out = text;
  const values = [...secrets].filter((value): value is string => typeof value === "string" && value.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const value of values) out = out.split(value).join(REDACTED);
  return out;
}

/**
 * Replace every secret value in `text`, however short. For the plugin's own messages (such as a
 * path that was not found), where replacing part of an ordinary word is harmless.
 */
export function redactEvery(text: string, secrets: Iterable<string | null | undefined>): string {
  let out = text;
  const values = [...secrets].filter((value): value is string => typeof value === "string" && value.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const value of values) out = out.split(value).join(REDACTED);
  return out;
}

/**
 * Whether `text` holds a secret too short for `redact` to replace. Such text cannot be shown
 * safely at all, so callers drop it and keep only what failed.
 */
export function holdsShortSecret(text: string, secrets: Iterable<string | null | undefined>): boolean {
  return [...secrets].some(value => typeof value === "string" && value.length > 0 && value.length < 4 && text.includes(value));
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
