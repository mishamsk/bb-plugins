import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { MissionSnapshot } from "../contract.ts";
import plugin from "../server.ts";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const logLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));

const threadRow = (id: string, fields: Record<string, unknown>) => ({
  id, title: "Alpha coordinator", titleFallback: null, status: "idle", archivedAt: null, hasPendingInteraction: false,
  lastReadAt: 1, latestAttentionAt: 1, runtime: { displayStatus: "idle", failure: null }, ...fields,
});

test("serves the board, usage and disk through the plugin's RPC methods", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mission-control-"));
  const kataLog = join(dir, "kata.log");
  const { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"),
      kataEnv: `FAKE_KATA_LOG=${kataLog}\nFAKE_KATA_DNS=1`,
      project: "acme", initiativeLabel: "initiative", excludedLabels: "scratch",
      laneKey: "lane", laneNowValue: "now", laneNextValue: "next", rankKey: "rank",
      stageKey: "stage", appetiteKey: "appetite", hillKey: "hill", hillUphillValue: "uphill", hillDownhillValue: "downhill",
      threadKey: "thread", attentionKey: "attention", attentionValues: "needs-human", attentionMessageKey: "attention_msg",
      ideaLabel: "idea", triageStageValue: "triage", decayKey: "decay_warned",
    },
    sdk: {
      threads: {
        list: async () => [threadRow("thr_alpha", { hasPendingInteraction: true, status: "active", runtime: { displayStatus: "active", failure: null } })],
        interactions: { list: async () => [{ id: "int_1", payload: { kind: "question", questions: [{ question: "Ship on Friday?" }] } }] },
      },
    },
  });
  await plugin(bb);

  const snapshot = await harness.behavior.callRpc("missionSnapshot", { refresh: false }) as MissionSnapshot;
  assert.equal(snapshot.state, "ok");
  assert.deepEqual(snapshot.now.map(item => item.ref), ["acme#alpha", "acme#beta"]);
  const [alpha, beta] = snapshot.now;
  assert.deepEqual(alpha!.children, { open: 1, closed: 1, total: 2 });
  assert.deepEqual(alpha!.hill, { raw: "uphill", direction: "up" });
  assert.deepEqual(alpha!.coordinator, { threadId: "thr_alpha", title: "Alpha coordinator", status: "waiting", detail: "Ship on Friday?" });
  assert.equal(beta!.coordinator, null);
  assert.deepEqual(snapshot.next.map(item => item.ref), ["acme#gamma"]);
  assert.deepEqual(snapshot.blocked.map(entry => [entry.source, entry.signal, entry.reason]), [
    ["kata", "needs-human", "Choose the rollout date"],
    ["bb", "waiting for input", "Ship on Friday?"],
  ]);
  assert.deepEqual(snapshot.counters, { triage: 3, decay: 1 });
  assert.equal((await harness.behavior.callRpc("badge", {}) as { count: number }).count, 2);

  // The first call timed out while connecting and was retried with the Go resolver, which is kept.
  const calls = logLines(kataLog);
  assert.deepEqual(calls.slice(0, 2).map(call => call.godebug), [null, "netdns=go"]);
  assert.ok(calls.slice(1).every(call => call.godebug === "netdns=go"));
  assert.ok(calls.every(call => call.args[0] === "list" || call.args[0] === "show"));

  // Kata going down keeps the last good board, marked stale.
  await harness.behavior.setSettings({ kataEnv: `FAKE_KATA_LOG=${kataLog}\nFAKE_KATA_DOWN=1` });
  const stale = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.equal(stale.state, "stale");
  assert.equal(stale.error?.kind, "daemon_unavailable");
  assert.equal(stale.now.length, 2);

  await harness.lifecycle.dispose();
});
