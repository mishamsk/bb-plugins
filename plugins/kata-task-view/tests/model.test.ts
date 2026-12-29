import { test } from "node:test";
import assert from "node:assert/strict";
import { ANSWER_KEY, refOf } from "bb-initiative-rollup/index.ts";
import { expected, records, root } from "bb-initiative-rollup/fixtures/four-deliveries.ts";
import { issueSchema, type KataIssue } from "../kata.ts";
import { buildInitiatives, decisionGroups, detailThreadIds, isDecision, namesOf, parseDecision, tabCounts, tabItems, viewThreadIds } from "../model.ts";
import { groupItems, revealItem, threadLink, threadName } from "../ui/groups.ts";
import { groupScope, isCollapsed, namesTab, parseRoute, routePath, withAll, withGroup } from "../ui/state.ts";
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
  assert.deepEqual(parseRoute("decisions/plans%23d1/uid-d1"), { tab: "decisions", filter: null, open: "plans#d1", uid: "uid-d1" });
  assert.deepEqual(parseRoute("decisions/plans%23d1"), { tab: "decisions", filter: null, open: "plans#d1", uid: null });
  assert.deepEqual(parseRoute("initiatives/all/tools%23d8/uid-d8"), { tab: "initiatives", filter: null, open: "tools#d8", uid: "uid-d8" });
  for (const route of ["decisions/plans#d1/uid-d1", "initiatives/plans#one/acme#a1", "in-progress"]) assert.equal(routePath(parseRoute(route)), route);
  // No tab, or a retired one Mission control still links to, opens the default tab with the item it names.
  assert.deepEqual(parseRoute(""), { tab: "decisions", filter: null, open: null, uid: null });
  assert.deepEqual(parseRoute("blocked/acme%23a2/uid-a2"), { tab: "decisions", filter: null, open: "acme#a2", uid: "uid-a2" });
  assert.deepEqual(parseRoute("ready/acme%23a4"), { tab: "decisions", filter: null, open: "acme#a4", uid: null });
  assert.deepEqual(["", "ready/acme%23a4", "recent", "initiatives/plans%23one"].map(namesTab), [false, false, true, true]);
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
});
