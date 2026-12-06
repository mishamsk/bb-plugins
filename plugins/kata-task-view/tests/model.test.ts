import { test } from "node:test";
import assert from "node:assert/strict";
import { issueSchema, type KataIssue } from "../kata.ts";
import { answerComment, answerOf, buildInitiatives, decisionGroups, isDecision, parseDecision, roundOf, tabItems } from "../model.ts";
import { parseConfig } from "../settings.ts";

const config = parseConfig({
  kataServer: "https://kata.example", excludedProjects: "plans", excludedLabels: "scratch",
  initiativeProject: "plans", laneKey: "lane", initiativeLaneValues: "now,next",
  attentionKey: "attention", attentionValues: "needs-help,stuck", attentionMessageKey: "attention_msg", somedayKey: "someday",
});
const issue = (ref: string, fields: Record<string, unknown> = {}): KataIssue => issueSchema.parse({
  qualified_id: ref, short_id: ref.split("#")[1], title: ref, updated_at: "2026-01-02T00:00:00Z", ...fields,
});

test("rows are filtered, sorted by priority then recency, and built into the initiative tree", () => {
  const open = [
    issue("plans#one", { metadata: { lane: "now" }, child_counts: { open: 2, total: 3 } }),
    issue("acme#a1", { priority: 2, parent: { qualified_id: "plans#one" }, metadata: { attention: "needs-help", attention_msg: "Pick a date" } }),
    issue("acme#a2", { parent: { qualified_id: "acme#a1" }, blocked_by: [{ qualified_id: "acme#a1", status: "open" }, { qualified_id: "acme#z", status: "closed" }] }),
    issue("acme#a3", { priority: 2, updated_at: "2026-01-03T00:00:00Z", blocked_by: [{ qualified_id: "acme#z", status: "closed" }], metadata: { someday: true } }),
    issue("acme#a4", { priority: 0, labels: ["scratch"], metadata: { attention: "stuck" } }),
    issue("acme#a5", { priority: 1, metadata: { attention: "ok" } }),
  ];
  const all = tabItems("ready", config, { ready: open, open })!;
  // plans is excluded and scratch is hidden; priority 1 before 2, the newer of two 2s first, unset last.
  assert.deepEqual(all.map(item => item.ref), ["acme#a5", "acme#a3", "acme#a1", "acme#a2"]);
  assert.deepEqual([all[1]!.someday, all[2]!.initiative, all[3]!.initiative?.ref], [true, { ref: "plans#one", title: "plans#one" }, "plans#one"]);

  // Blocked: a configured attention value or an open blocker; "ok" and closed blockers do not count.
  const blocked = tabItems("blocked", config, { open })!;
  assert.deepEqual(blocked.map(item => [item.ref, item.attention, item.attentionMessage, item.blockedBy.map(peer => peer.ref)]), [
    ["acme#a1", "needs-help", "Pick a date", []],
    ["acme#a2", null, null, ["acme#a1"]],
  ]);

  const [node] = buildInitiatives(config, { open, lanes: [{ value: "now", issues: [open[0]!] }, { value: "next", issues: [] }] });
  assert.deepEqual(node!.counts, { open: 2, closed: 1 });
  assert.deepEqual(node!.children.map(child => [child.item.ref, child.children.map(item => item.ref)]), [["acme#a1", ["acme#a2"]]]);
});

test("a decision card reads with every field optional, and splits by state", () => {
  const cards = [
    issue("plans#d1", { labels: ["decision"], metadata: { attention: "needs-help", "decision.recommendation": "\"Ship it, then measure\"" } }),
    issue("plans#d2", { labels: ["decision"] }),
    issue("plans#d3", { labels: ["decision"], status: "closed" }),
    // Not cards: another project, or no label.
    issue("acme#d4", { labels: ["decision"], metadata: { attention: "needs-help" } }),
    issue("plans#d5", { metadata: { attention: "needs-help" } }),
  ];
  const groups = decisionGroups({ ...config, decisionLabel: "decision" }, { decisions: cards })!;
  assert.deepEqual([groups.needsYou, groups.answered, groups.closed].map(items => items.map(item => item.ref)), [["plans#d1"], ["plans#d2"], ["plans#d3"]]);
  // No options or links: only the question (none here) and a free-text recommendation; the body carries the rest.
  const [first] = groups.needsYou;
  assert.deepEqual(parseDecision(cards[0]!, first!, config), {
    state: "needs-you", question: null, options: [], recommendedKey: null, recommendation: "Ship it, then measure", links: [], round: 1, answered: false, messageSet: false, unreadable: [],
  });
  assert.equal(answerComment("d1", 2, "B\n\nbut later  "), "answer r:d1.r2 · src button\n> B\n>\n> but later");
  // The request's tag follows the prefix the decision sweep parses.
  assert.equal(answerComment("d1", 2, "B", "0a1b2c3d"), "answer r:d1.r2 · src button · req 0a1b2c3d\n> B");

  // Without an initiative project there are no decision cards at all.
  const noProject = { ...config, initiativeProject: "", decisionLabel: "decision" };
  assert.equal(isDecision(cards[0]!, noProject), false);
  assert.deepEqual(decisionGroups(noProject, { decisions: cards }), { needsYou: [], answered: [], closed: [] });

  // Only an absent round is round 1; a blank or malformed one is unreadable.
  assert.deepEqual([roundOf({}), roundOf({ "decision.round": "2" }), roundOf({ "decision.round": " " }), roundOf({ "decision.round": "x" })], [1, 2, null, null]);

  // An answer for the round from any source counts; round 1 never matches round 10.
  const comments = [{ body: "answer r:d1.r10 · src chat\n> A" }, { body: "note" }];
  assert.equal(answerOf(comments, "d1", 1), null);
  assert.equal(answerOf(comments, "d1", 10), comments[0]);
  const linked = issue("plans#d6", { labels: ["decision"], metadata: {
    attention: "needs-help", "decision.round": "2",
    "decision.links": JSON.stringify([{ kind: "file", path: "/work/a.md", hostId: "host_elsewhere" }]),
  } });
  const parsed = parseDecision(linked, first!, { ...config, decisionFileHost: "host_files" }, [{ body: "answer r:d6.r2 · src chat\n> B" }]);
  // A file link opens on the configured host only, never on one the card names.
  assert.deepEqual([parsed.round, parsed.answered, parsed.links], [2, true, [{ kind: "file", label: "/work/a.md", path: "/work/a.md", hostId: "host_files" }]]);
});
