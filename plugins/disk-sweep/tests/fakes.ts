/**
 * Shared test fakes (lead-owned). Tests never run real tools or touch real caches: every tool call
 * goes through `fakeTools`, which throws on any argv it was not scripted for, and every path lives
 * under a fresh temporary directory from `fixtureRoot`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SizeResult } from "../src/shared/contract.ts";
import type { CommandSpec, ToolId, ToolStatus } from "../src/shared/model.ts";
import type { HostContext, HostReads, ProcessInfo, RunOptions, RunResult, ServerContext, ToolEnv } from "../src/shared/source.ts";
import type { ResolvedMachine } from "../src/shared/settings.ts";

export const testMachine: ResolvedMachine = { machineId: "host-test", shell: "none", binaries: {}, disabled: [] };

/** A temporary directory removed by the returned `cleanup`. */
export async function fixtureRoot(prefix = "disk-sweep-test-") {
  const root = await mkdtemp(join(tmpdir(), prefix));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

export type ScriptedCall = { tool: ToolId; args: readonly string[]; result?: Partial<Omit<RunResult, "argv">> };

/**
 * Tools found at `/fake/bin/<tool>` unless listed in `missing`. `run` answers only scripted calls
 * (exact argv match) and records every call in `calls`.
 */
export function fakeTools(script: readonly ScriptedCall[], options: { missing?: readonly ToolId[]; env?: Record<string, string> } = {}) {
  const calls: { tool: ToolId; args: string[]; options?: RunOptions }[] = [];
  const status = (tool: ToolId): ToolStatus => options.missing?.includes(tool)
    ? { tool, state: "missing", argv: null, source: null, version: null, message: `${tool} not found` }
    : { tool, state: "found", argv: [`/fake/bin/${tool}`], source: "shell", version: null, message: null };
  const tools: ToolEnv = {
    env: options.env ?? { HOME: "/fake/home", PATH: "/fake/bin" },
    async resolve(tool) { return status(tool); },
    async command(tool, args, runOptions): Promise<CommandSpec | null> {
      const found = status(tool);
      return found.argv ? { argv: [...found.argv, ...args], cwd: runOptions?.cwd ?? "/fake/neutral", env: { ...runOptions?.env }, timeoutMs: runOptions?.timeoutMs ?? 60000 } : null;
    },
    async run(tool, args, runOptions) {
      calls.push({ tool, args: [...args], options: runOptions });
      const found = status(tool);
      if (!found.argv) throw new Error(`${tool} is not available`);
      const match = script.find(call => call.tool === tool && call.args.length === args.length && call.args.every((arg, index) => arg === args[index]));
      if (!match) throw new Error(`Unscripted tool call: ${tool} ${args.join(" ")}`);
      return { argv: [...found.argv, ...args], exitCode: 0, signal: null, timedOut: false, stdout: "", stderr: "", ...match.result };
    },
  };
  return { tools, calls };
}

export function fakeHostContext(overrides: Partial<HostContext> & { sizes?: Record<string, number | null>; processList?: ProcessInfo[] } = {}): HostContext {
  const { sizes = {}, processList = [], ...rest } = overrides;
  return {
    machine: testMachine,
    platform: "darwin",
    home: "/fake/home",
    tools: fakeTools([]).tools,
    async size(paths) {
      return new Map(paths.map((path): [string, SizeResult] => [path, path in sizes
        ? { id: path, bytes: sizes[path] ?? null, error: sizes[path] === null ? "unreadable" : null }
        : { id: path, bytes: null, error: "not measured" }]));
    },
    async processes() { return processList; },
    isDisabled: feature => testMachine.disabled.includes(feature),
    neutralCwd: "/fake/neutral",
    signal: new AbortController().signal,
    now: () => Date.UTC(2026, 0, 15),
    progress() {},
    ...rest,
  };
}

/** `sdk` is a partial fake cast to the real type; supply only what the code under test calls. */
export function fakeServerContext(overrides: Partial<Omit<ServerContext, "sdk">> & { sdk?: unknown; rpc?: (pluginId: string, method: string, input: unknown) => unknown } = {}): ServerContext {
  const { sdk = {}, rpc, ...rest } = overrides;
  const host: HostReads = {
    async sizePaths(paths) { return paths.map(path => ({ id: path.id, bytes: null, error: "not measured" })); },
    async sizeChildren() { return { exists: false, children: [], error: null }; },
  };
  return {
    hostId: "host-test",
    machine: testMachine,
    sdk: sdk as ServerContext["sdk"],
    async callPluginRpc(pluginId, method, input) {
      if (!rpc) throw new Error(`Unexpected plugin RPC ${pluginId}.${method}`);
      return rpc(pluginId, method, input);
    },
    host,
    signal: new AbortController().signal,
    now: () => Date.UTC(2026, 0, 15),
    log() {},
    ...rest,
  };
}
