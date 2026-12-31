/**
 * Read-only usage of a local Docker engine: `docker system df` and `docker ps`, against a local
 * socket that is already running. Nothing is started or changed here; src/sources/images offers unused images. Commands, environment,
 * labels, bind mounts and build steps can hold secrets, so they are dropped here and never saved.
 */
import { join } from "node:path";
import type { DockerUsage } from "../shared/model.ts";
import type { HostContext } from "../shared/source.ts";
import { localDocker, parseJson, query, ToolError } from "../sources/caches/tools.ts";

type Row = Record<string, unknown>;
type SummaryType = DockerUsage["summary"][number]["type"];

/** Rows kept per list, largest first. */
const maxRows = 200;
/** The engine walks every volume to answer. */
const sizing = 2 * 60_000;
const summaryTypes: Record<string, SummaryType> = { Images: "images", Containers: "containers", "Local Volumes": "volumes", "Build Cache": "build-cache" };
const units = ["B", "KB", "MB", "GB", "TB", "PB"];

/** Docker's rounded decimal sizes: "12.73GB", "10.1GB (79%)", "1.09kB (virtual 13MB)". */
export function dockerBytes(value: unknown): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([KMGTP]?B)\b/i.exec(String(value ?? ""));
  return match ? Math.round(Number(match[1]) * 1000 ** units.indexOf(match[2]!.toUpperCase())) : null;
}

const text = (value: unknown) => typeof value === "string" ? value : "";
const count = (value: unknown) => /^\d+$/.test(String(value ?? "")) ? Number(value) : null;
const list = (value: unknown): Row[] => Array.isArray(value) ? value.filter((row): row is Row => !!row && typeof row === "object") : [];
const shortId = (id: string) => id.replace(/^sha256:/, "").slice(0, 12);
const largest = <T extends { bytes: number | null }>(rows: T[]) => rows.sort((left, right) => (right.bytes ?? -1) - (left.bytes ?? -1)).slice(0, maxRows);
const composeProject = (labels: string) => /(?:^|,)com\.docker\.compose\.project=([^,]+)/.exec(labels)?.[1] ?? null;

export function parseSummary(stdout: string): DockerUsage["summary"] {
  return stdout.split("\n").filter(line => line.trim().startsWith("{")).flatMap(line => {
    const row = parseJson<Row>(line, "docker system df");
    const type = summaryTypes[text(row.Type)];
    return type ? [{ type, count: count(row.TotalCount), active: count(row.Active), bytes: dockerBytes(row.Size), reclaimableBytes: dockerBytes(row.Reclaimable) }] : [];
  });
}

/** `ps`: one "name TAB compose project TAB mounts" line per container; only volume names are kept from mounts. */
export function parseDetails(verbose: string, ps: string): Pick<DockerUsage, "images" | "containers" | "volumes" | "buildCache"> {
  const data = parseJson<Row>(verbose, "docker system df -v");
  const mounts = ps.split("\n").filter(Boolean).map(line => {
    const [name = "", project = "", paths = ""] = line.split("\t");
    return { name, project: project || null, volumes: new Set(paths.split(",")) };
  });
  const containers = list(data.Containers).map(row => ({
    name: text(row.Names), image: text(row.Image), state: text(row.State) || "unknown", bytes: dockerBytes(row.Size),
    project: mounts.find(entry => entry.name === text(row.Names))?.project ?? null,
  }));
  const images = list(data.Images).map(row => {
    const id = text(row.ID);
    const tagged = text(row.Repository) !== "" && text(row.Repository) !== "<none>";
    const name = tagged ? `${text(row.Repository)}${text(row.Tag) && text(row.Tag) !== "<none>" ? `:${text(row.Tag)}` : ""}` : "Untagged image";
    const used = containers.filter(({ image }) => image !== "" && (tagged && (image === name || `${image}:latest` === name) || shortId(image) === shortId(id)));
    return { name, id, links: count(row.Containers), bytes: dockerBytes(row.Size), uniqueBytes: dockerBytes(row.UniqueSize), containers: used.map(entry => entry.name) };
  });
  const volumes = list(data.Volumes).map(row => ({
    name: text(row.Name), bytes: dockerBytes(row.Size), links: count(row.Links), project: composeProject(text(row.Labels)),
    containers: mounts.filter(entry => entry.volumes.has(text(row.Name))).map(entry => entry.name),
  }));
  const cache = new Map<string, DockerUsage["buildCache"][number]>();
  for (const row of list(data.BuildCache)) {
    const type = text(row.CacheType) || "unknown";
    const entry = cache.get(type) ?? { type, count: 0, inUse: 0, bytes: 0 };
    const size = dockerBytes(row.Size);
    cache.set(type, { type, count: entry.count + 1, inUse: entry.inUse + (String(row.InUse) === "true" ? 1 : 0), bytes: entry.bytes === null || size === null ? null : entry.bytes + size });
  }
  return { images: largest(images), containers: largest(containers), volumes: largest(volumes), buildCache: largest([...cache.values()]) };
}

/** Where macOS engines keep their virtual disk, containers and machines included. */
const disks = [
  { label: "OrbStack", path: "Library/Group Containers/HUAQ24HBR6.dev.orbstack/data" },
  { label: "Docker Desktop", path: "Library/Containers/com.docker.docker/Data/vms" },
];

/** Null when the machine has no Docker or it is turned off in settings. */
export async function readDocker(ctx: HostContext): Promise<DockerUsage | null> {
  if (ctx.isDisabled("docker")) return null;
  const physical: DockerUsage["physical"] = [];
  if (ctx.platform === "darwin") {
    const sizes = await ctx.size(disks.map(disk => join(ctx.home, disk.path)));
    for (const { label, path } of disks) {
      const full = join(ctx.home, path);
      const size = sizes.get(full);
      if (size && !size.missing) physical.push({ label, path: full, bytes: size.bytes, error: size.error });
    }
  }
  const empty = { summary: [], images: [], containers: [], volumes: [], buildCache: [], physical };
  const engineOf = (hint: string) => /orbstack/i.test(hint) ? "OrbStack" : /desktop|\.docker\/run/i.test(hint) ? "Docker Desktop" : "Docker";
  const unavailable = (message: string): DockerUsage | null => physical.length ? { engine: physical.map(disk => disk.label).join(" and "), state: "unavailable", message, ...empty } : null;
  if ((await ctx.tools.resolve("docker")).state !== "found") return unavailable("The docker command was not found, so only the engine's disk is measured.");
  const safe = (error: unknown) => error instanceof ToolError ? error.message : "Docker usage could not be read";
  let local;
  try { local = await localDocker(ctx); } catch (error) { return unavailable(safe(error)); }
  if ("absent" in local) return unavailable("No local Docker engine is running. Disk Sweep never starts one.");
  const base = ["--host", local.host];
  const usage: DockerUsage = { engine: engineOf(`${local.name} ${local.host}`), state: "read", message: null, ...empty };
  try {
    usage.summary = parseSummary(await query(ctx, "docker", [...base, "system", "df", "--format", "{{json .}}"], {}, sizing));
  } catch (error) { return { ...usage, state: "unavailable", message: safe(error) }; }
  try {
    const verbose = await query(ctx, "docker", [...base, "system", "df", "-v", "--format", "{{json .}}"], {}, sizing);
    const ps = await query(ctx, "docker", [...base, "ps", "-a", "--no-trunc", "--format", "{{.Names}}\t{{.Label \"com.docker.compose.project\"}}\t{{.Mounts}}"]);
    Object.assign(usage, parseDetails(verbose, ps));
  } catch (error) { return { ...usage, state: "partial", message: `${safe(error)}. Names and links are missing.` }; }
  return usage;
}
