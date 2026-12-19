import type { HostSource } from "../shared/source.ts";
import { cachesSource } from "../sources/caches/index.ts";
import { versionsSource } from "../sources/versions/index.ts";

/** Host sources owned by collaborators. Trash and snapshots are lead code in src/host. */
export const hostSources: readonly HostSource[] = [cachesSource, versionsSource];
