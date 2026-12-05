import { randomBytes } from "node:crypto";
import type { MachineDisk } from "../contract.ts";
import { ExecutableMissingError, mapLimit, redact, resolveExecutable, rexFallbacks, runProcess, type ExecResult } from "../exec.ts";
import type { DiskMachine } from "../settings.ts";
import { CollectorUnavailableError, type DiskCollector } from "./collector.ts";
import { parseDysk } from "./dysk.ts";

export const SESSION_PREFIX = "bb-mission-control-";
const HOST_CONCURRENCY = 2;
const CHECK_TIMEOUT_MS = 30_000;
const KILL_TIMEOUT_MS = 10_000;

export type RexDyskOptions = { rexExecutable: string; env: Record<string, string>; dyskCommand: string; timeoutMs: number };

type HostCheck = { label: string; status: string; detail?: string };

const CONNECT_FAILURE = /connecting to API|dial tcp|no such host|connection refused|timed out|unreachable/i;

class HostUnreachableError extends Error {}

function parseJson<T>(text: string): T | null {
  try { return JSON.parse(text) as T; } catch { return null; }
}

/**
 * Collects disk usage by running dysk on each host through rex: check the hosts once, then per
 * reachable host open a background session running `dysk --json`, wait for its block, capture
 * the output and always kill the session.
 */
export class RexDyskCollector implements DiskCollector {
  readonly id = "rex-dysk";
  private readonly getOptions: () => RexDyskOptions;
  private readonly hostLocks = new Map<string, Promise<unknown>>();

  constructor(getOptions: () => RexDyskOptions) {
    this.getOptions = getOptions;
  }

  private async rex(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<ExecResult> {
    const options = this.getOptions();
    const executable = resolveExecutable(options.rexExecutable, rexFallbacks());
    try {
      return await runProcess(executable, args, { env: { ...process.env, ...options.env }, timeoutMs, signal, maxBytes: 4 * 1024 * 1024 });
    } catch (error) {
      if (error instanceof ExecutableMissingError) {
        throw new CollectorUnavailableError(`rex was not found at "${this.getOptions().rexExecutable}". Set rexExecutable to its absolute path.`);
      }
      throw error;
    }
  }

  async suggestTargets({ signal }: { signal: AbortSignal }): Promise<string[]> {
    const result = await this.rex(["hosts", "list", "--json"], CHECK_TIMEOUT_MS, signal);
    const parsed = parseJson<{ hosts?: { host?: { label?: string }; label?: string }[] }>(result.stdout);
    return (parsed?.hosts ?? []).map(entry => entry.host?.label ?? entry.label).filter((label): label is string => Boolean(label));
  }

  /** Error text never carries `rexEnv` values. */
  async collect(targets: readonly DiskMachine[], options: { signal: AbortSignal }): Promise<MachineDisk[]> {
    const secrets = Object.values(this.getOptions().env);
    try {
      return await this.collectAll(targets, options, (text: string) => redact(text, secrets));
    } catch (error) {
      if (error instanceof CollectorUnavailableError) throw new CollectorUnavailableError(redact(error.message, secrets));
      throw new Error(redact(error instanceof Error ? error.message : String(error), secrets));
    }
  }

  private async collectAll(targets: readonly DiskMachine[], { signal }: { signal: AbortSignal }, clean: (text: string) => string): Promise<MachineDisk[]> {
    if (targets.length === 0) return [];
    const result = (target: DiskMachine, status: MachineDisk["status"], message: string | null, filesystems: MachineDisk["filesystems"] = []): MachineDisk => ({
      label: target.label, status, message: message === null ? null : clean(message), filesystems, collectedAt: status === "ok" ? Date.now() : null, checkedAt: Date.now(), refreshing: false,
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
        const filesystems = await this.withHostLock(target.rexHost, () => this.collectHost(target, signal));
        return result(target, "ok", null, filesystems);
      } catch (error) {
        if (error instanceof CollectorUnavailableError) throw error;
        if (error instanceof ToolMissingError) return result(target, "tool-missing", `${this.getOptions().dyskCommand} not found on ${target.label}`);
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
      const check = await this.rex(["hosts", "check", "--json", ...remaining], CHECK_TIMEOUT_MS, signal);
      const hosts = parseJson<{ hosts?: HostCheck[] }>(check.stdout)?.hosts;
      if (hosts) return [...hosts, ...unknown];
      const reason = lastLine(check) || "rex could not check the hosts";
      const missing = /no host has that label: "([^"]+)"/.exec(reason)?.[1];
      if (!missing || !remaining.includes(missing)) return reason;
      unknown.push({ label: missing, status: "unknown", detail: `rex has no host named "${missing}"` });
      remaining = remaining.filter(label => label !== missing);
    }
    return unknown;
  }

  /** One collection per host at a time, so the leftover cleanup never kills an active session. */
  private async withHostLock<T>(host: string, run: () => Promise<T>): Promise<T> {
    const previous = this.hostLocks.get(host) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(run);
    this.hostLocks.set(host, current);
    try { return await current; } finally {
      if (this.hostLocks.get(host) === current) this.hostLocks.delete(host);
    }
  }

  private async collectHost(target: DiskMachine, signal: AbortSignal) {
    const { dyskCommand, timeoutMs } = this.getOptions();
    const deadline = Date.now() + timeoutMs;
    const remaining = () => {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`Collection took longer than ${Math.round(timeoutMs / 1000)}s`);
      return left;
    };
    const on = (args: string[]) => ["-S", target.rexHost, ...args];
    await this.killLeftovers(target.rexHost);
    const session = `${SESSION_PREFIX}${randomBytes(4).toString("hex")}`;
    try {
      const created = await this.rex(on(["new", session, "--json", "--keep-open", "--", ...dyskCommand.split(/\s+/).filter(Boolean), "--json"]), remaining(), signal);
      const blockId = parseJson<{ initial_windows?: { block_ids?: string[] }[] }>(created.stdout)?.initial_windows?.[0]?.block_ids?.[0];
      if (!blockId) {
        const reason = lastLine(created) || "rex did not start the dysk session";
        throw CONNECT_FAILURE.test(reason) ? new HostUnreachableError(shortReason(reason)) : new Error(reason);
      }
      const seconds = Math.max(1, Math.floor(remaining() / 1000));
      const waited = await this.rex(on(["wait", blockId, "--for", `${seconds}s`, "--json"]), remaining() + 5000, signal);
      const exit = parseJson<{ exit_code?: number; error?: string }>(waited.stdout.trim().split("\n")[0] ?? "");
      if (!exit || typeof exit.exit_code !== "number") throw new Error(lastLine(waited) || "rex did not report dysk's exit");
      const captured = await this.rex(on(["capture", "-b", blockId, "--unwrap", "--trim"]), remaining(), signal);
      if (exit.exit_code !== 0) {
        if (/command not found|not found|No such file/i.test(captured.stdout)) throw new ToolMissingError();
        throw new Error(`${dyskCommand} exited with ${exit.exit_code}: ${captured.stdout.trim().split("\n").pop() ?? ""}`.trim());
      }
      return parseDysk(captured.stdout, target.mounts);
    } finally {
      await this.rex(on(["kill", session]), KILL_TIMEOUT_MS).catch(() => {});
    }
  }

  /** Kill sessions a crashed earlier run left behind on this host. */
  private async killLeftovers(host: string) {
    const listed = await this.rex(["-S", host, "session", "ls", "--json"], KILL_TIMEOUT_MS).catch(() => null);
    const sessions = listed ? parseJson<{ sessions?: { label?: string }[] }>(listed.stdout)?.sessions ?? [] : [];
    for (const label of sessions.map(item => item.label).filter((label): label is string => label?.startsWith(SESSION_PREFIX) ?? false)) {
      await this.rex(["-S", host, "kill", label], KILL_TIMEOUT_MS).catch(() => {});
    }
  }
}

class ToolMissingError extends Error {}

/** Rex's dial errors repeat the URL and every attempt; keep the final cause. */
function shortReason(text: string): string {
  const cause = text.split(/:\s+/).pop() ?? text;
  return cause.length > 120 ? `${cause.slice(0, 119)}…` : cause;
}

function lastLine(result: ExecResult): string {
  return (result.stderr || result.stdout).trim().split("\n").pop() ?? "";
}
