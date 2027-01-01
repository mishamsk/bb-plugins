/**
 * Free space per machine without a scan (lead). Each online machine's host worker runs dysk on the
 * home volume (the host `volume` call): read-only, it never scans, cleans or prunes. Readings live
 * in memory; the background refresh, the page's first read and scans and cleanups keep them current.
 */
import type { Machine, MachineFreeSpace, Volume } from "../shared/model.ts";

export type FreeSpaceDeps = {
  machines(): Promise<Machine[]>;
  /** One dysk read of the machine's main volume through its host worker. */
  read(machine: Machine, signal: AbortSignal): Promise<{ volume: Volume | null; error: string | null }>;
  /** The machine's low-space threshold in bytes, or null when none is set. */
  lowSpaceBytes(machine: Machine): Promise<number | null>;
  /** Readings changed: refresh the page and the badge. */
  changed(): void;
  log(text: string): void;
  now(): number;
};

type Reading = { volume: Volume | null; readAt: number | null; error: string | null };

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Below a set threshold only: no threshold or no reading is never low. */
export const isLow = (volume: Volume | null, lowSpaceBytes: number | null) =>
  volume !== null && lowSpaceBytes !== null && volume.availableBytes < lowSpaceBytes;

export class FreeSpace {
  private readonly readings = new Map<string, Reading>();
  private running: Promise<void> | null = null;
  private queued: Promise<void> | null = null;
  private refreshed = false;
  private readonly deps: FreeSpaceDeps;
  private readonly signal: AbortSignal;
  constructor(deps: FreeSpaceDeps, signal: AbortSignal) { this.deps = deps; this.signal = signal; }

  /**
   * Read every online machine once. A call while a refresh runs joins it, unless `fresh` (settings
   * changed): then one more read follows the running one, so it uses the new settings.
   */
  refresh(fresh = false): Promise<void> {
    if (fresh && this.running) {
      this.queued ??= this.running.catch(() => {}).then(() => { this.queued = null; return this.refresh(); });
      return this.queued;
    }
    this.running ??= this.readAll().finally(() => { this.running = null; });
    return this.running;
  }

  private async readAll() {
    const machines = await this.deps.machines();
    await Promise.all(machines.filter(machine => machine.connected).map(async machine => {
      const result = await this.deps.read(machine, this.signal).catch(error => ({ volume: null, error: errorText(error) }));
      if (this.signal.aborted) return;
      const last = this.readings.get(machine.id);
      this.readings.set(machine.id, result.volume
        ? { volume: result.volume, readAt: this.deps.now(), error: null }
        : { volume: last?.volume ?? null, readAt: last?.readAt ?? null, error: result.error ?? "dysk returned no volume" });
    }));
    this.refreshed = true;
    if (!this.signal.aborted) this.deps.changed();
  }

  /** A volume read by a scan or a cleanup. */
  record(machineId: string, volume: Volume) {
    this.readings.set(machineId, { volume, readAt: this.deps.now(), error: null });
    this.deps.changed();
  }

  /** Every listed machine with its last reading. Waits for a read when asked or when none has run yet. */
  async view(refresh = false): Promise<MachineFreeSpace[]> {
    if (refresh || !this.refreshed) await this.refresh().catch(error => this.deps.log(`Free space could not be read: ${errorText(error)}`));
    const machines = await this.deps.machines();
    return Promise.all(machines.map(async machine => {
      const reading = this.readings.get(machine.id) ?? { volume: null, readAt: null, error: null };
      const lowSpaceBytes = await this.deps.lowSpaceBytes(machine).catch(() => null);
      return { machineId: machine.id, ...reading, lowSpaceBytes, low: isLow(reading.volume, lowSpaceBytes) };
    }));
  }

  /** How many listed machines are below their threshold by their last reading. Never reads a machine. */
  async lowCount(): Promise<number> {
    const machines = await this.deps.machines();
    const low = await Promise.all(machines.map(async machine =>
      isLow(this.readings.get(machine.id)?.volume ?? null, await this.deps.lowSpaceBytes(machine).catch(() => null))));
    return low.filter(Boolean).length;
  }
}
