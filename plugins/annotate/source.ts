import type { ExperimentalLiveFileTarget, PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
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
  const root = target.kind === "checkout" ? target.checkout.id : target.kind === "host" ? target.hostId
    : target.kind === "workspace" ? target.environmentId : target.threadId;
  return digest(JSON.stringify([target.kind, root, target.path]));
}

export async function readSource(sdk: PluginBrowserBbSdk, target: FileTarget, signal?: AbortSignal) {
  const { path } = target;
  if (target.kind === "host") return sdk.files.read({ hostId: target.hostId, path, signal });
  if (!isFilePath(path)) throw new Error("Invalid file path");
  if (target.kind === "checkout") return sdk.projects.fileContent({ ...target.checkout.route, path, signal });
  if (target.kind === "workspace") {
    const { environmentId } = target;
    const { projectId } = await sdk.environments.get({ environmentId, signal });
    return sdk.projects.fileContent({ projectId, environmentId, path, signal });
  }
  const { hostId, storageRootPath: rootPath } = await sdk.threads.storageLocation({ threadId: target.threadId, signal });
  return sdk.files.read({ hostId, rootPath, path: storagePath(rootPath, path), signal });
}

function storagePath(rootPath: string, path: string) {
  const separator = rootPath.includes("\\") && !rootPath.startsWith("/") ? "\\" : "/";
  return rootPath.replace(/[\\/]$/, "") + separator + path.replaceAll("/", separator);
}

export async function saveReview(sdk: PluginBrowserBbSdk, threadId: string, generated: string, content: string) {
  const { hostId, storageRootPath: rootPath } = await sdk.threads.storageLocation({ threadId });
  const random = bytesToHex(crypto.getRandomValues(new Uint8Array(12)));
  const path = storagePath(rootPath, `annotations/review-${generated.replaceAll(":", "-")}-${random}.md`);
  // bb checks rootPath before creating missing parents on the first export.
  await sdk.files.mkdir({ hostId, path: rootPath, recursive: true });
  const result = await sdk.files.write({
    hostId, rootPath, path, content, contentEncoding: "utf8", createParents: true, expectedSha256: null,
  });
  if (result.outcome !== "written") throw new Error("Review filename already exists. Try again.");
  return path;
}
