import { test } from "node:test";
import assert from "node:assert/strict";
import { ANSWER_KEY, refOf } from "bb-initiative-rollup/index.ts";
import { expected, records, root } from "bb-initiative-rollup/fixtures/four-deliveries.ts";
import { DEFAULT_FILTERS, type TaskFilters } from "../contract.ts";
import { issueSchema, type KataIssue } from "../kata.ts";
import { allTasks, buildInitiatives, decisionGroups, detailThreadIds, isDecision, namesOf, parseDecision, tabCounts, tabItems, threadRows, viewThreadIds, type ThreadRow } from "../model.ts";
import { groupItems, revealItem, threadLink, threadName } from "../ui/groups.ts";
import { allRoute, filterCount, foldedByDefault, groupingFor, groupScope, isCollapsed, namesTab, parseRoute, prefsOf, readPrefs, routePath, savePrefs, withAll, withGroup, withValue } from "../ui/state.ts";
import { parseConfig } from "../settings.ts";

const config = parseConfig({
  kataServer: "https://kata.example", excludedProjects: "plans", excludedLabels: "scratch",
  laneKey: "lane", initiativeLaneValues: "now,next",
  attentionKey: "attention", attentionValues: "needs-human,stuck", attentionMessageKey: "attention_msg", somedayKey: "someday",
});
const issue = (ref: string, fields: Record<string, unknown> = {}): KataIssue => issueSchema.parse({
  qualified_id: ref, short_id: ref.split("#")[1], title: ref, updated_at: "2026-01-02T00:00:00Z", ...fields,
});

test("rows are filtered, sorted by priority then recency, and built into the initiative tree", () => {
  const open = [
    issue("plans#one", { labels: ["initiative"], metadata: { lane: "now" }, child_counts: { open: 2, total: 3 } }),
    issue("acme#a1", { priority: 2, parent: { qualified_id: "plans#one" }, metadata: { attention: "needs-human", attention_msg: "Pick a date" } }),
    issue("acme#a2", { parent: { qualified_id: "acme#a1" }, blocked_by: [{ qualified_id: "acme#a1", status: "open" }, { qualified_id: "acme#z", status: "closed" }] }),
    issue("acme#a3", { priority: 2, updated_at: "2026-01-03T00:00:00Z", blocked_by: [{ qualified_id: "acme#z", status: "closed" }], metadata: { someday: true } }),
    issue("acme#a4", { priority: 0, labels: ["scratch"], metadata: { attention: "stuck" } }),
    issue("acme#a5", { priority: 1, metadata: { attention: "ok" } }),
  ];
  const all = tabItems("ready", config, { ready: open, open })!;
  // plans is excluded and scratch is hidden; priority 1 before 2, the newer of two 2s first, unset last.
  assert.deepEqual(all.map(item => item.ref), ["acme#a5", "acme#a3", "acme#a1", "acme#a2"]);
  assert.deepEqual([all[1]!.someday, all[2]!.initiative, all[3]!.initiative?.ref], [true, { ref: "plans#one", title: "plans#one", stage: null }, "plans#one"]);

  // Blocked: a configured attention value or an open blocker; "ok" and closed blockers do not count.
  const blocked = tabItems("blocked", config, { open })!;
  assert.deepEqual(blocked.map(item => [item.ref, item.attention, item.attentionMessage, item.blockedBy.map(peer => peer.ref)]), [
    ["acme#a1", "needs-human", "Pick a date", []],
    ["acme#a2", null, null, ["acme#a1"]],
  ]);
});

// The shared four-delivery example, as Kata would list it, through By initiative and Decisions.
const exampleConfig = parseConfig({
  kataServer: "https://kata.example", laneKey: "plan.lane", initiativeLaneValues: "now,next", stageKey: "plan.stage", rankKey: "plan.rank",
  threadKey: "bb.thread", targetKey: "bb.project", attentionKey: "work.attention", attentionValues: "needs-human,stuck",
});
const asKata = (list: typeof records, extra: Record<string, unknown> = {}): KataIssue[] => list.map(record => issueSchema.parse({
  ...extra, qualified_id: refOf(record), short_id: record.shortId, uid: record.uid, title: `Task ${record.shortId}`, status: record.status,
  closed_reason: record.closedReason, closed_at: record.status === "closed" ? record.updatedAt : null, labels: record.labels, metadata: record.metadata,
  owner: record.owner, updated_at: record.updatedAt, child_counts: record.childCount ? { open: 0, total: record.childCount } : null,
  parent: record.parent && { qualified_id: record.parent.ref, uid: record.parent.uid, status: record.parent.status },
  blocked_by: record.blockedBy.map(link => ({ qualified_id: link.ref, uid: link.uid, status: link.status })),
}));

test("the four-delivery example shows 1 of 4 done, 1 in progress, 1 waiting, 1 ready, 1 request and no stalls", () => {
  const work = { issues: asKata(records), gaps: {} };
  const { nodes: [node] } = buildInitiatives(exampleConfig, { work });
  assert.deepEqual([node!.item.ref, node!.lane, node!.stage, node!.target, node!.lead?.threadId, node!.item.owner, node!.totals],
    [root, "now", "build", "widgets", "thr_lead0001", "lead-agent", expected]);
  // plan.site becomes the group's site link only as an absolute http or https URL.
  const site = (value: string) => buildInitiatives(exampleConfig, { work: { issues: asKata(records.map(record =>
    record.shortId === "r100" ? { ...record, metadata: { ...record.metadata, "plan.site": value } } : record)), gaps: {} } }).nodes[0]!.site;
  assert.deepEqual([node!.site, site("https://example.com/roadmap"), site("mailto:lead@example.com")], [null, "https://example.com/roadmap", null]);
  // Open rows only by default: the completed review and the done delivery leave the rows, never the totals.
  assert.deepEqual(node!.deliveries.map(delivery => [delivery.item.ref, delivery.state, delivery.target, delivery.owner?.threadId ?? null, delivery.members.map(item => item.ref)]), [
    ["home#d102", "in-progress", "widgets", "thr_owner002", ["home#f104"]],
    ["home#d105", "waiting", "widgets", null, []],
    ["home#d106", "ready", "docs", null, []],
  ]);
  assert.deepEqual(node!.members.map(item => [item.ref, item.decision]), [["home#q107", "needs-you"]]);
  // Refs come from the qualified ref even when Kata names the project otherwise.
  assert.deepEqual(buildInitiatives(exampleConfig, { work: { issues: asKata(records, { project_name: "Home renamed" }), gaps: {} } }).nodes[0]!.totals, expected);
  // An excluded project's delivery stays hidden even when work under it lives in a shown project; the totals keep it.
  const away = asKata(records.map(record => record.shortId === "f104" ? { ...record, project: "away" } : record));
  const hidden = buildInitiatives({ ...exampleConfig, excludedProjects: ["home"] }, { work: { issues: away, gaps: {} } }).nodes[0]!;
  assert.deepEqual([hidden.deliveries, hidden.totals], [[], expected]);
  const decisions = asKata(records.filter(record => record.labels.includes("decision")));
  assert.deepEqual([decisionGroups(exampleConfig, { decisions, work })!.needsYou.map(item => item.initiative?.ref), tabCounts(exampleConfig, { decisions, work }).decisions],
    [[root], { total: 1, someday: 0 }]);

  // Answering the decision records the reply and clears the flag: Needs you drops to 0 while the ticket stays open.
  const answered = asKata(records.map(record => record.shortId === "q107" ? { ...record, metadata: { "bb.thread": "thr_owner002", [ANSWER_KEY]: "c:ab12cd" } } : record));
  const after = { decisions: answered.filter(issue => issue.labels.includes("decision")), work: { issues: answered, gaps: {} } };
  const groups = decisionGroups(exampleConfig, after)!;
  assert.deepEqual([groups.needsYou.length, groups.answered.map(item => [item.ref, item.status]), tabCounts(exampleConfig, after).decisions],
    [0, [["home#q107", "open"]], { total: 0, someday: 0 }]);
  assert.deepEqual(buildInitiatives(exampleConfig, after).nodes[0]!.totals, { ...expected, needsYou: 0 });
});

test("a decision card reads with every field optional, and splits by state", () => {
  const cards = [
    issue("plans#d1", { labels: ["decision"], metadata: { attention: "needs-human", "decision.recommendation": "\"Ship it, then measure\"" } }),
    issue("plans#d2", { labels: ["decision"], metadata: { [ANSWER_KEY]: "c:ab12cd" } }),
    issue("plans#d3", { labels: ["decision"], status: "closed" }),
    // A ticket in any project counts; a stall flag is not a request for you.
    issue("acme#d4", { labels: ["decision"], metadata: { attention: "needs-human" } }),
    issue("acme#d6", { labels: ["decision"], metadata: { attention: "stuck" } }),
    // Not a card: no label.
    issue("plans#d5", { metadata: { attention: "needs-human" } }),
  ];
  const groups = decisionGroups({ ...config, decisionLabel: "decision" }, { decisions: cards })!;
  assert.deepEqual([groups.needsYou, groups.answered, groups.open, groups.closed].map(items => items.map(item => item.ref)), [["plans#d1", "acme#d4"], ["plans#d2"], ["acme#d6"], ["plans#d3"]]);
  // A card reopened and flagged again needs you, even while an older closed copy is cached.
  const reopened = decisionGroups(config, { decisions: [cards[0]!], decisionsClosed: [{ ...cards[0]!, status: "closed", updated_at: "2026-01-01T00:00:00Z" }] })!;
  assert.deepEqual([reopened.needsYou.map(item => item.ref), reopened.closed], [["plans#d1"], []]);
  // No options or links: only the question (none here) and a free-text recommendation; the body carries the rest.
  const [first] = groups.needsYou;
  assert.deepEqual(parseDecision(cards[0]!, first!, config), {
    state: "needs-you", question: null, options: [], recommendedKey: null, recommendation: "Ship it, then measure", links: [], unreadable: [], answer: null,
    delivery: null, saving: false, leftover: false,
  });
  // An unflagged open card with no answer is open, never answered.
  const [stuck] = groups.open;
  assert.equal(parseDecision(cards[4]!, stuck!, config).state, "open");

  // Without a decision label there are no decision cards at all.
  const noLabel = { ...config, decisionLabel: "" };
  assert.equal(isDecision(cards[0]!, noLabel), false);
  assert.deepEqual(decisionGroups(noLabel, { decisions: cards }), { needsYou: [], answered: [], open: [], closed: [] });

  // The answer is the comment whose UID `decision.answer_id` names, whatever any comment says.
  const comments = [{ uid: "cmt-a", author: "cos", body: "answer r:d2.r1 · src chat\n> A" }, { uid: "c:ab12cd", author: "tester", body: "B", created_at: "2026-01-03T00:00:00Z" }];
  const [answered] = groups.answered;
  assert.deepEqual(parseDecision(cards[1]!, answered!, config, comments).answer, { id: "c:ab12cd", author: "tester", body: "B", at: "2026-01-03T00:00:00Z" });
  assert.deepEqual(parseDecision(cards[1]!, answered!, config, []).answer, { id: "c:ab12cd", author: null, body: null, at: null });
  const linked = issue("plans#d6", { labels: ["decision"], metadata: {
    attention: "needs-human", "decision.links": JSON.stringify([{ kind: "file", path: "/work/a.md", hostId: "host_elsewhere" }]),
  } });
  // A file link opens on the configured host only, never on one the card names.
  assert.deepEqual(parseDecision(linked, first!, { ...config, decisionFileHost: "host_files" }).links, [{ kind: "file", label: "/work/a.md", path: "/work/a.md", hostId: "host_files" }]);
});

test("a link opens one exact item: a project-qualified ref, and its UID when the link names one", () => {
  const none = DEFAULT_FILTERS;
  assert.deepEqual(parseRoute("decisions/plans%23d1/uid-d1"), { tab: "decisions", filters: none, open: "plans#d1", uid: "uid-d1" });
  assert.deepEqual(parseRoute("decisions/plans%23d1"), { tab: "decisions", filters: none, open: "plans#d1", uid: null });
  for (const route of ["decisions/plans#d1/uid-d1", "all/initiative=plans%23one/acme#a1", "in-progress", "all"]) assert.equal(routePath(parseRoute(route)), route);
  // No tab, or a retired one older links name, opens the default tab with the item it names.
  assert.deepEqual(parseRoute(""), { tab: "decisions", filters: none, open: null, uid: null });
  assert.deepEqual(parseRoute("blocked/acme%23a2/uid-a2"), { tab: "decisions", filters: none, open: "acme#a2", uid: "uid-a2" });
  assert.deepEqual(parseRoute("ready/acme%23a4"), { tab: "decisions", filters: none, open: "acme#a4", uid: null });
  assert.deepEqual(["", "ready/acme%23a4", "recent", "initiatives/plans%23one", "all/acme%23a1"].map(namesTab), [false, false, true, true, true]);

  // By initiative's links, the thread Info tab's and stale ones, open All tasks with the same initiative and item.
  assert.deepEqual(parseRoute("initiatives"), allRoute(none));
  assert.deepEqual(parseRoute("initiatives/plans%23one"), allRoute({ ...none, initiative: ["plans#one"] }));
  assert.deepEqual(parseRoute("initiatives/plans%23one/acme%23a1/uid-a1"), allRoute({ ...none, initiative: ["plans#one"] }, "acme#a1", "uid-a1"));
  assert.deepEqual(parseRoute("initiatives/all/tools%23d8/uid-d8"), allRoute(none, "tools#d8", "uid-d8"));
  // Mission control's links: an initiative's tasks, a ready task, and any other task.
  assert.deepEqual(parseRoute("all/initiative=acme%23i1"), allRoute({ ...none, initiative: ["acme#i1"] }));
  assert.deepEqual(parseRoute("all/state=ready/tools%23r1/uid-r1"), allRoute({ ...none, state: "ready" }, "tools#r1", "uid-r1"));
  assert.deepEqual(parseRoute("all/tools%23d8/uid-d8"), allRoute(none, "tools#d8", "uid-d8"));

  // Every filter rides in the route, a value with a slash, comma or percent sign included; bb
  // encodes each segment once more, and the page reads it back as it was.
  const every: TaskFilters = {
    text: "a/b, 100%", project: ["acme", "tools"], status: "all", label: ["q,3", "ops"], owner: ["-"], thread: ["thr_one"],
    initiative: ["plans#one"], lane: ["now"], stage: ["build"], attention: ["*"], priority: ["0", "-"], state: "blocked", closedWithin: 30,
  };
  const path = routePath(allRoute(every, "acme#a1", "uid-a1"));
  assert.deepEqual(parseRoute(path.split("/").map(encodeURIComponent).join("/")), allRoute(every, "acme#a1", "uid-a1"));
  assert.equal(routePath(allRoute({ ...none, initiative: ["acme#i1"] })), "all/initiative=acme%23i1");
  // An unknown key, an inherited one included, or a value a filter does not take, is left out.
  assert.deepEqual(parseRoute("all/status=maybe/closed=x/bogus=1/constructor=1/__proto__=x/toString=x/label=ops"), allRoute({ ...none, label: ["ops"] }));
  // The text keeps its spaces, so the search box reads back what it sent.
  assert.equal(parseRoute(routePath(allRoute({ ...none, text: "foo " })).split("/").map(encodeURIComponent).join("/")).filters.text, "foo ");
});

test("threads show by their bb name, by id when bb does not name them, and names link to the thread or the initiative", () => {
  const open = [
    issue("acme#a1", { owner: "thr_named", parent: { qualified_id: "plans#one" } }),
    issue("acme#a2", { owner: "thr_gone" }),
    issue("acme#a3", { owner: "thr_named" }),
    issue("acme#a4", { owner: "ana" }),
    issue("plans#one", { labels: ["initiative"], title: "Faster onboarding", metadata: { lane: "now" } }),
  ];
  const items = tabItems("in-progress", config, { open })!;
  // The server asks bb only about values shaped like thread ids, and names only the threads bb returns with a name.
  assert.deepEqual(viewThreadIds({ items, initiatives: [], decisions: null }).sort(), ["thr_gone", "thr_named"]);
  const names = namesOf([{ threadId: "thr_named", title: "Onboarding lead", status: "idle" }, { threadId: "thr_gone", title: null, status: "missing" }]);
  assert.deepEqual(names, { thr_named: "Onboarding lead" });
  assert.deepEqual([threadName(names, "thr_named"), threadName(names, "thr_gone"), threadName(names, "ana")], ["Onboarding lead", "thr_gone", "ana"]);
  // An owner named like an inherited key shows as written, never as what the map inherits.
  assert.deepEqual(["constructor", "__proto__", "toString"].map(id => threadName(names, id)), ["constructor", "__proto__", "toString"]);
  assert.deepEqual([threadLink(names, "thr_named"), threadLink(names, "thr_gone"), threadLink(undefined, "thr_named")], ["thr_named", null, null]);
  assert.deepEqual(groupItems(items, "owner", names).map(group => [group.key, group.label, group.target, group.items.length]), [
    ["thr_named", "Onboarding lead", { kind: "thread", threadId: "thr_named" }, 2],
    ["ana", "ana", null, 1],
    ["thr_gone", "thr_gone", null, 1],
  ]);
  // An initiative group's name opens the initiative's detail; work under none opens nothing.
  assert.deepEqual(groupItems(items, "initiative", names).map(group => [group.label, group.refText, group.target]), [
    ["Faster onboarding", "plans#one", { kind: "item", ref: "plans#one" }],
    ["No initiative", null, null],
  ]);
  // A detail names its owner, closer, comment authors, activity and the answer's author.
  assert.deepEqual(detailThreadIds({
    item: items[0]!, comments: [{ id: null, author: "thr_asker", body: "?", at: null }, { id: null, author: "ana", body: "!", at: null }],
    activity: [{ actor: "thr_worker", actions: ["edit"] }], decision: null,
  }), ["thr_named", "thr_asker", "thr_worker"]);
});

test("each list keeps which of its groups are collapsed, per grouping, and Expand all or Collapse all covers the groups shown", () => {
  const scope = groupScope("in-progress", "owner");
  let collapsed = withGroup({}, scope, "thr_named", true);
  assert.deepEqual([isCollapsed(collapsed, scope, "thr_named"), isCollapsed(collapsed, scope, "ana"), isCollapsed(collapsed, groupScope("in-progress", "project"), "thr_named")], [true, false, false]);
  collapsed = withAll(collapsed, scope, ["ana", ""], true);
  assert.deepEqual(collapsed, { [scope]: { ana: true, "": true } });
  collapsed = withAll(collapsed, scope, ["ana", ""], false);
  assert.deepEqual([isCollapsed(collapsed, scope, "ana"), isCollapsed({}, scope, "ana", true)], [false, true]);
  // An item opened from a link opens the collapsed group that holds it, and only that one.
  const items = tabItems("in-progress", config, { open: [issue("acme#a1", { owner: "ana" }), issue("acme#a2", { owner: "bo" })] })!;
  const groups = groupItems(items, "owner");
  collapsed = withAll({}, scope, ["ana", "bo"], true);
  assert.deepEqual(revealItem(collapsed, scope, groups, "acme#a2"), { [scope]: { ana: true, bo: false } });
  assert.equal(revealItem(withGroup(collapsed, scope, "bo", false), scope, groups, "acme#a2"), null);
  assert.equal(revealItem(collapsed, scope, groups, "acme#zz"), null);

  // All tasks' groups start collapsed; an item opened from a link opens its group there too.
  const all = groupScope("all", "owner");
  assert.deepEqual([foldedByDefault("all"), foldedByDefault("in-progress"), isCollapsed({}, all, "ana", foldedByDefault("all"))], [true, false, true]);
  assert.deepEqual(revealItem({}, all, groups, "acme#a2", true), { [all]: { bo: false } });
  assert.equal(revealItem({ [all]: { bo: false } }, all, groups, "acme#a2", true), null);
});

test("bb thread names are read 200 IDs at a time, live threads first, then archived ones", async () => {
  const ids = Array.from({ length: 450 }, (_, index) => `thr_${String(index).padStart(4, "0")}`);
  const calls: [number, boolean | undefined][] = [];
  const rows = await threadRows([...ids, ids[0]!], async (threadIds, archived) => {
    calls.push([threadIds.length, archived]);
    return threadIds.filter(id => id.endsWith("7") === Boolean(archived))
      .map((id): ThreadRow => ({ id, title: `Name ${id}`, status: "idle", archivedAt: archived ? 1 : null, hasPendingInteraction: false }));
  });
  assert.deepEqual(calls, [[200, undefined], [200, undefined], [50, undefined], [45, true]]);
  assert.deepEqual([rows.size, rows.get("thr_0449")?.title, rows.get("thr_0447")?.archivedAt], [450, "Name thr_0449", 1]);
});

const allConfig = parseConfig({
  kataServer: "https://kata.example", excludedLabels: "scratch", laneKey: "lane", initiativeLaneValues: "now,next", stageKey: "stage", threadKey: "thread",
  attentionKey: "attention", attentionValues: "needs-human,stuck",
});
const now = Date.parse("2026-02-01T00:00:00Z");
const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
const board = [
  issue("home#one", { title: "Faster onboarding", labels: ["initiative"], priority: 1, metadata: { lane: "now", stage: "build" } }),
  issue("home#a1", { title: "Choose the date", owner: "thr_ana", priority: 1, labels: ["backend", "ops"], parent: { qualified_id: "home#one" }, metadata: { attention: "needs-human", thread: "thr_ana" } }),
  issue("home#a2", { title: "Write the migration", priority: 2, labels: ["backend"], parent: { qualified_id: "home#a1" }, blocked_by: [{ qualified_id: "home#a1", status: "open" }], metadata: { thread: "thr_dev" } }),
  issue("tools#t1", { title: "Ship the CLI flag", owner: "bo", priority: 0, labels: ["cli"] }),
  issue("tools#t2", { title: "Scratch work", labels: ["scratch"] }),
  issue("tools#r1", { title: "Tidy the docs", metadata: { stage: "triage" } }),
  issue("tools#c1", { title: "Add the flag", owner: "bo", status: "closed", closed_reason: "done", closed_at: daysAgo(2), parent: { qualified_id: "home#one" } }),
  issue("tools#c0", { title: "Old work", status: "closed", closed_reason: "done", closed_at: daysAgo(40) }),
];

test("All tasks combines its filters, each one narrowing the list, and shows one initiative as its tree", () => {
  const data = { work: { issues: board, gaps: {} } };
  const refs = (change: Partial<TaskFilters>, ready: Set<string> | null = new Set(["tools#r1"])) =>
    allTasks(allConfig, data, { ...DEFAULT_FILTERS, ...change }, ready, now).items.map(item => item.ref);
  // Every open task shown, by priority; the excluded label hides tools#t2.
  assert.deepEqual(refs({}), ["tools#t1", "home#one", "home#a1", "home#a2", "tools#r1"]);
  // Within a filter any value matches, except labels, which must all be there; across filters all must match.
  assert.deepEqual(refs({ project: ["home"], label: ["backend"], owner: ["-"] }), ["home#a2"]);
  assert.deepEqual([refs({ label: ["backend", "ops"] }), refs({ project: ["home", "tools"], priority: ["0", "2"] })], [["home#a1"], ["tools#t1", "home#a2"]]);
  // An initiative holds its own ticket and the work under it; a closed window keeps only recent closes.
  assert.deepEqual(refs({ initiative: ["home#one"], status: "all", closedWithin: 7 }), ["home#one", "home#a1", "home#a2", "tools#c1"]);
  assert.deepEqual([refs({ status: "closed" }), refs({ status: "closed", closedWithin: 7 }), refs({ initiative: ["-"] })], [["tools#c1", "tools#c0"], ["tools#c1"], ["tools#t1", "tools#r1"]]);
  // Lane and stage are the item's own, else its initiative's.
  assert.deepEqual([refs({ lane: ["now"] }), refs({ stage: ["triage"] }), refs({ stage: ["build"], owner: ["thr_ana"] })], [["home#one", "home#a1", "home#a2"], ["tools#r1"], ["home#a1"]]);
  assert.deepEqual([refs({ attention: ["*"] }), refs({ attention: ["-"], priority: ["-"] }), refs({ thread: ["thr_dev"] })], [["home#a1"], ["tools#r1"], ["home#a2"]]);
  // Ready is Kata's ready list (none when it was not read); blocked is an open blocker.
  assert.deepEqual([refs({ state: "ready" }), refs({ state: "ready" }, null), refs({ state: "blocked" })], [["tools#r1"], [], ["home#a2"]]);
  assert.deepEqual([refs({ text: "cli FLAG" }), refs({ text: "tools#r1" }), refs({ text: "flag", status: "all" })], [["tools#t1"], ["tools#r1"], ["tools#t1", "tools#c1"]]);
  // An initiative holds the initiatives nested in it and their work too; a close dated only by
  // Kata's close log still falls in its window.
  const nested = { work: { issues: [...board,
    issue("home#two", { title: "Nested", labels: ["initiative"], priority: 3, parent: { qualified_id: "home#one" } }),
    issue("home#b1", { priority: 4, parent: { qualified_id: "home#two" } }),
    issue("tools#c2", { status: "closed", closed_reason: "done", priority: 4 }),
  ], gaps: {} }, recent: { issues: [], closes: new Map([["tools#c2", { time: daysAgo(1), actor: "bo", issue: "c2", reason: "done", message: null, evidence_types: [] }]]) } };
  const nestedRefs = (change: Partial<TaskFilters>) => allTasks(allConfig, nested, { ...DEFAULT_FILTERS, ...change }, null, now).items.map(item => item.ref);
  assert.deepEqual([nestedRefs({ initiative: ["home#one"] }), nestedRefs({ initiative: ["home#two"] }), nestedRefs({ initiative: ["-"], project: ["home"] })],
    [["home#one", "home#a1", "home#a2", "home#two", "home#b1"], ["home#two", "home#b1"], []]);
  assert.deepEqual(nestedRefs({ status: "closed", closedWithin: 7 }), ["tools#c2", "tools#c1"]);

  // The pickers offer what the open tasks use, and every initiative.
  const { facets, initiative } = allTasks(allConfig, data, { ...DEFAULT_FILTERS, initiative: ["home#one"], status: "all" }, null, now);
  assert.deepEqual(allTasks(allConfig, data, DEFAULT_FILTERS, null, now).facets, {
    projects: ["home", "tools"], labels: ["backend", "cli", "initiative", "ops"], owners: ["bo", "thr_ana"], threads: ["thr_ana", "thr_dev"],
    initiatives: [{ ref: "home#one", title: "Faster onboarding", open: true, stage: "build" }], lanes: ["now"], stages: ["build", "triage"], attention: ["needs-human", "stuck"],
  });
  assert.deepEqual([facets.owners, facets.projects], [["bo", "thr_ana"], ["home", "tools"]]);
  // One initiative: its tree, whatever its lane, with the rows the other filters allow.
  assert.deepEqual(initiative && [initiative.item.ref, initiative.deliveries.map(delivery => [delivery.item.ref, delivery.state, delivery.members.map(item => item.ref)])],
    ["home#one", [["home#a1", "in-progress", ["home#a2"]], ["tools#c1", "done", []]]]);
  const flagged = allTasks(allConfig, data, { ...DEFAULT_FILTERS, initiative: ["home#one"], attention: ["*"] }, null, now).initiative!;
  assert.deepEqual(flagged.deliveries.map(delivery => [delivery.item.ref, delivery.members.length]), [["home#a1", 0]]);

  // Grouped by initiative, an initiative's own ticket sits in its group.
  const roots = new Map(facets.initiatives.map(each => [each.ref, each]));
  assert.deepEqual(groupItems(allTasks(allConfig, data, DEFAULT_FILTERS, null, now).items, "initiative", {}, roots).map(group => [group.label, group.hint, group.items.map(item => item.ref)]), [
    ["Faster onboarding", "build", ["home#one", "home#a1", "home#a2"]],
    ["No initiative", null, ["tools#t1", "tools#r1"]],
  ]);
  assert.equal(groupingFor(prefsOf(null), "all"), "none");
});

test("All tasks keeps the filters last set in this browser, opens with them, and Clear returns to every open task", () => {
  const store = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) } });
  try {
    const filters = withValue({ ...DEFAULT_FILTERS, status: "all" }, "label", "bug");
    savePrefs({ filters, density: "compact" });
    assert.deepEqual([readPrefs().filters, readPrefs().density, filterCount(readPrefs().filters)], [filters, "compact", 2]);
    // The All tasks entry point opens the saved filters.
    assert.equal(routePath(allRoute(readPrefs().filters)), "all/status=all/label=bug");
    savePrefs({ filters: withValue(filters, "label", "bug", false) });
    assert.deepEqual(readPrefs().filters, { ...DEFAULT_FILTERS, status: "all" });
    savePrefs({ filters: DEFAULT_FILTERS });
    assert.deepEqual([readPrefs().filters, filterCount(readPrefs().filters), routePath(allRoute(readPrefs().filters))], [DEFAULT_FILTERS, 0, "all"]);
    // A stored field that does not read takes its default; the rest are kept.
    assert.deepEqual(prefsOf(JSON.stringify({ filters: { status: "maybe", label: ["bug"], closedWithin: 0 } })).filters, { ...DEFAULT_FILTERS, label: ["bug"] });
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});
