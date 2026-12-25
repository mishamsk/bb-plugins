import type { ExperimentalLiveFileTarget, PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { isFilePath } from "bb-file-tree";

export function digest(text: string) {
  return bytesToHex(sha256(utf8ToBytes(text)));
}

// Labels can change with the search results. Keep machine paths out of
// metadata and use the same identity across listings of the same live file.
export function fileId(target: ExperimentalLiveFileTarget) {
  const root = target.kind === "host" ? target.hostId
    : target.kind === "workspace" ? target.environmentId : target.threadId;
  return digest(JSON.stringify([target.kind, root, target.path]));
}

export async function readSource(sdk: PluginBrowserBbSdk, target: ExperimentalLiveFileTarget, signal?: AbortSignal) {
  const { path } = target;
  if (target.kind === "host") return sdk.files.read({ hostId: target.hostId, path, signal });
  if (!isFilePath(path)) throw new Error("Invalid file path");
  if (target.kind === "workspace") {
    const { environmentId } = target;
    const { projectId } = await sdk.environments.get({ environmentId, signal });
    return sdk.projects.fileContent({ projectId, environmentId, path, signal });
  }
  const { hostId, storageRootPath: rootPath } = await sdk.threads.storageLocation({ threadId: target.threadId, signal });
  const separator = rootPath.includes("\\") && !rootPath.startsWith("/") ? "\\" : "/";
  const absolute = rootPath.replace(/[\\/]$/, "") + separator + path.replaceAll("/", separator);
  return sdk.files.read({ hostId, rootPath, path: absolute, signal });
}
