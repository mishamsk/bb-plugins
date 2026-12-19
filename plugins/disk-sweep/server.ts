/**
 * Server entry (lead): settings, page RPCs, the held plan, scan and apply jobs, and the
 * `bb disk-sweep scan` command. Nothing runs on its own: every scan and apply starts from a user action.
 */
import { cliCommand, defineCli, PluginCliError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { hostContract, hostSignals, uiContract } from "./src/shared/contract.ts";
import { settingsDescriptors } from "./src/shared/settings.ts";

const notYet = () => { throw new Error("Disk Sweep is not implemented yet"); };

export default function plugin(bb: BbPluginApi) {
  bb.settings.define(settingsDescriptors);
  bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });

  bb.rpc.register(uiContract, {
    machines: notYet, state: notYet, startScan: notYet, cancelScan: notYet,
    dryRun: notYet, apply: notYet, discardPlan: notYet,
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
        async run() {
          throw new PluginCliError("Disk Sweep scan is not implemented yet", { code: "not_implemented" });
        },
      }),
    },
  }));
}
