/**
 * Unused images of the local Docker engine, each removed only by the user's own choice. Every read
 * asks the engine again: which engine answers, the image's full ID and names, and the image of every
 * container, stopped ones included. The item key binds engine, ID and names, so an image reviewed
 * under other names or on another engine is never planned.
 *
 * The command names the full immutable ID, never a tag that can move. Without --force Docker itself
 * refuses an image a container uses or that has several names. --no-prune keeps untagged parents.
 */
import { createHash } from "node:crypto";
import { itemId, operationId, removeImageActionId, type Item, type Refusal, type ToolStatus } from "../../shared/model.ts";
import type { HostContext, HostSource } from "../../shared/source.ts";
import { localDocker, ToolError } from "../caches/tools.ts";

const warning = "Anything that needs this image must pull or build it again. An image built on this machine may have no other copy.";
const imageId = /^sha256:[0-9a-f]{64}$/;
const keyPattern = /^(sha256:[0-9a-f]{64})@[0-9a-f]{16}$/;

type Image = { id: string; tags: string[]; digests: string[] };
type Container = { name: string; state: string; imageId: string; imageName: string };
type Engine = { host: string; id: string };

/** A read-only query of one engine. Failures name only what was read: no ids or tool output. */
async function ask(ctx: HostContext, host: string, args: readonly string[], what: string): Promise<string[]> {
  const result = await ctx.tools.run("docker", ["--host", host, ...args], { cwd: ctx.neutralCwd, timeoutMs: 30_000, maxOutputBytes: 4 << 20 }).catch(() => null);
  if (!result || result.timedOut || result.exitCode !== 0) throw new ToolError(`Docker did not return ${what}`);
  return result.stdout.split("\n").map(line => line.replace(/\r$/, "")).filter(Boolean);
}

function rows(lines: readonly string[], what: string): unknown[][] {
  return lines.map(line => {
    try {
      const row: unknown = JSON.parse(line);
      if (Array.isArray(row)) return row;
    } catch { /* reported below */ }
    throw new ToolError(`Docker returned ${what} in a form Disk Sweep cannot read`);
  });
}

async function readEngine(ctx: HostContext): Promise<Engine | null> {
  const local = await localDocker(ctx);
  if ("absent" in local) return null;
  const [id, ...rest] = await ask(ctx, local.host, ["info", "--format", "{{.ID}}"], "its engine ID");
  if (!id || rest.length) throw new ToolError("Docker did not return its engine ID");
  return { host: local.host, id };
}

/** Untagged images need their own query: newer Docker versions leave them out of the plain list. */
async function listIds(ctx: HostContext, host: string): Promise<string[]> {
  const list = ["image", "ls", "--quiet", "--no-trunc"];
  const ids = [...new Set([...await ask(ctx, host, list, "its images"), ...await ask(ctx, host, [...list, "--filter", "dangling=true"], "its untagged images")])];
  if (!ids.every(id => imageId.test(id))) throw new ToolError("Docker returned image IDs in a form Disk Sweep cannot read");
  return ids;
}

/** Only these fields leave Docker: an image's configuration can hold secrets. */
async function readImages(ctx: HostContext, host: string, ids: readonly string[]): Promise<Image[]> {
  const what = ids.length === 1 ? "this image, which may be gone" : "image details";
  const found = rows(await ask(ctx, host, ["image", "inspect", "--format", "[{{json .Id}},{{json .RepoTags}},{{json .RepoDigests}}]", ...ids], what), what);
  const names = (value: unknown): string[] => {
    if (value === null || value === undefined) return [];
    if (!Array.isArray(value) || !value.every(name => typeof name === "string")) throw new ToolError(`Docker returned ${what} in a form Disk Sweep cannot read`);
    return value.filter(name => !name.includes("<none>")).sort();
  };
  if (found.length !== ids.length || !found.every((row, index) => row[0] === ids[index])) throw new ToolError(`Docker did not return ${what}`);
  return found.map((row, index) => ({ id: ids[index]!, tags: names(row[1]), digests: names(row[2]) }));
}

/** Every container with the ID of its image, stopped ones included. Any gap fails the whole read. */
async function readContainers(ctx: HostContext, host: string): Promise<Container[]> {
  const listed = (await ask(ctx, host, ["ps", "--all", "--no-trunc", "--format", "[{{json .ID}},{{json .Names}},{{json .State}},{{json .Image}}]"], "its containers"));
  const containers = rows(listed, "containers").map(row => row.map(String));
  if (containers.length === 0) return [];
  const ids = containers.map(row => row[0]!);
  const images = new Map(rows(await ask(ctx, host, ["container", "inspect", "--format", "[{{json .Id}},{{json .Image}}]", ...ids], "the image of every container"), "containers").map(row => [String(row[0]), String(row[1])]));
  return containers.map(([id = "", name = "", state = "", imageName = ""]) => {
    const used = images.get(id);
    if (!used || !imageId.test(used)) throw new ToolError("Docker did not return the image of every container");
    return { name, state, imageId: used, imageName };
  });
}

const repository = (name: string) => name.includes("@") ? name.slice(0, name.indexOf("@")) : name.replace(/:[^/:]+$/, "");
const plain = (name: string) => {
  const short = name.replace(/^docker\.io\/(library\/)?/, "");
  return short.includes("@") || /:[^/:]+$/.test(short) ? short : `${short}:latest`;
};

/** Used by its ID, or by a name the container was created with. Both, because engines differ in which ID they report. */
function usersOf(image: Image, containers: readonly Container[]) {
  const names = new Set([...image.tags, ...image.digests].map(plain));
  return containers.filter(container => container.imageId === image.id || container.imageName === image.id || names.has(plain(container.imageName)));
}

function blockOf(image: Image, containers: readonly Container[]): Pick<Refusal, "status" | "reason"> | null {
  const [first, ...others] = usersOf(image, containers);
  if (first) return { status: "busy", reason: `Used by container ${first.name} (${first.state || "unknown state"})${others.length ? ` and ${others.length} more` : ""}` };
  // The same rule Docker applies to an ID without --force: one tag, and digests of the same repository.
  const tagged = new Set(image.tags.map(repository));
  const names = [...image.tags, ...new Set(image.digests.map(repository).filter(name => !tagged.has(name)))];
  if (names.length > 1) return { status: "unsupported", reason: `Has more than one name: ${names.join(", ")}` };
  return null;
}

const nameOf = (image: Image) => image.tags[0] ?? image.digests[0] ?? `Untagged image ${image.id.slice(7, 19)}`;
const keyOf = (engine: Engine, image: Image) =>
  `${image.id}@${createHash("sha256").update(JSON.stringify([engine, image.tags, image.digests])).digest("hex").slice(0, 16)}`;

function toItem(key: string, image: Image, blocked: string | null): Item {
  return {
    id: itemId("docker-images", key), source: "docker-images", key, group: "docker-images", label: nameOf(image), detail: image.id,
    // Docker's sizes are rounded and shared between images, and live inside the engine's disk: no estimate.
    paths: [], allocatedBytes: null, gain: { kind: "unknown", bytes: null }, provenance: [],
    actions: [{ id: removeImageActionId, label: "Remove image", mode: "apply", extraConfirm: warning, disabledReason: null }],
    disabledReason: blocked, threads: [], notes: [],
  };
}

/** One image and its use, read now. The containers come last, closest to the decision. */
async function readOne(ctx: HostContext, key: string) {
  const id = keyPattern.exec(key)?.[1];
  if (!id) throw new ToolError("Not an image of this machine");
  const engine = await readEngine(ctx);
  if (!engine) throw new ToolError("No local Docker engine is running");
  const image = (await readImages(ctx, engine.host, [id]))[0]!;
  const block = keyOf(engine, image) !== key
    ? { status: "changed" as const, reason: "Its names or the Docker engine changed since the scan" }
    : blockOf(image, await readContainers(ctx, engine.host));
  return { engine, image, block };
}

export const imagesSource: HostSource = {
  id: "docker-images",

  async inventory(ctx, scope) {
    const started = ctx.now();
    const result = (items: Item[], state: "ok" | "partial" | "disabled" = "ok", message: string | null = null, tools: ToolStatus[] = []) =>
      ({ items, tools, status: { source: "docker-images" as const, state, message, durationMs: Math.max(0, ctx.now() - started) } });
    if (ctx.isDisabled("docker")) return result([], "disabled");
    if ((await ctx.tools.resolve("docker")).state !== "found") return result([]);
    if (scope) {
      // A failed read throws, so a review or cleanup refuses instead of guessing.
      const items: Item[] = [];
      for (const key of scope.keys) { const { image, block } = await readOne(ctx, key); items.push(toItem(key, image, block?.reason ?? null)); }
      return result(items);
    }
    ctx.progress("Docker images");
    try {
      const engine = await readEngine(ctx);
      const ids = engine ? await listIds(ctx, engine.host) : [];
      if (!engine || ids.length === 0) return result([]);
      const images = await readImages(ctx, engine.host, ids);
      const containers = await readContainers(ctx, engine.host);
      return result(images.map(image => toItem(keyOf(engine, image), image, blockOf(image, containers)?.reason ?? null)));
    } catch (error) {
      return result([], "partial", `${error instanceof ToolError ? error.message : "Docker images could not be read"}. No image can be removed.`);
    }
  },

  async plan(ctx, { item, actionId }) {
    const refuse = (status: Refusal["status"], reason: string) => ({ ok: false as const, refusal: { itemId: item.id, actionId, status, reason } });
    if (item.id !== itemId("docker-images", item.key) || actionId !== removeImageActionId) return refuse("unsupported", "Unknown selection");
    if (ctx.isDisabled("docker")) return refuse("unavailable", "Docker is turned off in this machine's settings");
    let read: Awaited<ReturnType<typeof readOne>>;
    try { read = await readOne(ctx, item.key); } catch (error) {
      return refuse("unavailable", error instanceof ToolError ? error.message : "Docker could not be read");
    }
    const { engine, image, block } = read;
    if (block) return refuse(block.status, block.reason);
    const command = await ctx.tools.command("docker", ["--host", engine.host, "image", "rm", "--no-prune", image.id], { cwd: ctx.neutralCwd, timeoutMs: 5 * 60_000 });
    if (!command) return refuse("unavailable", "docker is not available");
    return { ok: true, operation: {
      id: operationId(item.id, actionId), itemId: item.id, source: "docker-images", actionId,
      title: `Remove Docker image ${nameOf(image)}`,
      effects: `Removes only image ${image.id} from the engine at ${engine.host}. No container uses it, stopped ones included. `
        + "Docker checks again and refuses if one does. Space is freed inside the engine; this machine sees it once the engine's disk shrinks.",
      steps: [{ type: "command", command }],
      gain: { kind: "unknown", bytes: null }, measurePaths: [], extraConfirm: warning,
      fingerprint: JSON.stringify({ engine, image }),
    } };
  },
};
