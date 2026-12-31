import type { HostSource } from "../shared/source.ts";
import { cachesSource } from "../sources/caches/index.ts";
import { agentsSource } from "../sources/agents/index.ts";
import { artifactsSource } from "../sources/artifacts/index.ts";
import { imagesSource } from "../sources/images/index.ts";
import { versionsSource } from "../sources/versions/index.ts";

/** Artifacts leaves out what the sources before it list. Agent folders come last, because they can contain any of those. Host sources owned by collaborators. Trash and snapshots are lead code in src/host. */
export const hostSources: readonly HostSource[] = [cachesSource, versionsSource, imagesSource, artifactsSource, agentsSource];
