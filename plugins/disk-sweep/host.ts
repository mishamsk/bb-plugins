/**
 * Host worker entry (lead). Runs on the chosen machine: resolves the shell environment and tools,
 * sizes paths with dust, reads the volume with dysk, and runs reviewed steps.
 */
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, hostSignals } from "./src/shared/contract.ts";

const pending = (method: string) => async (): Promise<never> => { throw new Error(`Disk Sweep host ${method} is not implemented yet`); };

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    probe: pending("probe"),
    scan: pending("scan"),
    plan: pending("plan"),
    apply: pending("apply"),
    runSteps: pending("runSteps"),
    volume: pending("volume"),
    sizePaths: pending("sizePaths"),
    sizeChildren: pending("sizeChildren"),
  },
});
