import type { MachineDisk } from "../contract.ts";
import type { DiskMachine } from "../settings.ts";

/**
 * Collects disk usage for a list of machines. The page, the cache and the RPC only see
 * `MachineDisk`; another way to collect is a new collector and a server wiring change.
 */
export interface DiskCollector {
  readonly id: string;
  /** One result per target, in order. Per-machine failures are results; a throw means the collector cannot run at all. */
  collect(targets: readonly DiskMachine[], options: { signal: AbortSignal }): Promise<MachineDisk[]>;
  /** Host labels to suggest when no machines are configured. */
  suggestTargets?(options: { signal: AbortSignal }): Promise<string[]>;
}

/** The collector cannot run on this server, such as when its tool is missing. */
export class CollectorUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CollectorUnavailableError";
  }
}
