/**
 * Counting bytes once when paths nest. Shared by the server's dry-run totals and available to the
 * page, so the review and the selection add up the same way.
 */
import type { Estimate } from "./model.ts";

export type Overlap = "none" | "covered" | "partial";

export const within = (path: string, parent: string) => path === parent || path.startsWith(parent.endsWith("/") ? parent : `${parent}/`);

/**
 * How each entry's paths relate to the other entries. `covered`: every path sits inside another
 * entry's path (an identical path set counts once, for the earlier entry), so its bytes are already
 * counted. `partial`: some paths overlap another entry, so its share cannot be split and counts as
 * unknown. Entries without paths never overlap.
 */
export function overlaps(entries: readonly { id: string; paths: readonly string[] }[]): Map<string, Overlap> {
  const result = new Map<string, Overlap>();
  entries.forEach((entry, index) => {
    const others = entries.flatMap((other, otherIndex) => otherIndex === index ? [] : other.paths.map(path => ({ path, otherIndex })));
    const counted = (path: string) => others.some(other => within(path, other.path) && !(other.path === path && other.otherIndex > index));
    if (entry.paths.length > 0 && entry.paths.every(counted)) result.set(entry.id, "covered");
    else result.set(entry.id, entry.paths.some(counted) ? "partial" : "none");
  });
  return result;
}

export type Totals = { operations: number; exactBytes: number; aboutBytes: number; upToBytes: number; unknownCount: number };

/** Sum each estimate kind separately, counting nested paths once and overlapping ones as unknown. */
export function totals(entries: readonly { id: string; paths: readonly string[]; gain: Estimate }[]): Totals {
  const kinds = overlaps(entries);
  const result: Totals = { operations: entries.length, exactBytes: 0, aboutBytes: 0, upToBytes: 0, unknownCount: 0 };
  for (const entry of entries) {
    const overlap = kinds.get(entry.id);
    if (overlap === "covered") continue;
    const { kind, bytes } = entry.gain;
    if (overlap === "partial" || kind === "unknown" || bytes === null) result.unknownCount += 1;
    else if (kind === "exact") result.exactBytes += bytes;
    else if (kind === "about") result.aboutBytes += bytes;
    else result.upToBytes += bytes;
  }
  return result;
}
