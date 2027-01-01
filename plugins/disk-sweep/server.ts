/**
 * Server entry (lead): settings, page RPCs, the held plan, scan and apply jobs, and the read-only
 * `bb disk-sweep scan` command. Every scan and apply starts from a user action; the only thing that
 * runs on its own is the read-only free-space refresh (dysk on each online machine, every
 * `refreshSeconds`), which feeds the home view and the navigation badge.
 */
import { cliCommand, defineCli, PLUGIN_CLI_OUTPUT_MAX_BYTES, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { freeSpaceTag, stateChannel, uiContract } from "./src/shared/contract.ts";
import { lowSpaceBytes, resolveMachine, settingsDescriptors } from "./src/shared/settings.ts";
import { FreeSpace } from "./src/server/freespace.ts";
import { formatReport, reportJson } from "./src/server/format.ts";
import { serverSources } from "./src/server/registry.ts";
import { createHostClient, ServerService, UserError, type Caller } from "./src/server/service.ts";

/** bb says who called: another plugin, or a person (the app, the bb CLI, an agent) acting for a bb user. */
type RpcContext = { experimental_caller?: { kind: "plugin"; pluginId: string } | { kind: "client" }; experimental_user?: { id: string } };
const callerOf = (context: unknown): Caller => {
  const rpc = (context ?? {}) as RpcContext;
  return {
    pluginId: rpc.experimental_caller?.kind === "plugin" ? rpc.experimental_caller.pluginId : null,
    userId: rpc.experimental_user?.id ?? null,
  };
};

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define(settingsDescriptors);
  const host = createHostClient(bb);
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  const invalidate = () => { if (!lifetime.signal.aborted) bb.rpc.experimental_invalidate([freeSpaceTag]); };
  const freeSpace = new FreeSpace({
    machines: () => service.machines(),
    read: async (machine, signal) => host.call("volume", { machine: resolveMachine((await settings.get()).machines, machine) }, { hostId: machine.id, signal, timeoutMs: 60000 }),
    lowSpaceBytes: async machine => lowSpaceBytes((await settings.get()).machines, machine),
    changed: invalidate,
    log: text => bb.log.warn(text),
    now: () => Date.now(),
  }, lifetime.signal);
  const service = new ServerService({
    host, sources: serverSources, sdk: bb.sdk,
    settings: async () => {
      const values = await settings.get();
      return { machines: values.machines, scanTimeoutMinutes: values.scanTimeoutMinutes };
    },
    storeDir: () => bb.storage.experimental_directory(),
    publish: machineId => { try { bb.realtime.publish(stateChannel, { machineId }); } catch { /* no page open */ } },
    onVolume: (machineId, volume) => freeSpace.record(machineId, volume),
    log: text => bb.log.warn(text),
    now: () => Date.now(),
  });
  host.experimental_onSignal("progress", ({ payload }) => service.progress(payload.jobId, payload.text));

  // Keep free space and the badge current while the page is closed. bb's schedules are cron (a
  // minute at best), so a service with a timer runs until unload. A refresh due while one runs joins it.
  let timer: { seconds: number; handle: NodeJS.Timeout } | null = null;
  const refresh = (fresh = false) => void freeSpace.refresh(fresh).catch(error => bb.log.warn(`Free space refresh failed: ${error instanceof Error ? error.message : String(error)}`));
  const every = (seconds: number) => {
    if (timer?.seconds === seconds) return;
    clearInterval(timer?.handle);
    timer = { seconds, handle: setInterval(() => refresh(), seconds * 1000) };
  };
  bb.background.service("free-space", {
    async start(signal) {
      const { refreshSeconds } = await settings.get();
      if (signal.aborted) return;
      every(refreshSeconds);
      refresh();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      clearInterval(timer?.handle);
      timer = null;
    },
  });
  // A new cadence applies at once. New machine settings (thresholds, dysk launcher, shell) update
  // the badge at once and read free space again with them, without waiting for the interval.
  settings.onChange((next, previous) => {
    if (timer && next.refreshSeconds !== previous.refreshSeconds) every(next.refreshSeconds);
    if (next.machines !== previous.machines) { invalidate(); refresh(true); }
  });

  bb.rpc.register(uiContract, {
    machines: async () => ({ machines: await service.machines() }),
    freeSpace: async input => ({ machines: await freeSpace.view(input?.refresh === true) }),
    badge: async () => ({ count: await freeSpace.lowCount() }),
    state: ({ machineId }, context) => service.state(machineId, callerOf(context)),
    startScan: ({ machineId }, context) => service.startScan(machineId, callerOf(context)),
    cancelScan: ({ machineId }, context) => service.cancelScan(machineId, callerOf(context)),
    dryRun: ({ machineId, scanId, selections }, context) => service.dryRun(machineId, scanId, selections, callerOf(context)),
    apply: (input, context) => service.apply(input, callerOf(context)),
    discardPlan: ({ machineId, token }, context) => service.discardPlan(machineId, token, callerOf(context)),
  });

  bb.cli.register(defineCli({
    name: "disk-sweep",
    summary: "Read-only disk report for one machine",
    commands: {
      scan: cliCommand({
        summary: "Scan one machine and print its disk report. Read-only; cleanup happens only from the Disk Sweep page.",
        options: {
          machine: { type: "string", required: true, description: "bb machine id or name" },
          json: { type: "boolean", description: "Print the report as JSON" },
        },
        async run(input) {
          try {
            const machine = await service.machine(input.options.machine);
            const report = await service.scanNow(machine.id);
            return { exitCode: 0, stdout: input.options.json ? reportJson(report, PLUGIN_CLI_OUTPUT_MAX_BYTES) : formatReport(report, machine.name) };
          } catch (error) {
            if (error instanceof UserError) throw new PluginCliError(error.message, { code: "disk_sweep_refused" });
            throw error;
          }
        },
      }),
    },
  }));
}
