// Owner: C. Read-only view of what a local Docker or OrbStack engine stores and what uses it.
import type { ReactNode } from "react";
import type { DockerUsage } from "../src/shared/model.ts";
import { formatBytes } from "./logic.ts";
import { Banner, Mono, Panel, Stat, Tag } from "./primitives.tsx";

const names: Record<DockerUsage["summary"][number]["type"], string> = { images: "Images", containers: "Containers", volumes: "Volumes", "build-cache": "Build cache" };
const cacheTypes: Record<string, string> = {
  regular: "Build steps", "source.local": "Files sent to builds", "source.git.checkout": "Git checkouts", "exec.cachemount": "Cache mounts (package caches of builds)", frontend: "Dockerfile frontends", internal: "Internal",
};
const anonymous = (name: string) => /^[0-9a-f]{64}$/.test(name);

export function DockerPanel({ docker }: { docker: DockerUsage }) {
  return <Panel className="space-y-4 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-docker">
    <div className="space-y-1">
      <h2 id="disk-sweep-docker" className="text-base font-semibold text-foreground">Docker · {docker.engine}</h2>
      <p className="text-xs text-muted-foreground">Report only, except the build cache: prune it from its row under Tool caches when it is offered. Reclaimable is Docker's own figure for data nothing uses now. An unused volume can still hold the only copy of a database.</p>
    </div>
    {docker.message ? <Banner tone={docker.state === "partial" ? "warning" : "info"} title={docker.message} /> : null}
    {docker.summary.length > 0 ? <div className="grid gap-4 @min-[32rem]:grid-cols-2 @min-[56rem]:grid-cols-4">
      {docker.summary.map(row => <Stat key={row.type} label={names[row.type]} value={formatBytes(row.bytes)}
        hint={`${formatBytes(row.reclaimableBytes)} reclaimable${row.count === null ? "" : ` · ${row.count} total${row.active === null ? "" : `, ${row.active} in use`}`}`} />)}
    </div> : null}
    {docker.physical.map(disk => <div key={disk.path} className="rounded-lg border border-border bg-surface-recessed/40 px-3 py-2 text-xs text-muted-foreground">
      <p><span className="font-mono text-sm font-semibold tabular-nums text-foreground">{disk.bytes === null ? "Unmeasured" : formatBytes(disk.bytes)}</span> on this machine for the whole {disk.label} disk{disk.error ? ` (${disk.error})` : ""}. <Mono>{disk.path}</Mono></p>
      <p className="mt-1">This is a different measure from the sizes above, so do not add them. It also holds the engine's own system and any Linux machines, and can shrink later than the data inside it.</p>
    </div>)}
    <Rows title="Images" count={docker.images.length}>{docker.images.map(image => <Row key={`${image.id}:${image.name}`} name={image.name} bytes={image.bytes}
      detail={`${image.containers.length ? `Used by ${image.containers.join(", ")}` : "No container uses it"}${image.uniqueBytes === null ? "" : ` · ${formatBytes(image.uniqueBytes)} not shared with other images`}`} />)}</Rows>
    <Rows title="Containers" count={docker.containers.length}>{docker.containers.map(container => <Row key={container.name} name={container.name} bytes={container.bytes}
      tag={container.state} detail={`Image ${container.image}${container.project ? ` · Compose project ${container.project}` : ""} · size of its own changes`} />)}</Rows>
    <Rows title="Volumes" count={docker.volumes.length}>{docker.volumes.map(volume => <Row key={volume.name} name={volume.name} bytes={volume.bytes}
      tag={anonymous(volume.name) ? "Unnamed" : undefined}
      detail={`${volume.containers.length ? `Mounted by ${volume.containers.join(", ")}` : volume.links ? `${volume.links} container${volume.links === 1 ? "" : "s"}` : "No container mounts it"}${volume.project ? ` · Compose project ${volume.project}` : ""}`} />)}</Rows>
    <Rows title="Build cache" count={docker.buildCache.length}>{docker.buildCache.map(cache => <Row key={cache.type} name={cacheTypes[cache.type] ?? cache.type} bytes={cache.bytes}
      detail={`${cache.count} record${cache.count === 1 ? "" : "s"}${cache.inUse ? `, ${cache.inUse} in use` : ""}`} />)}</Rows>
  </Panel>;
}

function Rows({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (count === 0) return null;
  return <details className="text-xs text-muted-foreground">
    <summary className="cursor-pointer select-none text-sm font-medium text-foreground">{title} <span className="font-mono text-xs text-muted-foreground">{count}</span></summary>
    <ul className="mt-2 divide-y divide-border">{children}</ul>
  </details>;
}

function Row({ name, bytes, detail, tag }: { name: string; bytes: number | null; detail: string; tag?: string }) {
  return <li className="flex items-baseline justify-between gap-3 py-1.5">
    <div className="min-w-0"><Mono>{name}</Mono>{tag ? <Tag className="ml-2">{tag}</Tag> : null}<p>{detail}</p></div>
    <span className="shrink-0 font-mono tabular-nums text-foreground">{bytes === null ? "Unknown" : formatBytes(bytes)}</span>
  </li>;
}
