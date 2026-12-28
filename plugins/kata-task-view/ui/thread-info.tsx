import { experimental_DetailRow as DetailRow, experimental_useRpcQuery as useRpcQuery, UrlLink, useBbNavigate, type ExperimentalThreadInfoProps } from "@get-bb/plugin-sdk/app";
import { rpcContract } from "../contract.ts";
import { Glyph } from "./icons.tsx";
import { PANEL_PATH } from "./page.tsx";
import { routePath } from "./state.ts";

/** The thread Info tab's rows: each initiative the thread works on that has a site. Nothing while loading, on an error or without one. */
export function ThreadInitiativeRows({ threadId }: ExperimentalThreadInfoProps) {
  const navigate = useBbNavigate();
  const { data } = useRpcQuery({ contract: rpcContract, method: "threadInitiatives", input: { threadId } });
  if (!data?.initiatives.length) return null;
  return <>{data.initiatives.map(({ ref, uid, title, site }) => <DetailRow key={ref} label="Initiative">
    <span className="inline-flex min-w-0 max-w-full items-center gap-1">
      <button type="button" title={`Open ${title} in Tasks`} onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: routePath({ tab: "initiatives", filter: ref, open: ref, uid }) })}
        className="min-w-0 truncate rounded hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{title}</button>
      <span aria-hidden>·</span>
      <UrlLink href={site} title="Opens this initiative's site in your browser" className="inline-flex shrink-0 items-center gap-1 hover:underline">
        Site<Glyph name="external" className="size-3" /></UrlLink>
    </span>
  </DetailRow>)}</>;
}
