import { experimental_useRpcQuery as useRpcQuery, useBbNavigate, useRpc, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { rpcContract, TABS, type Item, type Tab, type TaskView } from "../contract.ts";
import { PartBoundary } from "./boundary.tsx";
import { currentView } from "./current.ts";
import { DecisionList } from "./decisions.tsx";
import { DetailPane } from "./detail.tsx";
import { ago, cx, useNow } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { InitiativeTree } from "./initiatives.tsx";
import { EmptyState, ErrorBanner, IconButton, Panel, SetupCard, SkeletonRows } from "./primitives.tsx";
import { GroupHeader, groupItems, ItemRow, useRowKeys } from "./rows.tsx";
import { MISSION_CONTROL, pluginPanelHref } from "./links.ts";
import { SPLIT } from "./layout.ts";
import { detailInput, groupingFor, isQualifiedRef, parseRoute, routePath, TAB_LABEL, usePrefs, type Grouping, type Prefs, type Route } from "./state.ts";

export const PANEL_PATH = "tasks";

const viewInput = (tab: Tab, prefs: Prefs) => ({ tab, refresh: false, closed: tab === "initiatives" && prefs.closed });
const useView = (tab: Tab, prefs: Prefs) => useRpcQuery({ contract: rpcContract, method: "view", input: viewInput(tab, prefs) });

/** Header actions: how fresh the tab's data is, and a refresh. */
export function HeaderActions({ subPath }: PluginNavPanelProps) {
  const route = parseRoute(subPath);
  const [prefs] = usePrefs();
  const rpc = useRpc<typeof rpcContract>();
  const view = useView(route.tab, prefs);
  const now = useNow(15_000);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.allSettled([
        rpc.call("view", { ...viewInput(route.tab, prefs), refresh: true }),
        route.open && isQualifiedRef(route.open) ? rpc.call("detail", { ref: route.open, refresh: true }) : Promise.resolve(),
      ]);
    } finally { setRefreshing(false); }
  }, [rpc, route.tab, route.open, prefs]);
  const fetchedAt = view.data?.fetchedAt ?? null;
  const stale = view.data?.state === "stale" || view.data?.state === "error";
  return <div className="flex items-center gap-2">
    {fetchedAt ? <span className={cx("hidden text-xs sm:inline", stale ? "text-destructive-text" : "text-muted-foreground")}>
      <span className={cx("mr-1.5 inline-block size-1.5 rounded-full align-middle", stale ? "bg-destructive" : "bg-success")} aria-hidden />
      {stale ? "Kata data from " : "Updated "}{ago(fetchedAt, now)}
    </span> : null}
    <IconButton icon="refresh" label="Refresh" onClick={refresh} spinning={refreshing} disabled={refreshing} />
  </div>;
}

/** Ids that tie each tab to the panel it controls. */
const tabId = (base: string, tab: Tab) => `${base}-tab-${tab}`;
const panelId = (base: string) => `${base}-panel`;

function TabStrip({ idBase, active, counts, tabs, onSelect }: { idBase: string; active: Tab; counts: Partial<Record<Tab, number | null>>; tabs: readonly Tab[]; onSelect: (tab: Tab) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const target = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : step ? (index + step + tabs.length) % tabs.length : -1;
    if (target < 0) return;
    event.preventDefault();
    refs.current[target]?.focus();
    onSelect(tabs[target]!);
  };
  return <div role="tablist" aria-label="Task views" className="flex gap-1 overflow-x-auto border-b border-border px-3 [scrollbar-width:none]">
    {tabs.map((tab, index) => {
      const selected = tab === active;
      const count = counts[tab];
      return <button key={tab} ref={element => { refs.current[index] = element; }} type="button" role="tab" id={tabId(idBase, tab)} aria-controls={panelId(idBase)} aria-selected={selected} tabIndex={selected ? 0 : -1}
        onClick={() => onSelect(tab)} onKeyDown={event => onKeyDown(event, index)}
        className={cx("relative flex shrink-0 items-baseline gap-1.5 px-2.5 pb-2.5 pt-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected ? "font-medium text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground" : "text-muted-foreground hover:text-foreground")}>
        {TAB_LABEL[tab]}
        {count !== null && count !== undefined ? <span className={cx("font-mono text-[11px] tabular-nums", (tab === "blocked" || tab === "decisions") && count > 0 ? "text-destructive-text" : "text-muted-foreground")}>{count}</span> : null}
      </button>;
    })}
  </div>;
}

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (value: T) => void }) {
  return <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-border p-0.5">
    {options.map(option => <button key={option.value} type="button" role="radio" aria-checked={value === option.value} onClick={() => onChange(option.value)}
      className={cx("rounded px-2 py-0.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        value === option.value ? "bg-surface-raised font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>{option.label}</button>)}
  </div>;
}

function Toggle({ label, checked, onChange }: { label: ReactNode; checked: boolean; onChange: (checked: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)}
    className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <span aria-hidden className={cx("relative inline-block h-3.5 w-6 rounded-full transition-colors", checked ? "bg-primary" : "bg-surface-recessed ring-1 ring-inset ring-border")}>
      <span className={cx("absolute top-0.5 size-2.5 rounded-full bg-background shadow-sm transition-[left] motion-reduce:transition-none", checked ? "left-3" : "left-0.5")} />
    </span>
    {label}
  </button>;
}

function Toolbar({ tab, prefs, setPrefs, features }: { tab: Tab; prefs: Prefs; setPrefs: (change: Partial<Prefs>) => void; features: TaskView["features"] | null }) {
  const grouping = groupingFor(prefs, tab);
  const options: { value: Grouping; label: string }[] = [{ value: "project", label: "Project" }, { value: "initiative", label: "Initiative" }];
  if (tab === "in-progress") options.unshift({ value: "owner", label: "Owner" });
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2">
    {tab !== "initiatives" && tab !== "decisions" ? <span className="flex items-center gap-2 text-xs text-muted-foreground">Group
      <Segmented label="Group by" value={grouping} options={options} onChange={value => setPrefs({ grouping: { ...prefs.grouping, [tab]: value } })} />
    </span> : null}
    {features?.someday && tab !== "ready" && tab !== "decisions" ? <Toggle label="Someday" checked={prefs.someday} onChange={someday => setPrefs({ someday })} /> : null}
    {tab === "initiatives" ? <Toggle label={`Closed in last ${features?.recentDays ?? 7} days`} checked={prefs.closed} onChange={closed => setPrefs({ closed })} /> : null}
    <span className="ml-auto"><Segmented label="Density" value={prefs.density} options={[{ value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" }]} onChange={density => setPrefs({ density })} /></span>
  </div>;
}

const PART_LABEL: Record<string, string> = {
  decisions: "decision cards", "decisions-closed": "recently closed decision cards", open: "open items", ready: "the ready list", initiatives: "initiatives", recent: "recent closes", "close-details": "close details", coordinators: "coordinator threads",
};

function Banners({ view, now }: { view: TaskView; now: number }) {
  const { error } = view;
  return <div className="space-y-2 px-4 pt-3 empty:hidden">
    {error && view.state === "stale" ? <ErrorBanner title={`Kata unreachable · showing data from ${ago(view.fetchedAt, now)}`}>{error.message}</ErrorBanner> : null}
    {error && view.state === "error" ? <ErrorBanner title={error.kind === "daemon_unavailable" ? "Kata unreachable" : error.kind === "executable_missing" ? "kata not found" : "Kata could not be read"}>
      {error.message}{error.kind === "daemon_unavailable" ? `${/[.!?]$/.test(error.message) ? "" : "."} Check kataServer, kataAuthToken and kataEnv.` : null}
    </ErrorBanner> : null}
    {view.state !== "error" && view.unavailable.filter(part => part !== "close-details").length > 0
      ? <ErrorBanner tone="warning" title={`Could not read ${view.unavailable.filter(part => part !== "close-details").map(part => PART_LABEL[part]).join(", ")}; some details are missing.`} /> : null}
    {view.warnings.map(warning => <ErrorBanner key={warning} tone="warning" title={warning} />)}
  </div>;
}

const EMPTY: Record<Tab, { title: string; hint: string }> = {
  decisions: { title: "No decision cards", hint: "Nothing needs you and nothing closed recently." },
  ready: { title: "Nothing is ready", hint: "No open, unblocked, unowned work in the shown projects." },
  "in-progress": { title: "Nobody has claimed anything", hint: "No open items with an owner." },
  blocked: { title: "Nothing is blocked", hint: "No attention flags and no open blockers." },
  initiatives: { title: "No initiatives in these lanes", hint: "Check initiativeLabel, laneKey and initiativeLaneValues." },
  recent: { title: "Nothing closed recently", hint: "No items closed in the recent window." },
};

/** Empty, but the reads could not establish the whole list: say only what they found. */
const EMPTY_INCOMPLETE: Record<Tab, { title: string; hint: string }> = {
  decisions: { title: "No decision cards found", hint: "This list was cut off or is an older copy, so some may be missing; see above." },
  ready: { title: "No ready work found", hint: "This list was cut off or is an older copy, so some may be missing; see above." },
  "in-progress": { title: "No claimed work found", hint: "This list was cut off or is an older copy, so some may be missing; see above." },
  blocked: { title: "No blocked work found", hint: "This list was cut off or is an older copy, so some may be missing; see above." },
  initiatives: { title: "No initiatives found", hint: "Some projects could not be read, were cut off or are an older copy, so some may be missing." },
  recent: { title: "No dated closes found", hint: "Some closed items could not be dated, or the list was cut off or is an older copy, so this may not be complete; see above." },
};

function ItemList({ items, tab, grouping, selected, compact, now, onOpen }: {
  items: Item[]; tab: Tab; grouping: Grouping; selected: string | null; compact: boolean; now: number; onOpen: (ref: string, uid?: string | null) => void;
}) {
  const groups = useMemo(() => groupItems(items, grouping), [items, grouping]);
  return <>{groups.map(group => <section key={group.key} aria-label={group.label}>
    <GroupHeader label={group.label} refText={group.refText} hint={group.hint} count={group.items.length} />
    <ul className="divide-y divide-border/60">{group.items.map(item =>
      <ItemRow key={item.ref} item={item} tab={tab} selected={selected === item.ref} compact={compact} now={now} onOpen={onOpen} />)}</ul>
  </section>)}</>;
}

/** The detail inside its boundary, whose Retry reads the item again (the read the pane shares). */
function DetailPart({ itemRef, uid, onClose, onOpen, now }: { itemRef: string; uid: string | null; onClose: () => void; onOpen: (ref: string, uid?: string | null) => void; now: number }) {
  const rpc = useRpc<typeof rpcContract>();
  const query = useRpcQuery({ contract: rpcContract, method: "detail", input: detailInput(itemRef, uid) });
  // Kata is read again, not the server's cached copy, then the pane's read takes that copy.
  const retry = useCallback(async () => {
    await rpc.call("detail", { ...detailInput(itemRef, uid), refresh: true }).catch(() => {});
    await query.refetch();
  }, [rpc, itemRef, uid, query.refetch]);
  return <PartBoundary title={`${itemRef} could not be shown`} resetKey={`${itemRef}/${uid ?? ""}`} onRetry={retry} onClose={onClose}>
    <DetailPane itemRef={itemRef} uid={uid} onClose={onClose} onOpen={onOpen} now={now} />
  </PartBoundary>;
}

/** A link whose item is not a project-qualified ref: never looked up, as it could name an issue in another project. */
function UnqualifiedRef({ itemRef, onClose }: { itemRef: string; onClose: () => void }) {
  return <div className="p-5">
    <ErrorBanner title="This link does not name a card's project">
      <code className="font-mono">{itemRef}</code> is not a project-qualified Kata ref (<code className="font-mono">project#id</code>), so it is not opened: a short ID alone can name a card in another project.
      <button type="button" onClick={onClose} className="mt-2 block rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-raised">Close</button>
    </ErrorBanner>
  </div>;
}

/**
 * The page inside a boundary that also covers what the page works out from the view (counts,
 * initiative trees, banners), so a failure there shows Retry rather than losing the panel.
 */
export function TaskViewPage(props: PluginNavPanelProps) {
  const route = parseRoute(props.subPath);
  const navigate = useBbNavigate();
  const [prefs] = usePrefs();
  const view = useView(route.tab, prefs);
  // Any move, Back and Forward between items included, shows the page again; Back to Ready always leads out.
  const toReady = () => navigate.toPluginPanel(PANEL_PATH, { subPath: routePath({ tab: "ready", filter: null, open: null, uid: null }) });
  return <PartBoundary title={`${TAB_LABEL[route.tab]} could not be shown`} resetKey={`${route.tab}/${route.filter ?? ""}/${route.open ?? ""}`}
    onRetry={view.refetch} onClose={toReady} closeLabel="Back to Ready">
    <TaskViewContent {...props} />
  </PartBoundary>;
}

function TaskViewContent({ subPath }: PluginNavPanelProps) {
  const route = parseRoute(subPath);
  const navigate = useBbNavigate();
  const [prefs, setPrefs] = usePrefs();
  const view = useView(route.tab, prefs);
  const links = useRpcQuery({ contract: rpcContract, method: "links", input: {} });
  const missionControlHref = links.data?.missionControl ? () => pluginPanelHref(MISSION_CONTROL.pluginId, MISSION_CONTROL.path) : null;
  const now = useNow();
  const keys = useRowKeys();
  const go = useCallback((next: Route, replace = false) => navigate.toPluginPanel(PANEL_PATH, { subPath: routePath(next), replace }), [navigate]);
  const open = (ref: string, uid?: string | null) => go({ ...route, open: ref, uid: uid ?? null });
  const close = useCallback(() => {
    go({ ...route, open: null, uid: null });
    // Back on the row that was open, for keyboard users.
    const ref = route.open;
    if (ref) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`button[data-row="${CSS.escape(ref)}"]`)?.focus());
  }, [go, route]);

  useEffect(() => {
    if (!route.open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if ((event.target as HTMLElement | null)?.closest("textarea, input")) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [route.open, close]);

  // On a narrow page the detail replaces the list, so focus moves into it.
  const idBase = useId();
  const listRef = useRef<HTMLDivElement | null>(null);
  const detailRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (route.open && listRef.current && getComputedStyle(listRef.current).display === "none") detailRef.current?.focus();
  }, [route.open]);

  const fetched = view.data?.tab === route.tab ? view.data : undefined;
  const data = useMemo(() => currentView(fetched), [fetched]);
  // A copy an older build of the plugin read: read it again rather than render it, once for each
  // read (tab and input), so moving from one outdated copy to another reads that one too.
  const outdated = fetched !== undefined && data === undefined;
  const viewKey = JSON.stringify(viewInput(route.tab, prefs));
  useEffect(() => { if (outdated) void view.refetch(); }, [outdated, viewKey]);
  const hideSomeday = Boolean(data?.features.someday) && !prefs.someday;
  const items = useMemo(() => (data?.items ?? []).filter(item => !(hideSomeday && item.someday)), [data, hideSomeday]);
  const nodes = useMemo(() => {
    const all = data?.initiatives ?? [];
    const shown = route.filter ? all.filter(node => node.item.ref === route.filter) : all;
    if (!hideSomeday) return shown;
    return shown.map(node => ({
      ...node,
      deliveries: node.deliveries.filter(delivery => !delivery.item.someday).map(delivery => ({ ...delivery, members: delivery.members.filter(item => !item.someday) })),
      members: node.members.filter(item => !item.someday),
    }));
  }, [data, route.filter, hideSomeday]);
  const counts = useMemo(() => {
    const out: Partial<Record<Tab, number | null>> = {};
    for (const tab of TABS) {
      const count = data?.counts[tab];
      out[tab] = count ? count.total - (hideSomeday && tab !== "ready" ? count.someday : 0) : null;
    }
    if (data && route.tab !== "initiatives" && route.tab !== "decisions") out[route.tab] = items.length;
    return out;
  }, [data, items, hideSomeday, route.tab]);
  const filterTitle = route.filter ? data?.initiatives.find(node => node.item.ref === route.filter)?.item.title ?? route.filter : null;
  const compact = prefs.density === "compact";
  const setup = data?.state === "setup";
  // Decisions shows once a view says it can work (decisionLabel and attentionKey set), or while it is open.
  const tabs = useMemo(() => TABS.filter(tab => tab !== "decisions" || route.tab === "decisions" || Boolean(data?.features.decisionLabel)), [route.tab, data]);

  let body: ReactNode;
  if (view.error && !data) body = <div className="p-4"><ErrorBanner title="The tasks could not be loaded">{view.error.message}</ErrorBanner></div>;
  else if (!data && outdated && !view.isFetching) {
    body = <div className="p-4"><ErrorBanner title="This tab's data does not match this version of the page">
      Retry, or reload bb if it stays like this.
      <button type="button" onClick={() => { void view.refetch(); }} className="mt-2 block rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-raised">Retry</button>
    </ErrorBanner></div>;
  } else if (!data) body = <SkeletonRows rows={8} />;
  else if (setup) {
    const own = data.missingSettings[0] !== "kataServer";
    body = <div className="p-4"><SetupCard title={route.tab === "initiatives" && own ? "Tell By initiative how to find your initiatives" : route.tab === "decisions" && own ? "Tell Decisions how to find your decision tickets" : "Connect the task view to Kata"} settings={data.missingSettings}>
      {route.tab === "initiatives" ? "By initiative needs the initiative label, the lane key and the lanes to show. Initiatives can live in any Kata project. The other tabs work without them."
        : route.tab === "decisions" && own ? "Decision tickets carry a label, in any Kata project, and the attention key flags the ones that need you. The other tabs work without them." : "Every tab needs an explicit Kata server."}
    </SetupCard></div>;
  } else if (route.tab === "initiatives") {
    const lanesCut = !data.complete;
    const [title, hint] = data.state === "error" ? ["Initiatives are unavailable", "Kata could not be read."]
      : route.filter ? (lanesCut ? ["This initiative was not found", "Some projects could not be read, were cut off or are an older copy, so it may still be in a lane."] : ["This initiative is not in the lanes", "It may have moved lanes or closed."])
      : [(lanesCut ? EMPTY_INCOMPLETE : EMPTY).initiatives.title, (lanesCut ? EMPTY_INCOMPLETE : EMPTY).initiatives.hint];
    body = nodes.length === 0
      ? <EmptyState icon={data.state === "error" ? "warning" : "inbox"} title={title}>{hint}</EmptyState>
      : <InitiativeTree nodes={nodes} selected={route.open} compact={compact} now={now} onOpen={open} onFilter={ref => go({ tab: "initiatives", filter: ref, open: null, uid: null })} missionControlHref={missionControlHref} />;
  } else if (route.tab === "decisions") {
    body = data.state === "error" || !data.decisions
      ? <EmptyState icon="warning" title="Decisions are unavailable">Kata could not be read, so the decision cards are not known.</EmptyState>
      : <DecisionList groups={data.decisions} selected={route.open} compact={compact} now={now} onOpen={open} recentDays={data.features.recentDays} complete={data.complete} closedUnavailable={data.unavailable.includes("decisions-closed")} />;
  } else {
    body = items.length === 0
      ? <EmptyState icon={data.state === "error" ? "warning" : route.tab === "blocked" && data.complete ? "shield" : "inbox"} title={data.state === "error" ? "Unavailable" : (data.complete ? EMPTY : EMPTY_INCOMPLETE)[route.tab].title}>
        {data.state === "error" ? "Kata could not be read, so this list is not known." : hideSomeday && (data.items.length > 0) ? "Only someday items match; turn on Someday to see them." : (data.complete ? EMPTY : EMPTY_INCOMPLETE)[route.tab].hint}
      </EmptyState>
      : <ItemList items={items} tab={route.tab} grouping={groupingFor(prefs, route.tab)} selected={route.open} compact={compact} now={now} onOpen={open} />;
  }

  return <div className="@container/page flex h-full min-h-0 flex-col">
    <TabStrip idBase={idBase} active={route.tab} counts={counts} tabs={tabs} onSelect={tab => go({ tab, filter: null, open: null, uid: null })} />
    <div className="flex min-h-0 flex-1">
      <div ref={listRef} role="tabpanel" id={panelId(idBase)} aria-labelledby={tabId(idBase, route.tab)} className={cx("@container/list flex min-w-0 flex-col", route.open ? SPLIT.list : "flex-1")}>
        {!setup ? <Toolbar tab={route.tab} prefs={prefs} setPrefs={setPrefs} features={data?.features ?? null} /> : null}
        {route.tab === "initiatives" && route.filter ? <div className="flex items-center gap-2 border-b border-border bg-surface-recessed/40 px-4 py-1.5 text-xs text-muted-foreground">
          <Glyph name="tree" className="size-3.5" />Showing <span className="truncate font-medium text-foreground">{filterTitle}</span>
          <button type="button" onClick={() => go({ tab: "initiatives", filter: null, open: null, uid: null })} className="ml-auto rounded px-1.5 py-0.5 hover:bg-surface-raised hover:text-foreground">Show all</button>
        </div> : null}
        <div ref={keys.ref} onKeyDown={keys.onKeyDown} className="min-h-0 flex-1 overflow-y-auto">
          {data && !setup ? <Banners view={data} now={now} /> : null}
          <div className={cx(data && !setup && (data.warnings.length || data.error || data.unavailable.length) ? "pt-3" : "")}>
            <Panel className="m-3 overflow-hidden md:m-4">
              <PartBoundary title={`${TAB_LABEL[route.tab]} could not be shown`} resetKey={`${route.tab}/${route.filter ?? ""}`} onRetry={view.refetch}>{body}</PartBoundary>
            </Panel>
          </div>
          <p className="px-5 pb-4 text-[11px] text-muted-foreground/70">
            <kbd className="font-mono">j</kbd>/<kbd className="font-mono">k</kbd> move · <kbd className="font-mono">Enter</kbd> opens · <kbd className="font-mono">Esc</kbd> closes
          </p>
        </div>
      </div>
      {route.open ? <aside ref={detailRef} tabIndex={-1} aria-label="Item detail" className={cx("flex min-h-0 flex-col outline-none border-border bg-card", SPLIT.detail)}>
        {isQualifiedRef(route.open) ? <DetailPart key={`${route.open}/${route.uid ?? ""}`} itemRef={route.open} uid={route.uid} onClose={close} onOpen={open} now={now} />
          : <UnqualifiedRef itemRef={route.open} onClose={close} />}
      </aside> : null}
    </div>
  </div>;
}
