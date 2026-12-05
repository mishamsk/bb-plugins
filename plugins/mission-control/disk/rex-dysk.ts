import { randomBytes } from "node:crypto";
import type { MachineDisk } from "../contract.ts";
import { effectiveSecrets, ExecutableMissingError, mapLimit, redact, resolveExecutable, rexFallbacks, runProcess, type ExecResult } from "../exec.ts";
import type { DiskMachine } from "../settings.ts";
import { CollectorUnavailableError, type DiskCollector } from "./collector.ts";
import { parseDysk } from "./dysk.ts";

export const SESSION_PREFIX = "bb-mission-control-";
const HOST_CONCURRENCY = 2;
const CHECK_TIMEOUT_MS = 30_000;
const KILL_TIMEOUT_MS = 10_000;
/** A session is a leftover only once this long past the expiry recorded in its name. */
const LEFTOVER_MARGIN_MS = 60_000;
/** Beyond the collection's own time limit, how long a session may take to wait, capture and be killed. */
const SESSION_SLACK_MS = 30_000;
const MAX_OUTPUT = 4 * 1024 * 1024;

export type RexDyskOptions = { rexExecutable: string; env: Record<string, string>; dyskCommand: string; timeoutMs: number };

type HostCheck = { label: string; status: string; detail?: string };

const CONNECT_FAILURE = /connecting to API|dial tcp|no such host|connection refused|timed out|unreachable/i;

class HostUnreachableError extends Error {}
class ToolMissingError extends Error {}

function parseJson<T>(text: string): T | null {
  try { return JSON.parse(text) as T; } catch { return null; }
}

/** rex with one executable and environment, fixed when the run starts. */
class RexRunner {
  private readonly executable: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly configured: string;
  /** `rexEnv` values and credential-like values in the environment; removed from diagnostics. */
  readonly secrets: string[];

  constructor(options: RexDyskOptions) {
    this.env = { ...process.env, ...options.env };
    this.secrets = effectiveSecrets(this.env, options.env);
    this.configured = options.rexExecutable;
    this.executable = resolveExecutable(options.rexExecutable, rexFallbacks(), this.env.PATH);
  }

  async run(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
    try {
      return await runProcess(this.executable, args, { env: this.env, timeoutMs, signal, maxBytes: MAX_OUTPUT });
    } catch (error) {
      if (error instanceof ExecutableMissingError) {
        throw new CollectorUnavailableError(`rex was not found at "${this.configured}". Set rexExecutable to its absolute path.`);
      }
      throw error;
    }
  }
}

/** Throw unless rex finished in time with all of its output. */
function complete(result: ExecResult, what: string): ExecResult {
  if (result.timedOut) throw new Error(`rex ${what} did not finish in time`);
  if (result.truncated) throw new Error(`rex ${what} output was too large or incomplete`);
  return result;
}

type PendingKill = { host: string; session: string; runner: RexRunner };

/**
 * State shared by every collection of one plugin installation: its session namespace, the
 * per-host locks, cleanups still running, and kills that failed and are retried later.
 */
export class RexSessions {
  /** Session names start with this; other installations' sessions never match it. */
  readonly prefix: string;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly cleanups = new Set<Promise<unknown>>();
  private readonly pendingKills = new Map<string, PendingKill>();

  constructor(installationId: string) {
    this.prefix = `${SESSION_PREFIX}${installationId}-`;
  }

  /**
   * A new session name that records when the session expires, so a later sweep judges it by the
   * time limit it was started with, not by the current one.
   */
  newName(expiresAt: number): string {
    return `${this.prefix}${expiresAt.toString(36)}-${randomBytes(3).toString("hex")}`;
  }

  /** When one of this installation's sessions expires, or null for any other session. */
  expiresAt(name: string): number | null {
    if (!name.startsWith(this.prefix)) return null;
    const stamp = /^([0-9a-z]+)-[0-9a-f]+$/.exec(name.slice(this.prefix.length))?.[1];
    const value = stamp ? Number.parseInt(stamp, 36) : Number.NaN;
    return Number.isFinite(value) ? value : null;
  }

  /** One collection per host at a time. */
  async withHostLock<T>(host: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(host) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    this.locks.set(host, current);
    try { return await current; } finally {
      if (this.locks.get(host) === current) this.locks.delete(host);
    }
  }

  /** Kill a session; a failed kill is kept and retried on the host's next collection. */
  kill(host: string, session: string, runner: RexRunner): Promise<boolean> {
    const done = (async () => {
      const result = await runner.run(["-S", host, "kill", session], KILL_TIMEOUT_MS).catch(() => null);
      const gone = result !== null && !result.timedOut
        // rex reports a missing session as `session target "…" not found` (exit 3).
        && (result.code === 0 || /not found|no such session/i.test(`${result.stderr}\n${result.stdout}`));
      const key = `${host}\u0000${session}`;
      if (gone) this.pendingKills.delete(key);
      else this.pendingKills.set(key, { host, session, runner });
      return gone;
    })();
    return this.track(done);
  }

  /** Keep `work` until it settles, so disposal can wait for it. */
  track<T>(work: Promise<T>): Promise<T> {
    this.cleanups.add(work);
    void work.finally(() => this.cleanups.delete(work)).catch(() => {});
    return work;
  }

  /** Retry this host's failed kills with the rex they were started with. */
  async retryKills(host: string): Promise<void> {
    for (const pending of [...this.pendingKills.values()].filter(item => item.host === host)) {
      await this.kill(pending.host, pending.session, pending.runner);
    }
  }

  /** Wait for running collections and their cleanup, at most `timeoutMs`. */
  async drain(timeoutMs: number): Promise<void> {
    if (this.cleanups.size === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.cleanups]),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
    clearTimeout(timer);
  }
}

/**
 * Collects disk usage by running dysk on each host through rex: check the hosts once, then per
 * reachable host open a background session running `dysk --json`, wait for its block, capture
 * the output and always kill the session. One instance serves one run, with rex's executable
 * and environment fixed for that run.
 */
export class RexDyskCollector implements DiskCollector {
  readonly id = "rex-dysk";
  private readonly options: RexDyskOptions;
  private readonly sessions: RexSessions;
  private readonly runner: RexRunner;
  private readonly secrets: string[];

  constructor(options: RexDyskOptions, sessions: RexSessions) {
    this.options = options;
    this.sessions = sessions;
    this.runner = new RexRunner(options);
    this.secrets = this.runner.secrets;
  }

  private clean(text: string): string {
    return redact(text, this.secrets);
  }

  /** The last line of rex's diagnostics, redacted before it is cut so no part of a secret survives. */
  private lastLine(result: ExecResult): string {
    return this.clean(result.stderr || result.stdout).trim().split("\n").pop() ?? "";
  }

  private rex(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
    return this.runner.run(args, timeoutMs, signal);
  }

  async suggestTargets({ signal }: { signal: AbortSignal }): Promise<string[]> {
    const result = complete(await this.rex(["hosts", "list", "--json"], CHECK_TIMEOUT_MS, signal), "hosts list");
    const parsed = parseJson<{ hosts?: { host?: { label?: string }; label?: string }[] }>(result.stdout);
    return (parsed?.hosts ?? []).map(entry => entry.host?.label ?? entry.label).filter((label): label is string => Boolean(label));
  }

  /** Error text never carries `rexEnv` values. */
  async collect(targets: readonly DiskMachine[], options: { signal: AbortSignal }): Promise<MachineDisk[]> {
    try {
      return await this.collectAll(targets, options);
    } catch (error) {
      if (error instanceof CollectorUnavailableError) throw new CollectorUnavailableError(this.clean(error.message));
      throw new Error(this.clean(error instanceof Error ? error.message : String(error)));
    }
  }

  private async collectAll(targets: readonly DiskMachine[], { signal }: { signal: AbortSignal }): Promise<MachineDisk[]> {
    if (targets.length === 0) return [];
    const result = (target: DiskMachine, status: MachineDisk["status"], message: string | null, filesystems: MachineDisk["filesystems"] = []): MachineDisk => ({
      label: target.label, status, message: message === null ? null : this.clean(message), filesystems,
      collectedAt: status === "ok" ? Date.now() : null, checkedAt: Date.now(), refreshing: false,
    });
    const hosts = await this.checkHosts([...new Set(targets.map(target => target.rexHost))], signal);
    if (typeof hosts === "string") return targets.map(target => result(target, "error", hosts));
    const byLabel = new Map(hosts.map(host => [host.label, host]));
    return mapLimit(targets, HOST_CONCURRENCY, async target => {
      const host = byLabel.get(target.rexHost);
      if (!host || host.status === "unknown") return result(target, "unreachable", `rex has no host named "${target.rexHost}"`);
      if (host.status !== "reachable") {
        const why = host.detail ?? host.status.replaceAll("_", " ");
        return result(target, "unreachable", `${host.status === "down" ? "Rex server down" : "Not reachable"}: ${why}`);
      }
      try {
        // Tracked until its session is killed, so disposal waits for the cleanup too.
        const filesystems = await this.sessions.withHostLock(target.rexHost, () => this.sessions.track(this.collectHost(target, signal)));
        return result(target, "ok", null, filesystems);
      } catch (error) {
        if (error instanceof CollectorUnavailableError) throw error;
        if (error instanceof ToolMissingError) return result(target, "tool-missing", `${this.dyskArgs()[0]} not found on ${target.label}`);
        if (error instanceof HostUnreachableError) return result(target, "unreachable", `Not reachable: ${error.message}`);
        return result(target, "error", error instanceof Error ? error.message : String(error));
      }
    });
  }

  /**
   * `rex hosts check` once for all labels. Rex rejects the whole call for an unknown label, so
   * unknown labels are dropped and the rest checked again. Returns rex's error text on failure.
   */
  private async checkHosts(labels: string[], signal: AbortSignal): Promise<HostCheck[] | string> {
    const unknown: HostCheck[] = [];
    let remaining = labels;
    while (remaining.length > 0) {
      const check = complete(await this.rex(["hosts", "check", "--json", ...remaining], CHECK_TIMEOUT_MS, signal), "hosts check");
      const hosts = parseJson<{ hosts?: HostCheck[] }>(check.stdout)?.hosts;
      if (hosts) return [...hosts, ...unknown];
      const reason = this.lastLine(check) || "rex could not check the hosts";
      const missing = /no host has that label: "([^"]+)"/.exec(reason)?.[1];
      if (!missing || !remaining.includes(missing)) return reason;
      unknown.push({ label: missing, status: "unknown", detail: `rex has no host named "${missing}"` });
      remaining = remaining.filter(label => label !== missing);
    }
    return unknown;
  }

  /** dysk's command line, with `--json` added unless it is already there. */
  private dyskArgs(): string[] {
    const args = this.options.dyskCommand.split(/\s+/).filter(Boolean);
    return args.includes("--json") ? args : [...args, "--json"];
  }

  private async collectHost(target: DiskMachine, signal: AbortSignal) {
    const { timeoutMs } = this.options;
    const host = target.rexHost;
    const on = (args: string[]) => ["-S", host, ...args];
    await this.sessions.retryKills(host);
    await this.killLeftovers(host);
    // The time limit starts after cleanup, so cleanup never eats into dysk's time.
    const deadline = Date.now() + timeoutMs;
    const remaining = () => {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Collection took longer than ${Math.round(timeoutMs / 1000)}s`);
      return left;
    };
    const session = this.sessions.newName(deadline + SESSION_SLACK_MS);
    try {
      const created = complete(await this.rex(on(["new", session, "--json", "--keep-open", "--", ...this.dyskArgs()]), remaining(), signal), "new");
      const blockId = created.code === 0
        ? parseJson<{ initial_windows?: { block_ids?: string[] }[] }>(created.stdout)?.initial_windows?.[0]?.block_ids?.[0]
        : undefined;
      if (!blockId) {
        const reason = this.lastLine(created) || "rex did not start the dysk session";
        throw CONNECT_FAILURE.test(reason) ? new HostUnreachableError(shortReason(reason)) : new Error(reason);
      }
      const seconds = Math.max(1, Math.floor(remaining() / 1000));
      // `wait` exits non-zero when dysk does, so its JSON is read whatever its exit code.
      const waited = complete(await this.rex(on(["wait", blockId, "--for", `${seconds}s`, "--json"]), remaining() + 5000, signal), "wait");
      const exit = parseJson<{ exit_code?: number; error?: string }>(waited.stdout.trim().split("\n")[0] ?? "");
      if (!exit || typeof exit.exit_code !== "number") throw new Error(this.lastLine(waited) || "rex did not report dysk's exit");
      const captured = complete(await this.rex(on(["capture", "-b", blockId, "--unwrap", "--trim"]), remaining(), signal), "capture");
      if (captured.code !== 0) throw new Error(this.lastLine(captured) || `rex capture exited with ${captured.code}`);
      if (exit.exit_code !== 0) {
        if (exit.exit_code === 127 || /command not found|not found|No such file/i.test(captured.stdout)) throw new ToolMissingError();
        throw new Error(`${this.dyskArgs()[0]} exited with ${exit.exit_code}: ${this.lastLine({ ...captured, stderr: "" })}`.trim());
      }
      return parseDysk(captured.stdout, target.mounts);
    } finally {
      await this.sessions.kill(host, session, this.runner);
    }
  }

  /**
   * Kill sessions an earlier run of this installation left behind on the host: only names in
   * this installation's namespace, and only once they are past the expiry their name records.
   */
  private async killLeftovers(host: string) {
    const listed = await this.rex(["-S", host, "session", "ls", "--json"], KILL_TIMEOUT_MS).catch(() => null);
    if (!listed || listed.timedOut || listed.truncated || listed.code !== 0) return;
    const sessions = parseJson<{ sessions?: { label?: string }[] }>(listed.stdout)?.sessions ?? [];
    const cutoff = Date.now() - LEFTOVER_MARGIN_MS;
    for (const label of sessions.map(item => item.label ?? "")) {
      const expiresAt = this.sessions.expiresAt(label);
      if (expiresAt !== null && expiresAt < cutoff) await this.sessions.kill(host, label, this.runner);
    }
  }
}

/** Rex's dial errors repeat the URL and every attempt; keep the final cause. */
function shortReason(text: string): string {
  const cause = text.split(/:\s+/).pop() ?? text;
  return cause.length > 120 ? `${cause.slice(0, 119)}…` : cause;
}

