import type { ExperimentalLiveFileTarget, PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { fileKey, readFile } from "bb-annotation";
import { isFilePath } from "bb-file-tree";

/** A project's worktree or own checkout. bb has no environment for some of the latter. */
export type Checkout = {
  id: string; project: string; label: string; hostId: string;
  route: { projectId: string; environmentId: string } | { projectId: string; hostId: string };
};
export type FileTarget = ExperimentalLiveFileTarget | { kind: "checkout"; checkout: Checkout; path: string };

export function digest(text: string) {
  return bytesToHex(sha256(utf8ToBytes(text)));
}

// Labels can change with the search results. Keep machine paths out of
// metadata and use the same identity across listings of the same live file.
export function fileId(target: FileTarget) {
  return digest(target.kind === "checkout" ? JSON.stringify([target.kind, target.checkout.id, target.path]) : fileKey(target));
}

export async function readSource(sdk: PluginBrowserBbSdk, target: FileTarget, signal?: AbortSignal) {
  const { path } = target;
  if (target.kind !== "host" && !isFilePath(path)) throw new Error("Invalid file path");
  return target.kind === "checkout" ? sdk.projects.fileContent({ ...target.checkout.route, path, signal })
    : readFile(sdk, target, signal);
}
