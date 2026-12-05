import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { TaskDetail, TaskView } from "../contract.ts";
import plugin from "../server.ts";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const logLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[] });

test("serves every tab and an item's detail through the plugin's RPC methods", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kata-task-view-"));
  const kataLog = join(dir, "kata.log");
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example",
      kataEnv: `FAKE_KATA_LOG=${kataLog}; FAKE_KATA_STATE=${join(dir, "state.json")}; FAKE_KATA_DOWN_FILE=${join(dir, "kata-down")}`,
      excludedProjects: "plans", excludedLabels: "scratch", initiativeProject: "plans", initiativeLabel: "initiative",
      laneKey: "lane", initiativeLaneValues: "now,next", threadKey: "thread",
      attentionKey: "attention", attentionValues: "needs-help,stuck", attentionMessageKey: "attention_msg", somedayKey: "someday",
      writeActor: "tester",
    },
    sdk: {
      threads: {
        list: async () => [{ id: "thr_one", title: "Onboarding coordinator", status: "active", archivedAt: null, hasPendingInteraction: false, runtime: { displayStatus: "active" } }],
      },
    },
  });
  await plugin(bb);
  const view = async (tab: string, extra: Record<string, unknown> = {}) => await harness.behavior.callRpc("view", { tab, ...extra }) as TaskView;

  const ready = await view("ready");
  assert.equal(ready.state, "ok");
  assert.deepEqual(ready.items.map(item => [item.ref, item.blockedBy.length]), [["acme#a4", 0]]);
  assert.deepEqual(ready.features, { attention: true, someday: true, initiatives: true, writeActor: "tester", recentDays: 7 });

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

  // Kata going down keeps the last good data, marked stale.
  writeFileSync(join(dir, "kata-down"), "");
  const stale = await view("blocked", { refresh: true });
  assert.deepEqual([stale.state, stale.error?.kind, stale.items.length], ["stale", "daemon_unavailable", 2]);

  // Reads only: every kata call was one of the reads.
  const reads = new Set(["list", "ready", "show", "projects list", "audit closes", "digest"]);
  assert.ok(logLines(kataLog).every(call => reads.has(call.args[0]!) || reads.has(call.args.slice(0, 2).join(" "))));
  await harness.lifecycle.dispose();
});
