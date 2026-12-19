import { createHash } from "node:crypto";
import type { DraftOperation, Operation } from "./model.ts";

/** Canonical JSON: object keys sorted at every level, so equal operations hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function digestOperation(operation: DraftOperation | Operation): string {
  const { digest: _digest, ...rest } = operation as Operation;
  return createHash("sha256").update(canonicalJson(rest)).digest("hex");
}

export function sealOperation(operation: DraftOperation): Operation {
  return { ...operation, digest: digestOperation(operation) };
}
