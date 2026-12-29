import { experimental_useRpcQuery as useRpcQuery, useBbNavigate, useRpc, type PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { rpcContract, type InitiativeNode, type Item, type Tab, type TaskFilters, type TaskView } from "../contract.ts";
import { FilterPanel } from "./all.tsx";
import { PartBoundary } from "./boundary.tsx";
import { currentView } from "./current.ts";
import { DecisionList } from "./decisions.tsx";
import { DetailPane } from "./detail.tsx";
import { ago, cx, useNow } from "./format.ts";
import { Glyph } from "./icons.tsx";
import { InitiativeTree } from "./initiatives.tsx";
import { EmptyState, ErrorBanner, IconButton, Panel, SetupCard, SkeletonRows } from "./primitives.tsx";
import { groupItems, revealItem, type Group } from "./groups.ts";
import { NamesProvider } from "./names.tsx";
import { GroupHeader, ItemRow, useRowKeys } from "./rows.tsx";
import { MISSION_CONTROL, pluginPanelHref } from "./links.ts";
import { SPLIT } from "./layout.ts";
import { allRoute, detailInput, filterCount, foldedByDefault, groupingFor, groupScope, isCollapsed, isQualifiedRef, namesTab, PAGE_TABS, parseRoute, routePath, TAB_LABEL, tabRoute, usePrefs, withAll, withGroup, type Grouping, type PageTab, type PageView, type Prefs, type Route } from "./state.ts";

export const PANEL_PATH = "tasks";

/** The view read: All tasks sends its filters, which its route holds. */
const viewInput = (route: Route) => ({ tab: route.tab, refresh: false, closed: false, ...route.tab === "all" ? { filters: route.filters } : {} });
const useView = (route: Route) => useRpcQuery({ contract: rpcContract, method: "view", input: viewInput(route) });
/** Rows a list without groups shows at first, and how many more each Show more adds. */
const LIST_STEP = 200;

/** Header actions: how fresh the tab's data is, and a refresh. */
export function HeaderActions({ subPath }: PluginNavPanelProps) {
  const route = parseRoute(subPath);
  const rpc = useRpc<typeof rpcContract>();
  const view = useView(route);
  const now = useNow(15_000);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.allSettled([
        rpc.call("view", { ...viewInput(route), refresh: true }),
        route.open && isQualifiedRef(route.open) ? rpc.call("detail", { ref: route.open, refresh: true }) : Promise.resolve(),
      ]);
    } finally { setRefreshing(false); }
  }, [rpc, subPath]);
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

/** Ids that tie each tab, and All tasks, to the panel it controls. */
const tabId = (base: string, tab: PageView) => `${base}-tab-${tab}`;
const panelId = (base: string) => `${base}-panel`;

/** The tabs, then All tasks at the end: a page of its own, which opens with the filters last set there. */
function TabStrip({ idBase, active, counts, tabs, onSelect }: { idBase: string; active: PageView; counts: Partial<Record<PageTab, number | null>>; tabs: readonly PageTab[]; onSelect: (tab: PageView) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    const target = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : step ? (index + step + tabs.length) % tabs.length : -1;
    if (target < 0) return;
    event.preventDefault();
    refs.current[target]?.focus();
    onSelect(tabs[target]!);
  };
  const tab = (selected: boolean) => cx("relative flex shrink-0 items-baseline gap-1.5 px-2.5 pb-2.5 pt-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    selected ? "font-medium text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground" : "text-muted-foreground hover:text-foreground");
  return <div className="flex border-b border-border px-3">
    <div role="tablist" aria-label="Task views" className="flex min-w-0 gap-1 overflow-x-auto [scrollbar-width:none]">
      {tabs.map((each, index) => {
        const selected = each === active;
        const count = counts[each];
        return <button key={each} ref={element => { refs.current[index] = element; }} type="button" role="tab" id={tabId(idBase, each)} aria-controls={panelId(idBase)} aria-selected={selected}
          tabIndex={selected || (active === "all" && index === 0) ? 0 : -1} onClick={() => onSelect(each)} onKeyDown={event => onKeyDown(event, index)} className={tab(selected)}>
          {TAB_LABEL[each]}
          {count !== null && count !== undefined ? <span className={cx("font-mono text-[11px] tabular-nums", each === "decisions" && count > 0 ? "text-destructive-text" : "text-muted-foreground")}>{count}</span> : null}
        </button>;
      })}
    </div>
    <button type="button" id={tabId(idBase, "all")} aria-current={active === "all" ? "page" : undefined} onClick={() => onSelect("all")}
      title="Every Kata task, with filters" className={cx(tab(active === "all"), "ml-auto items-center")}>
      <Glyph name="list" className="size-3.5 self-center" />{TAB_LABEL.all}
    </button>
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

function Toolbar({ tab, prefs, setPrefs, features, groups, tree, count }: {
  tab: PageView; prefs: Prefs; setPrefs: (change: Partial<Prefs>) => void; features: TaskView["features"] | null;
  /** The list's groups, for Expand all and Collapse all; null on lists whose groups do not fold. */
  groups: Group[] | null;
  /** All tasks showing one initiative: whether it shows as its tree (null otherwise). */
  tree: boolean | null;
  /** All tasks: how many tasks match. */
  count: number | null;
}) {
  const grouping = groupingFor(prefs, tab);
  const options: { value: Grouping; label: string }[] = tab === "all"
    ? [{ value: "none", label: "None" }, { value: "initiative", label: "Initiative" }, { value: "owner", label: "Owner" }, { value: "project", label: "Project" }]
    : [...tab === "in-progress" ? [{ value: "owner" as const, label: "Owner" }] : [], { value: "project", label: "Project" }, { value: "initiative", label: "Initiative" }];
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2">
    {count !== null ? <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{count} {count === 1 ? "task" : "tasks"}</span> : null}
    {tree !== null ? <span className="flex items-center gap-2 text-xs text-muted-foreground">Show
      <Segmented label="Show the initiative as" value={tree ? "tree" : "list"} options={[{ value: "tree", label: "Tree" }, { value: "list", label: "List" }]} onChange={value => setPrefs({ tree: value === "tree" })} />
    </span> : null}
    {tab !== "decisions" && !tree ? <span className="flex items-center gap-2 text-xs text-muted-foreground">Group
      <Segmented label="Group by" value={grouping} options={options} onChange={value => setPrefs({ grouping: { ...prefs.grouping, [tab]: value } })} />
    </span> : null}
    {groups && groups.length > 0 ? <FoldAll tab={tab} grouping={grouping} groups={groups} prefs={prefs} setPrefs={setPrefs} /> : null}
    {features?.someday && tab !== "decisions" ? <Toggle label="Someday" checked={prefs.someday} onChange={someday => setPrefs({ someday })} /> : null}
    <span className="ml-auto"><Segmented label="Density" value={prefs.density} options={[{ value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" }]} onChange={density => setPrefs({ density })} /></span>
  </div>;
}

/** Expand all and Collapse all, over the groups the list shows now. */
function FoldAll({ tab, grouping, groups, prefs, setPrefs }: { tab: Tab; grouping: Grouping; groups: Group[]; prefs: Prefs; setPrefs: (change: Partial<Prefs>) => void }) {
  const scope = groupScope(tab, grouping);
  const keys = groups.map(group => group.key);
  const folded = keys.filter(key => isCollapsed(prefs.collapsed, scope, key, foldedByDefault(tab))).length;
  const button = "rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 disabled:hover:text-muted-foreground";
  return <span className="flex items-center">
    <button type="button" disabled={folded === 0} onClick={() => setPrefs({ collapsed: withAll(prefs.collapsed, scope, keys, false) })} className={button}>Expand all</button>
    <button type="button" disabled={folded === keys.length} onClick={() => setPrefs({ collapsed: withAll(prefs.collapsed, scope, keys, true) })} className={button}>Collapse all</button>
  </span>;
}

const PART_LABEL: Record<string, string> = {
  decisions: "decision cards", "decisions-closed": "recently closed decision cards", open: "open items", ready: "the ready list", initiatives: "initiatives", tasks: "every task", recent: "recent closes", "close-details": "close details", coordinators: "coordinator threads",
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

const EMPTY: Record<PageView, { title: string; hint: string }> = {
  decisions: { title: "No decision cards", hint: "Nothing needs you and nothing closed recently." },
  "in-progress": { title: "Nobody has claimed anything", hint: "No open items with an owner." },
  recent: { title: "Nothing closed recently", hint: "No items closed in the recent window." },
  all: { title: "No tasks match", hint: "Change or clear the filters." },
};

/** Empty, but the reads could not establish the whole list: say only what they found. */
const EMPTY_INCOMPLETE: Record<PageView, { title: string; hint: string }> = {
  decisions: { title: "No decision cards found", hint: "This list was cut off or is an older copy, so some may be missing; see above." },
  "in-progress": { title: "No claimed work found", hint: "This list was cut off or is an older copy, so some may be missing; see above." },
  recent: { title: "No dated closes found", hint: "Some closed items could not be dated, or the list was cut off or is an older copy, so this may not be complete; see above." },
  all: { title: "No matching tasks found", hint: "Some projects could not be read, were cut off or are an older copy, so some may be missing; see above." },
};

/** Grouped rows; each group folds, and stays as it was left (see `Prefs.collapsed`). All tasks' groups start folded. */
function ItemList({ groups, tab, grouping, prefs, setPrefs, selected, compact, now, onOpen }: {
  groups: Group[]; tab: Tab; grouping: Grouping; prefs: Prefs; setPrefs: (change: Partial<Prefs>) => void;
  selected: string | null; compact: boolean; now: number; onOpen: (ref: string, uid?: string | null) => void;
}) {
  const scope = groupScope(tab, grouping);
  return <>{groups.map(group => {
    const collapsed = isCollapsed(prefs.collapsed, scope, group.key, foldedByDefault(tab));
    return <section key={group.key} aria-label={group.label}>
      <GroupHeader label={group.label} refText={group.refText} hint={group.hint} count={group.items.length} target={group.target} onOpen={onOpen}
        collapsed={collapsed} onToggle={() => setPrefs({ collapsed: withGroup(prefs.collapsed, scope, group.key, !collapsed) })} />
      {collapsed ? null : <ul className="divide-y divide-border/60">{group.items.map(item =>
        <ItemRow key={item.ref} item={item} tab={tab} selected={selected === item.ref} compact={compact} now={now} onOpen={onOpen} />)}</ul>}
    </section>;
  })}</>;
}

/** Rows without groups, the first few hundred at a time; the open item's row always shows. */
function FlatList({ items, selected, compact, now, onOpen }: { items: Item[]; selected: string | null; compact: boolean; now: number; onOpen: (ref: string, uid?: string | null) => void }) {
  const [limit, setLimit] = useState(LIST_STEP);
  const at = selected ? items.findIndex(item => item.ref === selected) : -1;
  const shown = Math.max(limit, at + 1);
  return <>
    <ul className="divide-y divide-border/60">{items.slice(0, shown).map(item =>
      <ItemRow key={item.ref} item={item} tab="all" selected={selected === item.ref} compact={compact} now={now} onOpen={onOpen} />)}</ul>
    {items.length > shown ? <button type="button" onClick={() => setLimit(shown + LIST_STEP)}
      className="block w-full border-t border-border px-4 py-2 text-left text-xs text-muted-foreground hover:bg-surface-raised/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
      Show {Math.min(LIST_STEP, items.length - shown)} more of {items.length - shown}
    </button> : null}
  </>;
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
  const view = useView(route);
  // Any move, Back and Forward between items included, shows the page again. The way out is In
  // progress, which needs no settings, or Decisions from In progress itself.
  const exit: PageTab = route.tab === "in-progress" ? "decisions" : "in-progress";
  const leave = () => navigate.toPluginPanel(PANEL_PATH, { subPath: routePath(tabRoute(exit)) });
  return <PartBoundary title={`${TAB_LABEL[route.tab]} could not be shown`} resetKey={`${routePath({ ...route, open: null, uid: null })}/${route.open ?? ""}`}
    onRetry={view.refetch} onClose={leave} closeLabel={`Back to ${TAB_LABEL[exit]}`}>
    <TaskViewContent {...props} />
  </PartBoundary>;
}

/** An initiative's tree without the rows someday hides. */
const withoutSomeday = (node: InitiativeNode): InitiativeNode => ({
  ...node,
  deliveries: node.deliveries.filter(delivery => !delivery.item.someday).map(delivery => ({ ...delivery, members: delivery.members.filter(item => !item.someday) })),
  members: node.members.filter(item => !item.someday),
});

function TaskViewContent({ subPath }: PluginNavPanelProps) {
  const route = parseRoute(subPath);
  const navigate = useBbNavigate();
  const [prefs, setPrefs] = usePrefs();
  const view = useView(route);
  const links = useRpcQuery({ contract: rpcContract, method: "links", input: {} });
  const missionControlHref = links.data?.missionControl ? () => pluginPanelHref(MISSION_CONTROL.pluginId, MISSION_CONTROL.path) : null;
  const now = useNow();
  const keys = useRowKeys();
  const go = useCallback((next: Route, replace = false) => navigate.toPluginPanel(PANEL_PATH, { subPath: routePath(next), replace }), [navigate]);
  const all = route.tab === "all";

  const fetched = view.data?.tab === route.tab ? view.data : undefined;
  const data = useMemo(() => currentView(fetched), [fetched]);
  // A copy an older build of the plugin read: read it again rather than render it, once for each
  // read (tab and input), so moving from one outdated copy to another reads that one too.
  const outdated = fetched !== undefined && data === undefined;
  const viewKey = JSON.stringify(viewInput(route));
  useEffect(() => { if (outdated) void view.refetch(); }, [outdated, viewKey]);
  /** The initiatives All tasks knows, by ref: their names and stages, and which refs drill down to a tree. */
  const roots = useMemo(() => new Map((data?.facets?.initiatives ?? []).map(each => [each.ref, each])), [data]);

  // All tasks' filters live in its route; the page keeps the last ones set here, for its entry point.
  const setFilters = (filters: TaskFilters) => { setPrefs({ filters }); go({ ...route, filters }, true); };
  /** An initiative shows as its tree, with the other filters, and its detail open. */
  const drill = (ref: string, uid?: string | null) => {
    const filters = { ...route.filters, initiative: [ref] };
    setPrefs({ filters });
    go(allRoute(filters, ref, uid ?? null));
  };
  // On All tasks, an initiative drills down to its tree; a task opens its detail.
  const open = (ref: string, uid?: string | null) => all && roots.has(ref) ? drill(ref, uid) : go({ ...route, open: ref, uid: uid ?? null });
  const close = useCallback(() => {
    go({ ...route, open: null, uid: null });
    // Back on the row that was open, for keyboard users.
    const ref = route.open;
    if (ref) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`button[data-row="${CSS.escape(ref)}"]`)?.focus());
  }, [go, subPath]);

  useEffect(() => {
    if (!route.open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if ((event.target as HTMLElement | null)?.closest("textarea, input, select")) return;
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

  const hideSomeday = Boolean(data?.features.someday) && !prefs.someday;
  const items = useMemo(() => (data?.items ?? []).filter(item => !(hideSomeday && item.someday)), [data, hideSomeday]);
  // All tasks with one initiative in its filters: that initiative's tree, when the server knows it.
  const node = useMemo(() => {
    const [only] = data?.initiatives ?? [];
    if (!all || !only || route.filters.initiative.length !== 1 || route.filters.initiative[0] !== only.item.ref) return null;
    return hideSomeday ? withoutSomeday(only) : only;
  }, [data, all, route.filters.initiative, hideSomeday]);
  const tree = node !== null && prefs.tree;
  const counts = useMemo(() => {
    const out: Partial<Record<PageTab, number | null>> = {};
    for (const tab of PAGE_TABS) {
      const count = data?.counts[tab];
      out[tab] = count ? count.total - (hideSomeday ? count.someday : 0) : null;
    }
    if (data && route.tab !== "decisions" && route.tab !== "all") out[route.tab] = items.length;
    return out;
  }, [data, items, hideSomeday, route.tab]);
  const grouping = groupingFor(prefs, route.tab);
  const listed = (route.tab === "in-progress" || route.tab === "recent" || all) && !tree && grouping !== "none";
  const groups = useMemo(() => listed ? groupItems(items, grouping, data?.threadNames, all ? roots : undefined) : null, [listed, items, grouping, data, all, roots]);
  // An item that opens, from a row or a link, opens its group once, so its row shows and keeps
  // focus; the group can be collapsed again while the item stays open.
  const revealed = useRef<string | null>(null);
  useEffect(() => {
    if (!groups || !route.open) { revealed.current = null; return; }
    const scope = groupScope(route.tab, grouping);
    if (revealed.current === `${scope}/${route.open}`) return;
    if (!groups.some(group => group.items.some(item => item.ref === route.open))) return;
    revealed.current = `${scope}/${route.open}`;
    const opened = revealItem(prefs.collapsed, scope, groups, route.open, foldedByDefault(route.tab));
    if (opened) setPrefs({ collapsed: opened });
  }, [groups, route.open, route.tab, grouping]);
  // The default tab when the path names none (or a retired one): Decisions, or In progress while
  // Decisions is not set up, keeping the item the link opens.
  const implicit = !namesTab(subPath);
  const decisionsUnset = route.tab === "decisions" && data?.state === "setup" && data.missingSettings[0] !== "kataServer";
  useEffect(() => { if (implicit && decisionsUnset) go({ ...route, tab: "in-progress" }, true); }, [implicit, decisionsUnset]);
  const compact = prefs.density === "compact";
  const setup = data?.state === "setup";
  // Decisions shows once a view says it can work (decisionLabel and attentionKey set), or while it is open.
  const tabs = useMemo(() => PAGE_TABS.filter(tab => tab !== "decisions" || route.tab === "decisions" || Boolean(data?.features.decisionLabel)), [route.tab, data]);
  // All tasks opens with the filters last set there.
  const select = (tab: PageView) => go(tab === "all" ? allRoute(prefs.filters) : tabRoute(tab));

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
    body = <div className="p-4"><SetupCard title={route.tab === "decisions" && own ? "Tell Decisions how to find your decision tickets" : "Connect the task view to Kata"} settings={data.missingSettings}>
      {route.tab === "decisions" && own ? "Decision tickets carry a label, in any Kata project, and the attention key flags the ones that need you. The other tabs work without them." : "Every tab needs an explicit Kata server."}
    </SetupCard></div>;
  } else if (route.tab === "decisions") {
    body = data.state === "error" || !data.decisions
      ? <EmptyState icon="warning" title="Decisions are unavailable">Kata could not be read, so the decision cards are not known.</EmptyState>
      : <DecisionList groups={data.decisions} selected={route.open} compact={compact} now={now} onOpen={open} recentDays={data.features.recentDays} complete={data.complete} closedUnavailable={data.unavailable.includes("decisions-closed")} />;
  } else if (tree && node) {
    body = <InitiativeTree nodes={[node]} selected={route.open} compact={compact} now={now} onOpen={open} onFilter={drill} missionControlHref={missionControlHref}
      empty={filterCount({ ...route.filters, initiative: [] }) > 0 ? "Nothing under this initiative matches the other filters." : undefined} />;
  } else {
    const empty = data.complete ? EMPTY : EMPTY_INCOMPLETE;
    body = items.length === 0
      ? <EmptyState icon={data.state === "error" ? "warning" : "inbox"} title={data.state === "error" ? "Unavailable" : empty[route.tab].title}>
        {data.state === "error" ? "Kata could not be read, so this list is not known." : hideSomeday && (data.items.length > 0) ? "Only someday items match; turn on Someday to see them." : empty[route.tab].hint}
      </EmptyState>
      : groups ? <ItemList groups={groups} tab={route.tab} grouping={grouping} prefs={prefs} setPrefs={setPrefs} selected={route.open} compact={compact} now={now} onOpen={open} />
        : <FlatList key={viewKey} items={items} selected={route.open} compact={compact} now={now} onOpen={open} />;
  }

  return <NamesProvider names={data?.threadNames}><div className="@container/page flex h-full min-h-0 flex-col">
    <TabStrip idBase={idBase} active={route.tab} counts={counts} tabs={tabs} onSelect={select} />
    <div className="flex min-h-0 flex-1">
      <div ref={listRef} role="tabpanel" id={panelId(idBase)} aria-labelledby={tabId(idBase, route.tab)} className={cx("@container/list flex min-w-0 flex-col", route.open ? SPLIT.list : "flex-1")}>
        {all && !setup ? <FilterPanel filters={route.filters} facets={data?.facets ?? null} names={data?.threadNames} features={data?.features ?? null}
          open={prefs.filtersOpen} onOpenChange={filtersOpen => setPrefs({ filtersOpen })} onChange={setFilters} /> : null}
        {!setup ? <Toolbar tab={route.tab} prefs={prefs} setPrefs={setPrefs} features={data?.features ?? null} groups={groups}
          tree={all && node ? prefs.tree : null} count={all && data ? items.length : null} /> : null}
        <div ref={keys.ref} onKeyDown={keys.onKeyDown} className="min-h-0 flex-1 overflow-y-auto">
          {data && !setup ? <Banners view={data} now={now} /> : null}
          <div className={cx(data && !setup && (data.warnings.length || data.error || data.unavailable.length) ? "pt-3" : "")}>
            <Panel className="m-3 overflow-hidden md:m-4">
              <PartBoundary title={`${TAB_LABEL[route.tab]} could not be shown`} resetKey={viewKey} onRetry={view.refetch}>{body}</PartBoundary>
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
  </div></NamesProvider>;
}
