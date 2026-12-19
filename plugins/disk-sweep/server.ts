/**
 * Server entry (lead): settings, page RPCs, the held plan, scan and apply jobs, and the read-only
 * `bb disk-sweep scan` command. Nothing runs on its own: every scan and apply starts from a user action.
 */
import { cliCommand, defineCli, PLUGIN_CLI_OUTPUT_MAX_BYTES, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { stateChannel, uiContract } from "./src/shared/contract.ts";
import { settingsDescriptors } from "./src/shared/settings.ts";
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
  const service = new ServerService({
    host, sources: serverSources, sdk: bb.sdk,
    settings: async () => {
      const values = await settings.get();
      return { machines: values.machines, scanTimeoutMinutes: values.scanTimeoutMinutes };
    },
    storeDir: () => bb.storage.experimental_directory(),
    publish: machineId => { try { bb.realtime.publish(stateChannel, { machineId }); } catch { /* no page open */ } },
    log: text => bb.log.warn(text),
    now: () => Date.now(),
  });
  host.experimental_onSignal("progress", ({ payload }) => service.progress(payload.jobId, payload.text));

  bb.rpc.register(uiContract, {
    machines: async () => ({ machines: await service.machines() }),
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
