import { test } from "node:test";
import assert from "node:assert/strict";
import { issueSchema, listSchema, showSchema, type KataIssue } from "../kata.ts";
import { buildBoard, classifyThread, sortByRank, type ThreadRow } from "../model.ts";
import { parseConfig } from "../settings.ts";

const config = parseConfig({
  project: "acme", initiativeLabel: "initiative", excludedLabels: "scratch",
  laneKey: "lane", laneNowValue: "now", laneNextValue: "next", rankKey: "rank",
  stageKey: "stage", appetiteKey: "appetite", hillKey: "hill", hillUphillValue: "up", hillDownhillValue: "down",
  threadKey: "thread", attentionKey: "attention", attentionValues: "needs-human,stuck", attentionMessageKey: "attention_msg",
});

const issue = (ref: string, fields: Record<string, unknown> = {}): KataIssue => issueSchema.parse({
  qualified_id: ref, short_id: ref.split("#")[1], title: `Title ${ref}`, labels: ["initiative"], metadata: {}, ...fields,
});
const link = (from: string, to: string, status = "open") => ({ type: "parent", from: { qualified_id: from, status }, to: { qualified_id: to, status: "open" } });

test("ranks ascending, puts unranked last and drops excluded labels", () => {
  const sorted = sortByRank([
    issue("acme#c"), issue("acme#b", { metadata: { rank: "2000" } }), issue("acme#a", { metadata: { rank: 1000 } }),
  ], "rank");
  assert.deepEqual(sorted.map(item => item.short_id), ["a", "b", "c"]);

  const board = buildBoard({
    config, fetchedAt: 1, shows: new Map(), attention: [], threads: new Map(), counters: { triage: null, decay: null },
    now: listSchema.parse({ issues: [issue("acme#x", { labels: ["initiative", "scratch"] }), issue("acme#y")] }),
    next: listSchema.parse({ issues: null }),
  });
  assert.deepEqual(board.now.map(item => item.ref), ["acme#y"]);
  assert.equal(board.summary.unstaffed, 1);
});

test("maps children, attention and open blockers to their initiative", () => {
  const shows = new Map([
    ["acme#one", showSchema.parse({
      issue: issue("acme#one"),
      links: [link("acme#kid", "acme#one"), link("other#remote", "acme#one", "closed"), link("acme#one", "acme#parent")],
      children: [issue("acme#kid", { parent: { qualified_id: "acme#one" }, blocked_by: [{ qualified_id: "acme#dep", status: "open" }] })],
    })],
    ["acme#two", showSchema.parse({ issue: issue("acme#two"), children: [], links: [] })],
  ]);
  const now = listSchema.parse({ issues: [
    issue("acme#one", { metadata: { rank: "1", thread: "thr_one", hill: "up", stage: "building", appetite: "M" } }),
    issue("acme#two", { metadata: { rank: "2" }, blocked_by: [{ qualified_id: "acme#done", status: "closed" }] }),
  ], truncated: false });
  const attention = [{ value: "needs-human", issues: [
    issue("acme#two", { metadata: { attention_msg: "Pick a vendor" } }),
    issue("acme#grandkid", { labels: [], parent: { qualified_id: "acme#kid" } }),
    issue("acme#stray", { labels: [] }),
    issue("acme#hidden", { labels: ["scratch"] }),
  ] }, { value: "stuck", issues: [issue("acme#nextone", { labels: [] })] }];
  const threads = new Map([["thr_one", { threadId: "thr_one", title: "Coordinator", status: "running" as const, detail: null }]]);

  const board = buildBoard({
    config, now, shows, attention, threads, fetchedAt: 1, counters: { triage: 2, decay: 0 },
    next: listSchema.parse({ issues: [issue("acme#nextone", { metadata: { stage: "shaped" } })] }),
  });

  const [one, two] = board.now;
  assert.deepEqual(one!.children, { open: 1, closed: 1, total: 2 });
  assert.deepEqual(one!.hill, { raw: "up", direction: "up" });
  assert.equal(one!.coordinator?.status, "running");
  assert.equal(two!.coordinator, null);
  assert.deepEqual(board.blocked.map(entry => [entry.initiativeRef, entry.signal, entry.itemRef]), [
    ["acme#one", "needs-human", "acme#grandkid"],
    ["acme#one", "blocked by", "acme#kid"],
    ["acme#two", "needs-human", "acme#two"],
    ["acme#nextone", "stuck", "acme#nextone"],
  ]);
  assert.equal(board.blocked.find(entry => entry.itemRef === "acme#two")!.reason, "Pick a vendor");
  assert.equal(board.blocked.find(entry => entry.itemRef === "acme#nextone")!.lane, "next");
  assert.deepEqual(board.other.map(entry => entry.itemRef), ["acme#stray"]);
  assert.equal(two!.blocked, true);
  assert.equal(board.next[0]!.blocked, true);
  assert.equal(board.summary.blocked, 5);
});

test("classifies coordinator threads", () => {
  const row = (fields: Partial<ThreadRow>): ThreadRow => ({
    id: "thr_a", title: "Lead", status: "idle", archivedAt: null, hasPendingInteraction: false,
    lastReadAt: 10, latestAttentionAt: 20, runtime: { displayStatus: "idle" }, ...fields,
  });
  const status = (fields: Partial<ThreadRow>, output?: string) => classifyThread("thr_a", row(fields), { output }).status;
  assert.equal(classifyThread("thr_a", undefined).status, "missing");
  assert.equal(status({ archivedAt: 5 }), "archived");
  assert.equal(status({ hasPendingInteraction: true, status: "active" }), "waiting");
  assert.equal(status({ status: "error", runtime: { displayStatus: "error" } }), "failed");
  assert.equal(status({ status: "pending", runtime: { displayStatus: "waiting-for-host" } }), "offline");
  assert.equal(status({ status: "active", runtime: { displayStatus: "active" } }), "running");
  assert.equal(status({}, "Done.\n\nShould I merge it?**"), "question");
  assert.equal(status({ lastReadAt: 30 }, "Should I merge it?"), "idle");
  assert.equal(status({}, "Is this right?\n\nMerged."), "idle");
});
