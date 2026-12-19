/**
 * The machine's tool environment: the configured shell's environment, per-tool launchers from
 * settings, and PATH lookup. The shell runs one fixed script; nothing from callers reaches it.
 */
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { CommandSpec, ToolId, ToolStatus } from "../shared/model.ts";
import { limits, type ResolvedMachine } from "../shared/settings.ts";
import type { RunOptions, RunResult, Runner, ToolEnv } from "../shared/source.ts";

export type ShellInfo = { mode: "login" | "explicit" | "none"; path: string | null; message: string | null };
export type ShellEnv = { env: Record<string, string>; info: ShellInfo; captured: boolean };

const marker = "__DISK_SWEEP_ENV__";
/** Fixed script: a marker (so login-file output is skipped), then the environment, NUL-separated where env supports it. */
const envScript = `printf '\\n${marker}\\n'; /usr/bin/env -0 2>/dev/null || /usr/bin/env`;
/** Shell bookkeeping that differs per process and means nothing to tools. */
const volatile = new Set(["SHLVL", "PWD", "OLDPWD", "_"]);

export function parseEnvOutput(stdout: string): Record<string, string> | null {
  const at = stdout.indexOf(`${marker}\n`);
  if (at < 0) return null;
  const body = stdout.slice(at + marker.length + 1);
  const env: Record<string, string> = {};
  if (body.includes("\0")) {
    for (const entry of body.split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
  } else {
    // Newline-separated: a line that does not start a NAME= entry continues the previous value.
    let last: string | null = null;
    for (const line of body.split("\n")) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(line);
      if (match) { env[match[1]!] = match[2]!; last = match[1]!; } else if (last && line) env[last] += `\n${line}`;
    }
  }
  for (const name of volatile) delete env[name];
  return Object.keys(env).length > 0 ? env : null;
}

/**
 * Capture the environment a login shell gives tools on this machine. On failure the worker's own
 * environment is used and the reason is reported.
 */
export async function captureShellEnv(machine: ResolvedMachine, deps: {
  runner: Runner; workerEnv: Readonly<Record<string, string | undefined>>; loginShell: string | null; cwd: string; signal: AbortSignal;
}): Promise<ShellEnv> {
  const worker = Object.fromEntries(Object.entries(deps.workerEnv).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  if (machine.shell === "none") return { env: worker, info: { mode: "none", path: null, message: null }, captured: false };
  const mode = machine.shell === "login" ? "login" : "explicit";
  const shell = machine.shell === "login" ? deps.loginShell : machine.shell;
  const fallback = (message: string): ShellEnv => ({ env: worker, info: { mode, path: shell, message: `${message}; using the bb worker environment` }, captured: false });
  if (!shell || !isAbsolute(shell)) return fallback("No login shell is set for this user");
  try {
    const result = await deps.runner([shell, "-l", "-c", envScript], { cwd: deps.cwd, env: worker, timeoutMs: 15000, maxOutputBytes: 1 << 20, signal: deps.signal });
    if (result.timedOut) return fallback(`${shell} did not finish within 15 seconds`);
    const env = parseEnvOutput(result.stdout);
    if (!env) return fallback(`${shell} printed no environment (exit ${result.exitCode ?? result.signal})`);
    return { env, info: { mode, path: shell, message: null }, captured: true };
  } catch (error) {
    return fallback(`${shell} could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function executable(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile() && (await access(path, constants.X_OK), true); } catch { return false; }
}

export async function findOnPath(tool: string, pathValue: string | undefined): Promise<string | null> {
  for (const dir of (pathValue ?? "").split(":")) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, tool);
    if (await executable(candidate)) return candidate;
  }
  return null;
}

type ToolsOptions = { machine: ResolvedMachine; shell: ShellEnv; runner: Runner; neutralCwd: string; signal: AbortSignal };

export class MachineTools implements ToolEnv {
  readonly env: Readonly<Record<string, string>>;
  private readonly statuses = new Map<ToolId, Promise<ToolStatus>>();
  private readonly options: ToolsOptions;
  constructor(options: ToolsOptions) { this.options = options; this.env = options.shell.env; }

  resolve(tool: ToolId): Promise<ToolStatus> {
    let status = this.statuses.get(tool);
    if (!status) { status = this.lookup(tool); this.statuses.set(tool, status); }
    return status;
  }

  private async lookup(tool: ToolId): Promise<ToolStatus> {
    const base = { tool, version: null };
    if ((this.options.machine.disabled as string[]).includes(tool)) return { ...base, state: "disabled", argv: null, source: null, message: "Turned off in this machine's settings" };
    const override = this.options.machine.binaries[tool];
    if (override) {
      return await executable(override[0]!)
        ? { ...base, state: "found", argv: [...override], source: "override", message: null }
        : { ...base, state: "error", argv: null, source: "override", message: `Configured ${tool} launcher ${override[0]} is not an executable file` };
    }
    const found = await findOnPath(tool, this.env.PATH);
    return found
      ? { ...base, state: "found", argv: [found], source: this.options.shell.captured ? "shell" : "worker", message: null }
      : { ...base, state: "missing", argv: null, source: null, message: `${tool} is not on the ${this.options.shell.captured ? "shell" : "worker"} PATH` };
  }

  async command(tool: ToolId, args: readonly string[], options: RunOptions = {}): Promise<CommandSpec | null> {
    const status = await this.resolve(tool);
    if (status.state !== "found" || !status.argv) return null;
    return {
      argv: [...status.argv, ...args], cwd: options.cwd ?? this.options.neutralCwd,
      env: { ...options.env }, timeoutMs: options.timeoutMs ?? limits.defaultCommandTimeoutMs,
    };
  }

  async run(tool: ToolId, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
    const spec = await this.command(tool, args, options);
    if (!spec) throw new Error(`${tool} is not available on this machine`);
    return this.runSpec(spec, options.maxOutputBytes);
  }

  /** Run a reviewed command spec in this environment. */
  async runSpec(spec: CommandSpec, maxOutputBytes = 1 << 20): Promise<RunResult> {
    const result = await this.options.runner(spec.argv, {
      cwd: spec.cwd, env: { ...this.env, ...spec.env }, timeoutMs: spec.timeoutMs, maxOutputBytes, signal: this.options.signal,
    });
    return { argv: [...spec.argv], ...result };
  }
}
