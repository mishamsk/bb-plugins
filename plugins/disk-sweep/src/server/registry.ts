import type { ServerSource } from "../shared/source.ts";
import { threadStorageSource, worktreesSource } from "../sources/bb/index.ts";

export const serverSources: readonly ServerSource[] = [worktreesSource, threadStorageSource];
