import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { TaskDetail, TaskView, WriteResult } from "../contract.ts";
import plugin from "../server.ts";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const logLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[] });

test("serves every tab, an item's detail, and the two writes through the plugin's RPC methods", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kata-task-view-"));
  const kataLog = join(dir, "kata.log");
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example",
      kataEnv: `FAKE_KATA_LOG=${kataLog}; FAKE_KATA_STATE=${join(dir, "state.json")}; FAKE_KATA_DOWN_FILE=${join(dir, "kata-down")}; FAKE_KATA_CONFLICT_FILE=${join(dir, "conflict")}`,
      excludedProjects: "plans", excludedLabels: "scratch", initiativeProject: "plans", initiativeLabel: "initiative",
      laneKey: "lane", initiativeLaneValues: "now,next", threadKey: "thread",
      attentionKey: "attention", attentionValues: "needs-help,stuck", attentionMessageKey: "attention_msg", somedayKey: "someday",
      writeActor: "tester",
    },
    sdk: {
      plugins: { experimental_discoverRpc: async () => [{ pluginId: "mission-control", method: "missionSnapshot" }] },
      threads: {
        list: async () => [{ id: "thr_one", title: "Onboarding coordinator", status: "active", archivedAt: null, hasPendingInteraction: false, runtime: { displayStatus: "active" } }],
      },
    },
  });
  await plugin(bb);
  const view = async (tab: string, extra: Record<string, unknown> = {}) => await harness.behavior.callRpc("view", { tab, ...extra }) as TaskView;

  assert.deepEqual(await harness.behavior.callRpc("links", {}), { missionControl: true });
  const ready = await view("ready");
  assert.equal(ready.state, "ok");
  assert.deepEqual(ready.items.map(item => [item.ref, item.blockedBy.length]), [["acme#a4", 0]]);
  assert.deepEqual(ready.features, { attention: true, someday: true, initiatives: true, writeActor: "tester", attentionKey: "attention", attentionMessageKey: "attention_msg", recentDays: 7 });

  const progress = await view("in-progress");
  assert.deepEqual(progress.items.map(item => [item.ref, item.owner, item.initiative?.title]), [["tools#t1", "bo", "Faster onboarding"], ["acme#a1", "ana", "Faster onboarding"]]);

  const blocked = await view("blocked");
  assert.deepEqual(blocked.items.map(item => [item.ref, item.attention, item.attentionMessage, item.blockedBy]), [
    ["acme#a1", "needs-help", "Pick the rollout date", []],
    ["acme#a2", null, null, [{ ref: "tools#t1", title: "Ship the CLI flag" }]],
  ]);
  assert.deepEqual(blocked.counts["in-progress"], { total: 2, someday: 0 });

  const initiatives = await view("initiatives", { closed: true });
  assert.deepEqual(initiatives.initiatives.map(node => [node.item.ref, node.lane, node.coordinator, node.counts]), [
    ["plans#one", "now", { threadId: "thr_one", title: "Onboarding coordinator", status: "running" }, { open: 2, closed: 1 }],
    ["plans#two", "next", null, { open: 0, closed: 0 }],
  ]);
  assert.deepEqual(initiatives.initiatives[0]!.children.map(child => [child.item.ref, child.children.map(item => item.ref)]),
    [["tools#t1", []], ["acme#a1", ["acme#a2"]], ["acme#c1", []]]);

  const recent = await view("recent");
  assert.deepEqual(recent.items.map(item => [item.ref, item.close]), [["acme#c1", {
    reason: "done", message: "Shipped behind a flag.", evidence: ["commit", "test"], actor: "ana", at: recent.items[0]!.close!.at,
  }]]);

  const detail = await harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail;
  assert.deepEqual([detail.item?.parent, detail.body, detail.comments.map(comment => comment.body)],
    [{ ref: "plans#one", title: "Faster onboarding" }, "Decide **when** to roll out.", ["Friday works for me."]]);
  assert.deepEqual(detail.links.map(link => [link.type, link.direction, link.ref]), [["parent", "out", "plans#one"], ["parent", "in", "acme#a2"]]);
  assert.deepEqual(detail.activity, [{ actor: "ana", actions: ["commented", "assigned:ana"] }]);

  // Comment, then Resolve with what the page showed.
  const call = async (method: string, input: Record<string, unknown>) => await harness.behavior.callRpc(method, input) as WriteResult;
  assert.equal((await call("comment", { ref: "acme#a1", body: "Friday it is.", requestId: "req-0001" })).status, "ok");
  const shown = (await harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail).item!;
  assert.deepEqual([shown.revision, shown.attention], [8, "needs-help"]);
  const resolved = await call("resolve", { ref: "acme#a1", body: "Done.", requestId: "req-0002", revision: 8, attention: "needs-help", message: "Pick the rollout date" });
  assert.deepEqual([resolved.status, resolved.fresh], ["ok", { revision: 11, attention: null, attentionMessage: null }]);
  const isWrite = (args: string[]) => args[0] === "comment" || args.slice(0, 2).join(" ") === "meta unset";
  assert.deepEqual(logLines(kataLog).map(entry => entry.args).filter(isWrite), [
    ["comment", "acme#a1", "--body=Friday it is.", "--as", "tester", "--idempotency-key", "bb-ktv-req-0001", "--json"],
    ["comment", "acme#a1", "--body=Done.", "--as", "tester", "--idempotency-key", "bb-ktv-req-0002", "--json"],
    ["meta", "unset", "acme#a1", "attention", "--if-match", "9", "--if-value=needs-help", "--as", "tester", "--json"],
    ["meta", "unset", "acme#a1", "attention_msg", "--if-match", "10", "--as", "tester", "--json"],
  ]);
  assert.equal((await view("blocked")).items.some(item => item.ref === "acme#a1"), false);

  // A revision other than the one shown writes nothing; a conflict on clearing stops before the message.
  writeFileSync(join(dir, "state.json"), JSON.stringify({ revision: 20, metadata: { attention: "stuck", attention_msg: "Waiting on access" } }));
  const before = logLines(kataLog).length;
  const changed = await call("resolve", { ref: "acme#a1", body: "Done.", requestId: "req-0003", revision: 19, attention: "stuck", message: "Waiting on access" });
  assert.deepEqual([changed.status, changed.step, changed.fresh?.revision], ["conflict", "preflight", 20]);
  assert.equal(logLines(kataLog).slice(before).filter(entry => isWrite(entry.args)).length, 0);
  writeFileSync(join(dir, "conflict"), "");
  const partial = await call("resolve", { ref: "acme#a1", body: "Done.", requestId: "req-0004", revision: 20, attention: "stuck", message: "Waiting on access" });
  rmSync(join(dir, "conflict"));
  assert.deepEqual([partial.status, partial.step, partial.message], ["partial", "attention", "Comment posted; attention not cleared because the item changed."]);
  assert.deepEqual(logLines(kataLog).slice(before).filter(entry => isWrite(entry.args)).map(entry => entry.args.slice(0, 4).join(" ")),
    ["comment acme#a1 --body=Done. --as", "meta unset acme#a1 attention"]);

  // Kata going down keeps the last good data, marked stale.
  writeFileSync(join(dir, "kata-down"), "");
  const stale = await view("blocked", { refresh: true });
  assert.deepEqual([stale.state, stale.error?.kind, stale.items.length], ["stale", "daemon_unavailable", 1]);

  // Every kata call was one of the allowed reads or writes, and every write ran as the write actor.
  const allowed = new Set(["list", "ready", "show", "projects list", "audit closes", "digest", "meta get", "comment", "meta unset"]);
  const calls = logLines(kataLog).map(entry => entry.args);
  assert.ok(calls.every(args => allowed.has(args[0]!) || allowed.has(args.slice(0, 2).join(" "))));
  assert.ok(calls.filter(isWrite).every(args => args.join(" ").includes("--as tester")));
  await harness.lifecycle.dispose();
});
