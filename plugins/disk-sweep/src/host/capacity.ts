/**
 * Extra space macOS may free on demand, as an estimate: Foundation's capacity "for important usage"
 * minus its plain available capacity. Both come from one call on the home volume, so they describe
 * the same moment. It can include local snapshots and cached files, so it is never added to free
 * space, snapshot sizes or cleanup totals. `osascript` ships with macOS and runs as the user: no
 * elevated privileges, developer tools or setup, and the script controls no other app.
 */
import { z } from "zod";
import type { ExtraCapacity } from "../shared/model.ts";
import type { Runner } from "../shared/source.ts";

const script = `function run(argv) {
  ObjC.import("Foundation");
  const keys = ["NSURLVolumeTotalCapacityKey", "NSURLVolumeAvailableCapacityKey", "NSURLVolumeAvailableCapacityForImportantUsageKey"];
  const values = ObjC.deepUnwrap($.NSURL.fileURLWithPath(argv[0]).resourceValuesForKeysError($(keys), null)) || {};
  return JSON.stringify(keys.map(key => values[key]));
}`;

const bytes = z.number().int().nonnegative();
const readingSchema = z.tuple([bytes, bytes, bytes]);

/** `[total, available, available for important usage]`. Only a positive, consistent difference counts. */
export function parseCapacity(stdout: string): ExtraCapacity {
  const unavailable = (message: string): ExtraCapacity => ({ state: "unavailable", bytes: null, message });
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return unavailable("Could not be read"); }
  const reading = readingSchema.safeParse(value);
  if (!reading.success) return unavailable("Could not be read");
  const [total, available, important] = reading.data;
  if (available > total || important > total) return unavailable("The readings do not match");
  return important > available ? { state: "read", bytes: important - available, message: null } : unavailable("None reported by macOS");
}

export async function readExtraCapacity(runner: Runner, options: {
  platform: NodeJS.Platform; home: string; cwd: string; env: Record<string, string>; signal: AbortSignal;
}): Promise<ExtraCapacity> {
  if (options.platform !== "darwin") return { state: "not-applicable", bytes: null, message: null };
  const { cwd, env, signal } = options;
  const result = await runner(["/usr/bin/osascript", "-l", "JavaScript", "-e", script, options.home], { cwd, env, signal, timeoutMs: 20000, maxOutputBytes: 4096 }).catch(() => null);
  return parseCapacity(result && !result.timedOut && result.exitCode === 0 ? result.stdout : "");
}
