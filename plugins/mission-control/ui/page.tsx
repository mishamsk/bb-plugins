import { experimental_useRpcQuery as useRpcQuery, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useState } from "react";
import { missionSnapshotSchema, rpcContract, type MissionSnapshot } from "../contract.ts";
import { BlockedList } from "./blocked.tsx";
import { NeedsYouList } from "./decisions.tsx";
import { InactiveThreads, InitiativeRow, WorkList } from "./board.tsx";
import { DiskPanel } from "./disk.tsx";
import { ago, cx, tasksLinks, useNow } from "./format.ts";
import { EmptyState, ErrorBanner, IconButton, Panel, SectionLabel, SetupCard, SkeletonRows, StatTile, StatusMark } from "./primitives.tsx";
import { PrPanel } from "./prs.tsx";
import { LimitStrip, UsagePanel } from "./usage.tsx";

const useSnapshot = () => useRpcQuery({ contract: rpcContract, method: "missionSnapshot", input: { refresh: false } });

/**
 * bb caches a read by plugin, method and input, not by plugin build, so a page that stayed open
 * across an update (an installed iPhone web app has no reload) can hand this build an older
 * board without the fields it uses. Such a read counts as not loaded and is read again.
 */
const currentSnapshot = (data: MissionSnapshot | undefined) => data !== undefined && missionSnapshotSchema.safeParse(data).success ? data : undefined;
const useUsage = () => useRpcQuery({ contract: rpcContract, method: "providerUsage", input: { refresh: false } });
const useDisk = () => useRpcQuery({ contract: rpcContract, method: "diskUsage", input: { refresh: false } });

/** Header actions: freshness of the board and a refresh for every widget. */
export function HeaderActions() {
  const rpc = useRpc<typeof rpcContract>();
  const snapshot = useSnapshot();
  const now = useNow(15_000);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    setFailed([]);
    try {
      const results = await Promise.allSettled([
        rpc.call("missionSnapshot", { refresh: true }),
        rpc.call("prStatus", { refresh: true }),
        rpc.call("providerUsage", { refresh: true }),
        rpc.call("diskUsage", { refresh: true }),
      ]);
      // Each widget shows its own failure; the header says briefly which ones did not refresh.
      const names = ["Board", "Pull requests", "Usage", "Disk"].filter((_, index) => results[index]!.status === "rejected");
      setFailed(names);
      if (names.length > 0) setTimeout(() => setFailed([]), 8000);
    } finally { setRefreshing(false); }
  }, [rpc]);
  const fetchedAt = snapshot.data?.fetchedAt ?? null;
  const stale = snapshot.data?.state === "stale" || snapshot.data?.state === "error";
  return <div className="flex items-center gap-2">
    {fetchedAt ? <span className={cx("hidden text-xs sm:inline", stale ? "text-destructive-text" : "text-muted-foreground")}>
      <span className={cx("mr-1.5 inline-block size-1.5 rounded-full align-middle", stale ? "bg-destructive" : "bg-success")} aria-hidden />
      {stale ? "Kata data from " : "Updated "}{ago(fetchedAt, now)}
    </span> : null}
    {failed.length > 0 ? <span role="status" className="text-xs text-destructive-text">{failed.join(", ")} did not refresh</span> : null}
    <IconButton icon="refresh" label="Refresh everything" onClick={refresh} spinning={refreshing} disabled={refreshing} />
  </div>;
}

function Chip({ status, count, label }: { status: Parameters<typeof StatusMark>[0]["status"]; count: number; label: string }) {
  return <span className={cx("inline-flex items-center gap-1", count === 0 && "opacity-50")}>
    <StatusMark status={status} still={count === 0} /><span className="font-mono tabular-nums text-foreground">{count}</span> {label}
  </span>;
}

/** The Blocked tile. "All clear" only when every source was read in full. */
function BlockedTile({ snapshot }: { snapshot: MissionSnapshot }) {
  const { summary, unavailable } = snapshot;
  if (snapshot.state === "error") {
    return <StatTile label="Blocked" value="Unavailable"><span>Kata could not be read</span></StatTile>;
  }
  const partial = snapshot.state === "stale" ? <span>Last known count</span> : unavailable.some(part => part !== "ready") ? <span className="text-warning-text">Some sources could not be read</span>
    : snapshot.truncated ? <span className="text-warning-text">Kata cut the list off</span> : null;
  if (summary.blocked > 0) {
    return <StatTile label="Blocked" value={summary.blocked} tone="critical">
      <span className="text-destructive-text">Reported stalls and failures</span>{partial}
    </StatTile>;
  }
  if (partial) return <StatTile label="Blocked" value={0}>{partial}</StatTile>;
  return <StatTile label="Blocked" value="All clear" tone="calm"><span>No reported stalls or failures</span></StatTile>;
}

const requestsPartial = (snapshot: MissionSnapshot) => snapshot.state === "stale" || snapshot.truncated
  || snapshot.unavailable.some(part => part !== "ready");

function NeedsYouTile({ snapshot }: { snapshot: MissionSnapshot }) {
  const count = snapshot.summary.needsYou;
  if (snapshot.state === "error") return <StatTile label="Needs you" value="Unavailable"><span>Kata could not be read</span></StatTile>;
  const partial = requestsPartial(snapshot) ? <span className="text-warning-text">Requests may be missing or out of date</span> : null;
  if (count > 0) {
    return <StatTile label="Needs you" value={count}>
      <span>Decisions and requests for input</span>{partial}
    </StatTile>;
  }
  return <StatTile label="Needs you" value={partial ? 0 : "None"} tone={partial ? "neutral" : "calm"}>{partial ?? <span>No requests for input</span>}</StatTile>;
}

function Tiles({ snapshot }: { snapshot: MissionSnapshot }) {
  const { counters } = snapshot;
  const threads = snapshot.state === "error" ? undefined : snapshot.summary.nowThreads;
  const showCounters = counters.triage !== null || counters.decay !== null;
  return <div className={cx("grid gap-3 @min-[36rem]:grid-cols-2", showCounters ? "@min-[64rem]:grid-cols-4" : "@min-[52rem]:grid-cols-3")}>
    <NeedsYouTile snapshot={snapshot} />
    <StatTile label="Now threads" value={threads?.total ?? "Unavailable"}>
      <span className="basis-full">Leads, delivery owners and workers</span>
      {threads && <>
        {snapshot.state === "stale" && <span className="text-warning-text">Last known</span>}
        {threads.partial && <span className="text-warning-text">Partial</span>}
        <Chip status="running" count={threads.running} label="running" />
        <Chip status="waiting" count={threads.waiting} label="waiting" />
        {threads.failed > 0 && <Chip status="failed" count={threads.failed} label="failed" />}
        {threads.background > 0 && <span>{threads.background} background only</span>}
        {threads.queued > 0 && <Chip status="queued" count={threads.queued} label="queued" />}
        {threads.offline > 0 && <Chip status="offline" count={threads.offline} label="offline" />}
        {threads.unknown > 0 && <Chip status="unknown" count={threads.unknown} label="unknown" />}
        <Chip status="idle" count={threads.idle} label="idle" />
      </>}
    </StatTile>
    <BlockedTile snapshot={snapshot} />
    {showCounters ? <StatTile label="Counters" value={<span className="flex items-baseline gap-5 font-mono text-4xl tabular-nums">
      {counters.triage !== null ? <span className="flex items-baseline gap-1.5">{counters.triage}<span className="font-sans text-xs font-normal tracking-normal text-muted-foreground">to triage</span></span> : null}
      {counters.decay !== null ? <span className="flex items-baseline gap-1.5">{counters.decay}<span className="font-sans text-xs font-normal tracking-normal text-muted-foreground">decaying</span></span> : null}
    </span>}>
      <span>Ideas waiting for triage and decay candidates{snapshot.truncated && " · partial"}</span>
    </StatTile> : null}
  </div>;
}

function KataBanners({ snapshot, now }: { snapshot: MissionSnapshot; now: number }) {
  const { error } = snapshot;
  return <>
    {error && snapshot.state === "stale" ? <ErrorBanner title={`Kata unreachable · showing data from ${ago(snapshot.fetchedAt, now)}`}>{error.message}</ErrorBanner> : null}
    {error && snapshot.state === "error" ? <ErrorBanner title={error.kind === "daemon_unavailable" ? "Kata unreachable" : error.kind === "executable_missing" ? "kata not found" : "Kata could not be read"}>
      {error.message}{error.kind === "daemon_unavailable" ? `${/[.!?]$/.test(error.message) ? "" : "."} Check kataServer, kataAuthToken and kataEnv.` : null}
    </ErrorBanner> : null}
    {snapshot.warnings.map(warning => <ErrorBanner key={warning} tone="warning" title={warning} />)}
  </>;
}

/** Cross-plugin navigation uses Tasks' panel routes. Discovery only checks availability. */
function useTasksMethods() {
  const sdk = useSdk();
  const [methods, setMethods] = useState<string[] | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      const found = await sdk.plugins.experimental_discoverRpc({ pluginId: "kata-task-view" }).catch(() => []);
      const names = found.filter(method => method.pluginId === "kata-task-view").map(method => method.method);
      if (live) setMethods(names);
    })();
    return () => { live = false; };
  }, [sdk]);
  return methods;
}

export function MissionControlPage() {
  const rpc = useRpc<typeof rpcContract>();
  const snapshot = useSnapshot();
  const prs = useRpcQuery({ contract: rpcContract, method: "prStatus", input: { refresh: false } });
  const usage = useUsage();
  const disk = useDisk();
  const now = useNow();
  // Ask the server to refill expired slots from its cached candidates.
  const expired = prs.data && [...prs.data.active, ...prs.data.merged].some(row => row.at < now - prs.data!.days * 86_400_000);
  useEffect(() => { if (expired) void prs.refetch(); }, [expired]);
  const methods = useTasksMethods();
  const [refreshingMachines, setRefreshingMachines] = useState<ReadonlySet<string>>(new Set());
  const refreshMachine = useCallback(async (label: string) => {
    setRefreshingMachines(current => new Set(current).add(label));
    try { await rpc.call("diskUsage", { refresh: true, machine: label }); } catch { /* the card shows the result */ } finally {
      setRefreshingMachines(current => { const next = new Set(current); next.delete(label); return next; });
    }
  }, [rpc]);

  const data = useMemo(() => currentSnapshot(snapshot.data), [snapshot.data]);
  // An older build's board: read it again rather than render it.
  const outdated = snapshot.data !== undefined && data === undefined;
  useEffect(() => { if (outdated) void snapshot.refetch(); }, [outdated]);
  const entries = useMemo(() => {
    if (!data) return [];
    const order = new Map([...data.now, ...data.next].map((item, i) => [item.ref, i]));
    const rank = (ref: string | null) => order.get(ref ?? "") ?? order.size;
    return [...data.decisions, ...data.requests].sort((a, b) => rank(a.initiativeRef) - rank(b.initiativeRef));
  }, [data]);
  const links = useMemo(() => tasksLinks(methods, entries), [methods, entries]);
  const setup = data?.state === "setup";
  const incompatible = !data && outdated && !snapshot.isFetching;
  return <div className="@container h-full overflow-y-auto">
    <div className="mx-auto w-full max-w-[96rem] space-y-6 p-4 md:p-6">
      {/* Accounts at their 5-hour limit, first on the page: the usage cards themselves sit at the bottom. */}
      <LimitStrip data={usage.data} failed={Boolean(usage.error)} />
      {snapshot.error ? <ErrorBanner title={data ? "Refresh failed. Showing the previous board." : "The board could not be loaded"}>{snapshot.error.message}</ErrorBanner> : null}
      {/* The read again still has another build's shape: say so, with Retry, rather than load forever. */}
      {incompatible ? <ErrorBanner title="The board's data does not match this version of the page">
        Retry, or reload bb if it stays like this.
        <button type="button" onClick={() => { void snapshot.refetch(); }} className="mt-2 block rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-raised">Retry</button>
      </ErrorBanner> : null}
      {data && !setup ? <KataBanners snapshot={data} now={now} /> : null}

      {setup ? <SetupCard title="Connect Mission control to Kata" settings={data.missingSettings}>
        Now, Next and Blocked need these settings. Usage and Disk below work without them.
      </SetupCard> : null}

      {!setup && !incompatible ? <>
        {data ? <Tiles snapshot={data} /> : <div className="grid gap-3 @min-[36rem]:grid-cols-3">{[0, 1, 2].map(index => <Panel key={index}><SkeletonRows rows={2} /></Panel>)}</div>}

        <div className="grid gap-6 @min-[900px]:grid-cols-3">
          <section className="order-2 min-w-0 space-y-6 @min-[900px]:order-1 @min-[900px]:col-span-2" aria-label="Now">
            {(["now", "next"] as const).map(lane => {
              const name = lane === "now" ? "Now" : "Next";
              return <div key={lane}>
                <SectionLabel aside={data && data.state !== "error" ? <span className="font-mono tabular-nums">{data[lane].length}</span> : null}>{name}</SectionLabel>
                <Panel className="overflow-hidden">
                  {!data ? <SkeletonRows rows={lane === "now" ? 4 : 1} />
                    : !data[lane].length && (data.state === "error" || data.truncated) ? <EmptyState icon="warning" title={name + " is unavailable"} />
                    : !data[lane].length ? <EmptyState icon="inbox" title={"Nothing in " + name} />
                    : <ul className="divide-y divide-border">{data[lane].map(item => <InitiativeRow key={item.ref} item={item} now={now} tasksHref={links.tasks}
                      itemHref={links.item} readyHref={lane === "now" ? links.ready : undefined} />)}</ul>}
                </Panel>
              </div>;
            })}
            {data && data.standalone.length > 0 && <Panel>
              <details className="p-4">
                <summary className="cursor-pointer text-sm font-medium">Standalone and unplaced work · {data.standalone.length}</summary>
                <div className="mt-3"><WorkList items={data.standalone} href={links.item} /></div>
              </details>
            </Panel>}
          </section>
          <section className="order-1 min-w-0 space-y-6 @min-[900px]:order-2" aria-label="Needs you and Blocked">
            {data && entries.length > 0 ? <div aria-label="Needs you">
              <SectionLabel aside={<span className="font-mono tabular-nums">{entries.length}</span>}>Needs you</SectionLabel>
              <NeedsYouList entries={entries} review={links.review} partial={requestsPartial(data)} />
            </div> : null}
            {data && data.awaitingCreator.length > 0 && <div>
              <SectionLabel>Awaiting the creator</SectionLabel>
              <Panel className="p-4"><WorkList items={data.awaitingCreator} href={links.card} /></Panel>
            </div>}
            <div>
            <SectionLabel aside={data && data.summary.blocked > 0 ? <span className="font-mono tabular-nums text-destructive-text">{data.summary.blocked}</span> : null}>Blocked</SectionLabel>
            {data ? <BlockedList stale={data.state === "stale"} blocked={data.blocked} other={data.other} unavailable={data.state === "error" ? "all" : data.unavailable} truncated={data.truncated} itemHref={links.item} /> : <Panel><SkeletonRows rows={3} /></Panel>}
            </div>
            {data && !snapshot.error ? <InactiveThreads items={data.inactive} now={now} /> : null}
          </section>
        </div>
      </> : null}

      <PrPanel data={prs.data} error={Boolean(prs.error)} now={now} tasks={links.tasks} item={links.item}
        onRetry={() => void rpc.call("prStatus", { refresh: true }).catch(() => prs.refetch())} />

      <div className="grid gap-6 @min-[900px]:grid-cols-5">
        <section className="min-w-0 @min-[900px]:col-span-3" aria-label="Usage">
          <SectionLabel aside={usage.data ? `as of ${ago(usage.data.fetchedAt, now)}` : null}>Usage</SectionLabel>
          <UsagePanel data={usage.data} isLoading={usage.isLoading} isFetching={usage.isFetching} error={usage.error?.message ?? null} now={now} onRetry={() => void usage.refetch()} />
        </section>
        <section className="@container/disk min-w-0 @min-[900px]:col-span-2" aria-label="Disk">
          <SectionLabel>Disk</SectionLabel>
          <DiskPanel data={disk.data} error={disk.error?.message ?? null} now={now} onRefreshMachine={refreshMachine}
            onRetry={() => void disk.refetch()} refreshingMachines={refreshingMachines} />
        </section>
      </div>
    </div>
  </div>;
}

/** The nav badge: Blocked plus Needs you from the cached board, red when above zero. */
export function useBlockedBadge() {
  const { data } = useRpcQuery({ contract: rpcContract, method: "badge", input: {} });
  // No badge means nothing needs you, so a count that Kata's failure left unknown says so.
  if (data?.failed) return { text: "?", tone: "neutral" as const, label: "Kata could not be read, so what needs you is not known" };
  const count = data?.count ?? 0;
  return count > 0 ? { count, tone: "critical" as const, label: `${count} need${count === 1 ? "s" : ""} you` } : null;
}
