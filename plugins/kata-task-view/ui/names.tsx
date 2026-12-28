import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ThreadNames } from "../contract.ts";
import { cx } from "./format.ts";
import { threadLink, threadName } from "./groups.ts";

const Names = createContext<ThreadNames>({});

/** Thread names for what is inside, added to those already given above (a detail's to its list's). */
export function NamesProvider({ names, children }: { names: ThreadNames | undefined; children: ReactNode }) {
  const outer = useContext(Names);
  const value = useMemo(() => names ? { ...outer, ...names } : outer, [outer, names]);
  return <Names.Provider value={value}>{children}</Names.Provider>;
}

export const useThreadNames = () => useContext(Names);

/**
 * A person as Kata records them: a bb thread by its name, opening the thread; anything else, or a
 * thread bb did not name, as written. A click never reaches the row around it.
 */
export function ThreadName({ id, className }: { id: string; className?: string }) {
  const names = useThreadNames();
  const navigate = useBbNavigate();
  const name = threadName(names, id);
  const link = threadLink(names, id);
  if (!link) return <span className={className} title={id}>{name}</span>;
  return <button type="button" title={`Open thread ${name} (${id})`} onClick={event => { event.stopPropagation(); navigate.toThread(link); }}
    className={cx("max-w-full truncate rounded text-left hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", className)}>{name}</button>;
}
