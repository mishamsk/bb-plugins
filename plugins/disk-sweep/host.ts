/**
 * Host worker entry (lead). Runs on the chosen machine: resolves the shell environment and tools,
 * sizes paths with dust, reads the volume with dysk, and runs reviewed steps after re-deriving them.
 */
import { homedir, tmpdir, userInfo } from "node:os";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, hostSignals } from "./src/shared/contract.ts";
import { spawnRunner } from "./src/host/exec.ts";
import { hostSources } from "./src/host/registry.ts";
import { HostService, readWorktreeBranch } from "./src/host/service.ts";

let service: HostService | null = null;
function serviceFor(dataDir: string) {
  if (!service) {
    let loginShell: string | null = null;
    try { loginShell = userInfo().shell || null; } catch { /* no passwd entry */ }
    service = new HostService({
      runner: spawnRunner, sources: hostSources, dataDir, home: homedir(), platform: process.platform,
      workerEnv: process.env, loginShell, tempRoots: [tmpdir(), process.platform === "darwin" ? "/private/tmp" : "/tmp"], now: () => Date.now(),
    });
  }
  return service;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    probe: ({ machine }, context) => serviceFor(context.experimental_paths.dataDir).probe(machine, context.signal),
    scan: (input, context) => serviceFor(context.experimental_paths.dataDir).scan(input, context.signal,
      text => { void context.experimental_emitSignal("progress", { jobId: input.scanId, text }).catch(() => {}); }),
    plan: (input, context) => serviceFor(context.experimental_paths.dataDir).plan(input, context.signal),
    apply: (input, context) => serviceFor(context.experimental_paths.dataDir).apply(input, context.signal),
    runSteps: (input, context) => serviceFor(context.experimental_paths.dataDir).runSteps(input, context.signal),
    volume: ({ machine }, context) => serviceFor(context.experimental_paths.dataDir).volume(machine, context.signal),
    sizePaths: (input, context) => serviceFor(context.experimental_paths.dataDir).sizePaths(input, context.signal),
    inspectFolders: (input, context) => serviceFor(context.experimental_paths.dataDir).inspectFolders(input, context.signal),
    worktreeBranch: ({ path }) => readWorktreeBranch(path),
    sizeChildren: (input, context) => serviceFor(context.experimental_paths.dataDir).sizeChildren(input, context.signal),
  },
});
