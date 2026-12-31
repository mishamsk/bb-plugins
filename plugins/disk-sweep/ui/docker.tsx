// Owner: C. What a local Docker or OrbStack engine stores and what uses it. Unused images can be
// selected here one by one; everything else is report only.
import { useId, type ReactNode } from "react";
import { Checkbox } from "../components/ui/checkbox.tsx";
import type { DockerUsage, Item } from "../src/shared/model.ts";
import { formatBytes, imageRow, imageSizeText, type SelectionMap } from "./logic.ts";
import { Banner, Mono, Panel, Stat, Tag, useHelp } from "./primitives.tsx";

const names: Record<DockerUsage["summary"][number]["type"], string> = { images: "Images", containers: "Containers", volumes: "Volumes", "build-cache": "Build cache" };
const cacheTypes: Record<string, string> = {
  regular: "Build steps", "source.local": "Files sent to builds", "source.git.checkout": "Git checkouts", "exec.cachemount": "Cache mounts (package caches of builds)", frontend: "Dockerfile frontends", internal: "Internal",
};
const anonymous = (name: string) => /^[0-9a-f]{64}$/.test(name);

export function DockerPanel({ docker, items, selection, disabled, onToggle }: {
  docker: DockerUsage; items: readonly Item[]; selection: SelectionMap; disabled: boolean; onToggle: (item: Item, on: boolean) => void;
}) {
  const chosen = items.filter(item => item.source === "docker-images" && selection.has(item.id)).length;
  const help = useHelp("Docker usage", <>
    <p>Tick an image no container uses to remove it. Select all never picks one. Prune the build cache from its row under Tool caches. Containers and volumes are report only.</p>
    <p>Reclaimable is Docker's own figure for data nothing uses now. Shared parts of an image stay until no image needs them. An unused volume can still hold the only copy of a database. A container's size covers its own changes.</p>
    {docker.physical.length > 0 ? <p>The engine's disk on this machine is a separate measure, so do not add it to the other sizes. It also holds the engine's own system and any Linux machines, and can shrink later than the data inside it.</p> : null}
  </>);
  return <Panel className="space-y-4 p-4 @min-[40rem]:p-5" labelledBy="disk-sweep-docker">
    <div className="space-y-1">
      <div className="flex items-center gap-2"><h2 id="disk-sweep-docker" className="text-base font-semibold text-foreground">Docker · {docker.engine}</h2>{help.button}</div>
      {help.text}
    </div>
    {docker.message ? <Banner tone={docker.state === "partial" ? "warning" : "info"} title={docker.message} /> : null}
    {docker.summary.length > 0 ? <div className="grid gap-4 @min-[32rem]:grid-cols-2 @min-[56rem]:grid-cols-4">
      {docker.summary.map(row => <Stat key={row.type} label={names[row.type]} value={formatBytes(row.bytes)}
        hint={`${formatBytes(row.reclaimableBytes)} reclaimable${row.count === null ? "" : ` · ${row.count} total${row.active === null ? "" : `, ${row.active} in use`}`}`} />)}
    </div> : null}
    {docker.physical.map(disk => <div key={disk.path} className="rounded-lg border border-border bg-surface-recessed/40 px-3 py-2 text-xs text-muted-foreground">
      <p><span className="font-mono text-sm font-semibold tabular-nums text-foreground">{disk.bytes === null ? "Unmeasured" : formatBytes(disk.bytes)}</span> {disk.label} disk on this machine{disk.error ? ` (${disk.error})` : ""} · <Mono>{disk.path}</Mono></p>
    </div>)}
    <Rows title="Images" count={docker.images.length} chosen={chosen}>{docker.images.map(image => {
      const { item, use } = imageRow(image, items);
      return <Row key={`${image.id}:${image.name}`} name={image.name} bytes={image.bytes} detail={[use, imageSizeText(image)].filter(Boolean).join(" · ")}
        choice={item ? { selected: selection.has(item.id), disabled, onChange: on => onToggle(item, on) } : undefined} />;
    })}</Rows>
    <Rows title="Containers" count={docker.containers.length}>{docker.containers.map(container => <Row key={container.name} name={container.name} bytes={container.bytes}
      tag={container.state} detail={`Image ${container.image}${container.project ? ` · Compose project ${container.project}` : ""}`} />)}</Rows>
    <Rows title="Volumes" count={docker.volumes.length}>{docker.volumes.map(volume => <Row key={volume.name} name={volume.name} bytes={volume.bytes}
      tag={anonymous(volume.name) ? "Unnamed" : undefined}
      detail={`${volume.containers.length ? `Mounted by ${volume.containers.join(", ")}` : volume.links ? `${volume.links} container${volume.links === 1 ? "" : "s"}` : "No container mounts it"}${volume.project ? ` · Compose project ${volume.project}` : ""}`} />)}</Rows>
    <Rows title="Build cache" count={docker.buildCache.length}>{docker.buildCache.map(cache => <Row key={cache.type} name={cacheTypes[cache.type] ?? cache.type} bytes={cache.bytes}
      detail={`${cache.count} record${cache.count === 1 ? "" : "s"}${cache.inUse ? `, ${cache.inUse} in use` : ""}`} />)}</Rows>
  </Panel>;
}

function Rows({ title, count, chosen = 0, children }: { title: string; count: number; chosen?: number; children: ReactNode }) {
  if (count === 0) return null;
  return <details className="text-xs text-muted-foreground">
    <summary className="cursor-pointer select-none text-sm font-medium text-foreground">{title} <span className="font-mono text-xs text-muted-foreground">{count}{chosen > 0 ? ` · ${chosen} selected` : ""}</span></summary>
    <ul className="mt-2 divide-y divide-border">{children}</ul>
  </details>;
}

function Row({ name, bytes, detail, tag, choice }: {
  name: string; bytes: number | null; detail: string; tag?: string; choice?: { selected: boolean; disabled: boolean; onChange: (on: boolean) => void };
}) {
  const id = useId();
  return <li className="flex items-baseline justify-between gap-3 py-1.5">
    <div className="flex min-w-0 items-start gap-2">
      {choice ? <Checkbox id={id} checked={choice.selected} disabled={choice.disabled} onCheckedChange={value => choice.onChange(value === true)} className="mt-0.5 shrink-0" /> : null}
      <div className="min-w-0">
        {choice ? <label htmlFor={id} className="cursor-pointer"><Mono>{name}</Mono></label> : <Mono>{name}</Mono>}
        {tag ? <Tag className="ml-2">{tag}</Tag> : null}{choice ? <Tag tone="critical" className="ml-2">Risky</Tag> : null}
        <p>{detail}</p>
      </div>
    </div>
    <span className="shrink-0 font-mono tabular-nums text-foreground">{bytes === null ? "Unknown" : formatBytes(bytes)}</span>
  </li>;
}
