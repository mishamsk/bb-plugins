import { test } from "node:test";
import assert from "node:assert/strict";
import { issueSchema, type KataIssue } from "../kata.ts";
import { buildInitiatives, tabItems } from "../model.ts";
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
