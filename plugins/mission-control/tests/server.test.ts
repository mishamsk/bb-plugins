import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { DiskUsage, MissionSnapshot, ProviderUsage } from "../contract.ts";
import plugin from "../server.ts";
import { KataClient, type ListFilters } from "../kata.ts";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const logLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));

const threadRow = (id: string, fields: Record<string, unknown>) => ({
  id, title: "Alpha coordinator", titleFallback: null, status: "idle", archivedAt: null, hasPendingInteraction: false,
  lastReadAt: 1, latestAttentionAt: 1, runtime: { displayStatus: "idle", failure: null }, ...fields,
});

test("serves the board, usage and disk through the plugin's RPC methods", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mission-control-"));
  const kataLog = join(dir, "kata.log");
  const usageCalls: { method: string; input: unknown }[] = [];
  let interactionsFail = false;
  let alphaPending = true;
  let alphaFields: Record<string, unknown> = { status: "active", runtime: { displayStatus: "active", failure: null } };
  let workerFields: Record<string, unknown> | null = null;
  let descendantsFail = false;
  let listFails = false;
  let usageGate: Promise<void> | null = null;
  let usageDown = false;
  const rexLog = join(dir, "rex.log");
  process.env.FAKE_REX_LOG = rexLog;
  delete process.env.FAKE_REX_DOWN;
  const { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example",
      kataEnv: `FAKE_KATA_LOG=${kataLog}; FAKE_KATA_DNS=1; FAKE_KATA_DOWN_FILE=${join(dir, "kata-down")}; FAKE_KATA_SLOW_FILE=${join(dir, "kata-slow")}; FAKE_KATA_PARTIAL_FILE=${join(dir, "kata-partial")}`,
      project: "acme", initiativeLabel: "initiative", excludedLabels: "scratch",
      laneKey: "lane", laneNowValue: "now", laneNextValue: "next", rankKey: "rank",
      stageKey: "stage", appetiteKey: "appetite", hillKey: "hill", hillUphillValue: "uphill", hillDownhillValue: "downhill",
      threadKey: "thread", attentionKey: "attention", attentionValues: "help-wanted", attentionMessageKey: "attention_msg",
      ideaLabel: "idea", triageStageValue: "triage", decayKey: "decay_warned",
      rexExecutable: join(fixtures, "fake-rex.mjs"),
      diskMachines: JSON.stringify([{ label: "Alpha", rexHost: "alpha" }, { label: "Beta", rexHost: "beta" }, { label: "Gamma", rexHost: "gamma" }]),
    },
    sdk: {
      threads: {
        list: async ({ threadIds }: { threadIds?: readonly string[] }) => listFails ? Promise.reject(new Error("bb is down")) : [
          threadRow("thr_alpha", { hasPendingInteraction: alphaPending, ...alphaFields }),
          ...workerFields ? [threadRow("thr_worker", { title: "Alpha worker", parentThreadId: "thr_alpha", ...workerFields })] : [],
        ].filter(row => threadIds?.includes(row.id) ?? true),
        experimental_listDescendants: async ({ threadIds }: { threadIds: readonly string[] }) => {
          if (descendantsFail) throw new Error("bb is busy");
          return { threads: threadIds.map(threadId => ({ threadId, descendantIds: threadId === "thr_alpha" && workerFields ? ["thr_worker"] : [] })) };
        },
        output: async () => ({ output: "Ready to ship?" }),
        interactions: { list: async () => {
          if (interactionsFail) throw new Error("bb is busy");
          return [{ id: "int_1", payload: { kind: "question", questions: [{ question: "Ship on Friday?" }] } }];
        } },
      },
      plugins: {
        experimental_discoverRpc: async () => {
          if (usageDown) throw new Error("usage sources unavailable");
          return [{ pluginId: "provider-one", method: "provider-usage.v1.listResources" }];
        },
        callRpc: async ({ method, input: raw }: { method: string; input?: unknown }) => {
          const input = (raw ?? {}) as { resourceId?: string };
          usageCalls.push({ method, input });
          if (method.endsWith("listResources") && usageGate) await usageGate;
          if (method.endsWith("listResources")) return { resources: [
            { id: "one-alpha", accountKey: "acct-1", providerId: "one", label: "One", scope: { kind: "host", hostName: "Alpha" } },
            { id: "one-beta", accountKey: "acct-1", providerId: "one", label: "One", scope: { kind: "host", hostName: "Beta" } },
            { id: "one-gamma", accountKey: null, providerId: "one", label: "someone@example.com", scope: { kind: "host", hostName: "Gamma" } },
            { id: "one-delta", accountKey: null, providerId: "one", label: "One", scope: { kind: "host", hostName: "Delta" } },
            { id: "one-eta", accountKey: null, providerId: "one", label: "One", scope: { kind: "host", hostName: "Eta" } },
            { id: "one-epsilon", accountKey: null, providerId: "one", label: "One", scope: { kind: "host", hostName: "Epsilon" } },
            { id: "one-theta", accountKey: "acct-1", providerId: "one", label: "One", scope: { kind: "host", hostName: "Theta" } },
            { id: "one-iota", accountKey: "acct-1", providerId: "one", label: "One", scope: { kind: "host", hostName: "Iota" } },
            { id: "one:acct-1:zeta", accountKey: null, providerId: "one", label: "One", scope: { kind: "host", hostId: "host_z" } },
            { id: "two-alpha", accountKey: "acct-2", providerId: "two", label: "Two", scope: { kind: "host", hostId: "host_a", hostName: "Alpha" } },
          ] };
          const failed = (accountEmail: string | null, message: string) => ({ accountKey: null, observedAt: null, usage: { status: "error", plan: null, planLabel: "Pro", message, accountEmail } });
          const ok = (accountKey: string, observedAt: number) => ({ accountKey, observedAt, usage: { status: "ok", plan: null, accountEmail: "someone@example.com", planLabel: "Team",
            windows: [{ kind: "weekly", id: "weekly:someone@example.com", label: "Weekly", usedPercent: observedAt / 100, resetsAt: "2026-01-09T00:00:00Z", model: null, cost: null }] } });
          switch (input.resourceId) {
            case "one-alpha": return ok("acct-1", 2000);
            case "one-gamma": return { accountKey: null, observedAt: null, usage: { status: "unauthenticated", plan: null, accountEmail: "someone@example.com", planLabel: null,
              message: "Sign in again as someone@example.com" } };
            case "one-delta": return failed("other@example.com", "Could not read plan usage");
            case "one-eta": return failed("other@example.com", "Timed out");
            case "one-epsilon": return failed(null, "Could not read plan usage for one-epsilon (account 123e4567-e89b-12d3-a456-426614174000)");
            case "one-theta": return ok("acct-9", 3000);
            case "one-iota": return failed("stranger@example.com", "Signed out");
            case "one:acct-1:zeta": return failed(null, "Could not read plan usage");
            case "two-alpha": return ok("acct-2", 1000);
            default: return ok("acct-1", 1000);
          }
        },
      },
    },
  });
  await bb.storage.kv.set("installation-id", "test0001");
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
    ["kata", "help-wanted", "Choose the rollout date"],
  ]);
  assert.deepEqual(snapshot.requests.map(entry => [entry.source, entry.signal, entry.reason]), [
    ["bb", "waiting for input", "Ship on Friday?"],
  ]);
  assert.deepEqual(alpha!.ready?.map(task => task.ref), ["tools#build"]);
  assert.equal(alpha!.blocked, false);
  await harness.behavior.callRpc("missionSnapshot", null);
  assert.deepEqual(logLines(kataLog).filter(call => call.args[0] === "ready").map(call => call.args), [["ready", "--all", "--json"]]);
  assert.deepEqual(snapshot.counters, { triage: 3, decay: 1 });
  // A decision card needs you apart from Blocked and from the coordinators' waiting tally; the badge counts both.
  assert.deepEqual([snapshot.decisions.map(entry => [entry.ref, entry.initiativeRef, entry.question]), snapshot.summary.needsYou, snapshot.summary.waiting],
    [[["acme#card1", "acme#alpha", "Vendor A or B?"]], 2, 1]);
  assert.equal((await harness.behavior.callRpc("badge", {}) as { count: number }).count, 3);

  // A pending question that cannot be read still shows as waiting, without text that may belong
  // to an earlier question, and the partial board does not replace the last good one.
  const stored = await bb.storage.kv.get<{ value: MissionSnapshot }>("last-snapshot");
  interactionsFail = true;
  const partial = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  interactionsFail = false;
  assert.deepEqual(partial.unavailable, ["coordinators"]);
  assert.deepEqual([partial.now[0]!.coordinator?.status, partial.now[0]!.coordinator?.detail], ["waiting", null]);
  assert.equal((await bb.storage.kv.get<{ value: MissionSnapshot }>("last-snapshot"))?.value.fetchedAt, stored?.value.fetchedAt);
  // A question that arrived since the last good board still shows as waiting, without its text.
  alphaPending = false;
  await harness.behavior.callRpc("missionSnapshot", { refresh: true });
  alphaPending = true;
  interactionsFail = true;
  const asked = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  interactionsFail = false;
  assert.deepEqual([asked.now[0]!.coordinator?.status, asked.now[0]!.coordinator?.detail], ["waiting", null]);

  // An idle coordinator runs while its worker does, and a worker waiting for input is the thread Needs you opens.
  const lastSaved = async () => (await bb.storage.kv.get<{ value: MissionSnapshot }>("last-snapshot"))?.value.fetchedAt;
  const coordinatorOf = (board: MissionSnapshot) => [board.now[0]!.coordinator?.status, board.now[0]!.coordinator?.detail];
  alphaPending = false;
  alphaFields = {};
  workerFields = { status: "active", runtime: { displayStatus: "active", failure: null } };
  const busy = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.deepEqual([coordinatorOf(busy), busy.summary.running, busy.summary.idle], [["running", "1 worker running"], 1, 0]);
  workerFields = { hasPendingInteraction: true };
  const stuck = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.deepEqual(stuck.requests.filter(entry => entry.source === "bb").map(entry => [entry.reason, entry.threadId]),
    [["Worker “Alpha worker” is waiting for your input.", "thr_worker"]]);
  // After a running board, failing worker reads show unknown, never the old state, and do not keep
  // the rest of the board from becoming the last good one.
  workerFields = { status: "active", runtime: { displayStatus: "active", failure: null } };
  await harness.behavior.callRpc("missionSnapshot", { refresh: true });
  descendantsFail = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    const unread = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
    assert.deepEqual([unread.summary.nowThreads?.total, unread.summary.nowThreads?.partial], [1, true]);
    assert.deepEqual([coordinatorOf(unread), unread.summary.running, unread.summary.idle, unread.summary.other, unread.unavailable], [["unknown", null], 0, 0, 1, ["coordinators"]]);
    assert.equal(await lastSaved(), unread.fetchedAt);
  }
  // An inferred question cannot mask missing workers or generate a request.
  alphaFields = { latestAttentionAt: 5 };
  const own = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.deepEqual(coordinatorOf(own), ["unknown", null]);
  descendantsFail = false;
  workerFields = null;
  const hint = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.deepEqual([coordinatorOf(hint), hint.summary.waiting, hint.summary.idle, hint.requests], [["question", "Ready to ship?"], 0, 1, []]);
  alphaFields = {};
  alphaPending = true;

  // With bb unreadable, the last known question counts once, under Waiting and not in Blocked, and
  // expires after two cache periods.
  const known = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.equal(await lastSaved(), known.fetchedAt);
  listFails = true;
  const carried = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.equal(carried.summary.nowThreads, undefined);
  assert.deepEqual([coordinatorOf(carried), carried.summary.waiting, carried.requests.filter(entry => entry.source === "bb").length],
    [["waiting", "Ship on Friday?"], 1, 0]);
  // A board carrying it is cached only until then: a normal read just past the expiry builds anew.
  const clock = Date.now;
  Date.now = () => known.fetchedAt! + 115_000;
  const late = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.deepEqual(coordinatorOf(late), ["waiting", "Ship on Friday?"]);
  Date.now = () => known.fetchedAt! + 125_000;
  const aged = await harness.behavior.callRpc("missionSnapshot", { refresh: false }) as MissionSnapshot;
  Date.now = clock;
  assert.deepEqual([coordinatorOf(aged), aged.summary.waiting, aged.summary.other], [["unknown", null], 0, 1]);
  listFails = false;

  // A last page that says it is incomplete leaves the Now lane cut off, which never becomes the last good board.
  const good = (await bb.storage.kv.get<{ value: MissionSnapshot }>("last-snapshot"))?.value.fetchedAt;
  writeFileSync(join(dir, "kata-partial"), "");
  const cut = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  rmSync(join(dir, "kata-partial"));
  assert.equal(cut.truncated, true);
  assert.equal((await bb.storage.kv.get<{ value: MissionSnapshot }>("last-snapshot"))?.value.fetchedAt, good);

  // The first call timed out while connecting and was retried with the Go resolver, which is kept.
  const calls = logLines(kataLog);
  assert.deepEqual(calls.slice(0, 2).map(call => call.godebug), [null, "netdns=go"]);
  assert.ok(calls.slice(1).every(call => call.godebug === "netdns=go"));
  assert.ok(calls.every(call => ["list", "show", "ready"].includes(call.args[0])));
  // Lists read bounded pages and follow the cursor.
  const nowCalls = calls.filter(call => call.args.includes("lane=now"));
  assert.ok(nowCalls.every(call => call.args.join(" ").includes("--sort created --limit 200")));
  assert.ok(nowCalls.some(call => call.args.includes("--cursor")));

  const usage = await harness.behavior.callRpc("providerUsage", { refresh: true }) as ProviderUsage;
  // One card per account, joined only on an unambiguous identity:
  // - Gamma has no key but the email of exactly one card, so it joins that card.
  // - Delta and Eta share another email: a card of their own, with each machine's diagnostic.
  // - Theta's account read names another key than its listing: a successful reading gets its own card.
  // - Iota is listed under acct-1 but reads another email, Epsilon and the unnamed host name nothing: notices.
  const cards = (value: ProviderUsage) => value.accounts.map(account => [account.label, account.status, account.machines, account.failures.map(failure => failure.machine), account.windows.map(window => window.usedPercent)]);
  assert.deepEqual(cards(usage), [
    ["One", "ok", ["Alpha", "Beta", "Gamma"], ["Gamma"], [20]],
    ["Two", "ok", ["Alpha"], [], [10]],
    ["One · account 2", "ok", ["Theta"], [], [30]],
    ["One · account 3", "error", ["Delta", "Eta"], ["Delta", "Eta"], []],
  ]);
  assert.equal(usage.accounts[0]!.failures[0]!.message, "Sign in again as [email]");
  assert.deepEqual(usage.accounts[3]!.failures.map(failure => failure.message), ["Could not read plan usage", "Timed out"]);
  assert.deepEqual(usage.notices.map(notice => [notice.machine, notice.message]), [
    ["Iota", "Signed out"], ["Epsilon", "Could not read plan usage for [id] (account [id])"], ["unknown machine", "Could not read plan usage"],
  ]);
  // Keys are salted per installation, so none matches a hash of a guessed account key.
  const salt = await bb.storage.kv.get<string>("usage-salt");
  assert.equal(salt?.length, 32);
  const unsalted = createHash("sha256").update("key:one:acct-1").digest("hex").slice(0, 16);
  assert.ok(!usage.accounts.some(account => account.key === unsalted));
  assert.ok(!JSON.stringify(usage).includes("@") && !JSON.stringify(usage).includes("acct-1"));
  assert.ok(usageCalls.filter(call => call.method.endsWith("getResource")).every(call => (call.input as { refresh: boolean }).refresh));
  // usageMachines limits one provider to its listed machines, by name or id, and leaves the others alone.
  await harness.behavior.setSettings({ usageMachines: "one:beta" });
  assert.deepEqual(cards(await harness.behavior.callRpc("providerUsage", { refresh: false }) as ProviderUsage), [
    ["One", "ok", ["Beta"], [], [10]],
    ["Two", "ok", ["Alpha"], [], [10]],
  ]);
  // An entry that matches nothing is reported; one that selects no machine of a provider hides it.
  await harness.behavior.setSettings({ usageMachines: "host_a,nowhere" });
  const selected = await harness.behavior.callRpc("providerUsage", { refresh: false }) as ProviderUsage;
  assert.deepEqual([cards(selected).map(card => card[0]), selected.errors, selected.filteredOut], [["Two"], ['usageMachines: "nowhere" matches no machine'], 9]);
  for (const invalid of ["one:", ":alpha", " , , "]) await assert.rejects(harness.behavior.setSettings({ usageMachines: invalid }));
  // A failed forced read drops the cached reading, so the page's next read fails too instead of
  // showing the old reading as current.
  usageDown = true;
  await assert.rejects(harness.behavior.callRpc("providerUsage", { refresh: true }));
  await assert.rejects(harness.behavior.callRpc("providerUsage", { refresh: false }));
  usageDown = false;

  // A read still running when usageMachines changes answers with the new selection.
  let open!: () => void;
  usageGate = new Promise(resolve => { open = resolve; });
  const racing = harness.behavior.callRpc("providerUsage", { refresh: true }) as Promise<ProviderUsage>;
  await new Promise(resolve => setTimeout(resolve, 20));
  await harness.behavior.setSettings({ usageMachines: "one:alpha" });
  open();
  usageGate = null;
  assert.deepEqual((await racing).accounts.map(account => [account.label, account.machines]), [["One", ["Alpha"]], ["Two", ["Alpha"]]]);
  await harness.behavior.setSettings({ usageMachines: "" });

  // Disk: the first read returns placeholders and collects in the background; a refresh waits.
  const first = await harness.behavior.callRpc("diskUsage", { refresh: false }) as DiskUsage;
  assert.deepEqual(first.machines.map(machine => [machine.label, machine.refreshing]), [["Alpha", true], ["Beta", true], ["Gamma", true]]);
  const disk = await harness.behavior.callRpc("diskUsage", { refresh: true }) as DiskUsage;
  assert.deepEqual(disk.machines.map(machine => [machine.label, machine.status, machine.filesystems.map(fs => [fs.mount, fs.usedPercent])]), [
    ["Alpha", "ok", [["/", 85]]],
    ["Beta", "ok", [["/", 30]]],
    ["Gamma", "unreachable", []],
  ]);
  assert.match(disk.machines[2]!.message ?? "", /no host named "gamma"/);
  process.env.FAKE_REX_DOWN = "beta";
  const degraded = await harness.behavior.callRpc("diskUsage", { refresh: true }) as DiskUsage;
  const betaDisk = degraded.machines[1]!;
  assert.equal(betaDisk.status, "unreachable");
  assert.match(betaDisk.message ?? "", /connection refused/);
  assert.deepEqual(betaDisk.filesystems.map(fs => fs.mount), ["/"]);
  assert.equal(betaDisk.collectedAt, disk.machines[1]!.collectedAt);
  const rexCalls = logLines(rexLog);
  const sessions = rexCalls.filter(call => call.args[0] === "new").map(call => call.args[1]);
  const killed = rexCalls.filter(call => call.args[0] === "kill").map(call => call.args[1]);
  assert.equal(sessions.length, 3);
  assert.ok(sessions.every(name => name.startsWith("bb-mission-control-test0001-") && killed.includes(name)));
  // Only this installation's sessions past the time limit are leftovers.
  assert.ok(killed.includes("bb-mission-control-test0001-rs-aa"));
  assert.ok(!killed.some(name => name === "notes" || name.endsWith("-bb") || name.includes("other001")));
  // Beta was not attempted once rex reported it down.
  assert.equal(rexCalls.filter(call => call.host === "beta" && call.args[0] === "new").length, 1);
  delete process.env.FAKE_REX_DOWN;

  // Changing the rex settings drops cached disk results: the next read collects again.
  await harness.behavior.setSettings({ rexEnv: "FAKE_REX_OTHER=1" });
  const rescoped = await harness.behavior.callRpc("diskUsage", { refresh: false }) as DiskUsage;
  assert.deepEqual(rescoped.machines.map(machine => [machine.filesystems.length, machine.collectedAt, machine.refreshing]),
    [[0, null, true], [0, null, true], [0, null, true]]);

  // A forced read queued behind a running one, with the settings changing in between, never
  // stores the old settings' board: both reads start again with the new settings.
  const lastScope = async () => (await bb.storage.kv.get<{ scope: string }>("last-snapshot"))?.scope;
  const goodScope = await lastScope();
  await harness.behavior.setSettings({ excludedLabels: "scratch,draft" });
  writeFileSync(join(dir, "kata-slow"), "");
  const running = harness.behavior.callRpc("missionSnapshot", { refresh: false });
  const queued = harness.behavior.callRpc("missionSnapshot", { refresh: true });
  await new Promise(resolve => setTimeout(resolve, 150));
  await harness.behavior.setSettings({ excludedLabels: "scratch" });
  rmSync(join(dir, "kata-slow"));
  const raced = await Promise.all([running, queued]) as MissionSnapshot[];
  assert.deepEqual(raced.map(item => item.state), ["ok", "ok"]);
  assert.equal(await lastScope(), goodScope);
  // The queued read never started Kata with the old settings.
  assert.equal(logLines(kataLog).filter(call => call.args.includes("draft")).length, 1);

  // A fresh read (after a reply) never joins a forced read already running: it starts its own
  // Kata reads once that one is done. A plain forced read still joins it.
  const kataCalls = () => logLines(kataLog).length;
  let before = kataCalls();
  await harness.behavior.callRpc("missionSnapshot", { refresh: true });
  const oneRead = kataCalls() - before;
  assert.ok(oneRead > 0);
  writeFileSync(join(dir, "kata-slow"), "");
  before = kataCalls();
  await Promise.all([harness.behavior.callRpc("missionSnapshot", { refresh: true }), harness.behavior.callRpc("missionSnapshot", { refresh: true })]);
  assert.equal(kataCalls() - before, oneRead);
  before = kataCalls();
  await Promise.all([harness.behavior.callRpc("missionSnapshot", { refresh: true }), harness.behavior.callRpc("missionSnapshot", { refresh: true, fresh: true })]);
  assert.equal(kataCalls() - before, 2 * oneRead);
  rmSync(join(dir, "kata-slow"));

  // Kata going down keeps the last good board, marked stale.
  writeFileSync(join(dir, "kata-down"), "");
  const stale = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.equal(stale.state, "stale");
  assert.equal(stale.error?.kind, "daemon_unavailable");
  assert.equal(stale.now.length, 2);
  // Another project never sees that board, not even as the badge's count.
  await harness.behavior.setSettings({ project: "other" });
  const other = await harness.behavior.callRpc("missionSnapshot", { refresh: false }) as MissionSnapshot;
  assert.deepEqual([other.state, other.now.length], ["error", 0]);
  assert.equal((await harness.behavior.callRpc("badge", {}) as { count: number }).count, 0);

  // Once the disk cache expires, a read collects in the background and does not ask the page
  // to read again until that collection finishes.
  await harness.behavior.callRpc("diskUsage", { refresh: true });
  writeFileSync(join(dir, "rex-slow"), "");
  process.env.FAKE_REX_SLOW_FILE = join(dir, "rex-slow");
  const realNow = Date.now;
  Date.now = () => realNow() + 31 * 60_000;
  const invalidations = harness.inspection.experimental_rpcInvalidations.length;
  const expired = await harness.behavior.callRpc("diskUsage", { refresh: false }) as DiskUsage;
  await new Promise(resolve => setTimeout(resolve, 200));
  Date.now = realNow;
  assert.ok(expired.machines.every(machine => machine.refreshing));
  assert.ok(!harness.inspection.experimental_rpcInvalidations.slice(invalidations).some(list => list?.includes("disk")));

  // Unloading during a collection waits until its session is killed.
  const collecting = harness.behavior.callRpc("diskUsage", { refresh: true, machine: "Alpha" }).catch(() => null);
  await new Promise(resolve => setTimeout(resolve, 600));
  await harness.lifecycle.dispose();
  delete process.env.FAKE_REX_SLOW_FILE;
  const lastCalls = logLines(rexLog);
  const lastSession = lastCalls.filter(call => call.args[0] === "new").at(-1)!.args[1];
  assert.ok(lastCalls.some(call => call.args[0] === "kill" && call.args[1] === lastSession));
  await collecting;
});

test("shared coordinator, concurrent input, subtree coverage and strict inactivity age through the board and badge", async t => {
  const now = Date.parse("2026-06-15T12:00:00Z");
  const hour = 3_600_000;
  const cutoff = now - 48 * hour;
  const clock = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = clock; });
  const row = (id: string, parentThreadId = "thr_root", fields = {}) =>
    ({ ...threadRow(id, {}), title: id, updatedAt: cutoff - 1, parentThreadId, ...fields });
  const owner = (id: string, fields = {}) => row(id, "thr_alpha", { title: "PR owner: " + id, ...fields });
  const pending = { hasPendingInteraction: true };
  let failing = false, wait = true, archived = false;
  let missing = "";
  const rows = () => [
    row("thr_alpha", "thr_root", failing ? { status: "error", ...pending } : {}),
    row("thr_old", "thr_root", { updatedAt: cutoff - 2 }), row("thr_boundary", "thr_root", { updatedAt: cutoff }),
    row("thr_new", "thr_root", { updatedAt: cutoff + 1 }),
    row("thr_queued", "thr_root", { status: "pending" }), row("thr_work", "thr_root", { activity: { activeWorkflowCount: 1 } }),
    owner("thr_uncovered", { title: "pr-OWNER: change" }), owner("thr_ready"),
    row("thr_nested", "thr_ready"), row("thr_regular", "thr_alpha"),
    // bb omits the archived parent of this live thread from the descendant list.
    row("thr_orphan", "thr_archived", pending), row("thr_archived", "thr_old", { archivedAt: cutoff }),
    ...archived ? [owner("thr_decision"), row("thr_linked", "thr_decision", { archivedAt: cutoff }),
      row("thr_deep", "thr_nested", { archivedAt: cutoff })] : [owner("thr_linked"), row("thr_deep", "thr_nested")],
    owner("thr_approval", wait ? pending : {}), row("thr_worker", "thr_approval", wait ? pending : {}),
  ];
  const below = (id: string): string[] => rows().filter(item => item.parentThreadId === id).flatMap(item => [item.id, ...below(item.id)]);
  const { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv: "FAKE_SHARED=1",
      project: "acme", laneKey: "lane", laneNowValue: "now", threadKey: "thread", attentionKey: "attention", attentionValues: "help-wanted",
    },
    sdk: { threads: {
      list: async ({ threadIds, archived }) => rows().filter(row => threadIds?.includes(row.id)
        && Boolean(row.archivedAt) === Boolean(archived) && row.id !== missing),
      experimental_listDescendants: async ({ threadIds }) =>
        ({ threads: threadIds.map(threadId => ({ threadId, descendantIds: below(threadId).filter(id => !rows().find(r => r.id === id)?.archivedAt) })) }),
      experimental_listAncestors: async ({ threadIds }) => ({ threads: threadIds.map(threadId => ({
        threadId, ancestorIds: threadId === "thr_linked" ? ["thr_decision", "thr_alpha", "thr_root"] : ["thr_nested", "thr_ready", "thr_alpha", "thr_root"],
      })) }),
      interactions: { list: async () => [{ payload: { question: "Continue?" } }] },
    } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const refresh = () => harness.behavior.callRpc("missionSnapshot", { refresh: true }) as Promise<MissionSnapshot>;
  const first = await refresh();
  assert.deepEqual(first.inactive.map(entry => [entry.threadId, entry.role]), [["thr_old", "coordinator"], ["thr_uncovered", "PR owner"]]);
  assert.deepEqual(first.requests.map(entry => entry.threadId), ["thr_approval", "thr_worker"]);
  assert.deepEqual([first.summary.nowThreads?.total, first.summary.nowThreads?.waiting], [9, 3]);
  assert.deepEqual([first.summary.waiting, first.summary.needsYou, first.summary.blocked], [2, 3, 1]);
  assert.deepEqual(await harness.behavior.callRpc("badge", {}), { count: 4 });
  failing = true;
  const failed = await refresh();
  assert.deepEqual(failed.now.map(item => item.blocked), [true, true]);
  assert.deepEqual(failed.requests.map(entry => entry.threadId), ["thr_approval", "thr_worker"]);
  assert.match(failed.blocked.find(entry => entry.threadId === "thr_alpha")!.reason, /failed.*waiting for input.*Continue/);
  assert.deepEqual(await harness.behavior.callRpc("badge", {}), { count: 5 });
  // Both the decision link and the displayed Ready item now point to archived workers.
  failing = wait = false;
  archived = true;
  const linked = await refresh();
  assert.deepEqual(linked.inactive.map(row => row.threadId).sort(), ["thr_approval", "thr_old", "thr_uncovered"]);
  assert.equal(harness.inspection.sdk.callsTo("threads.experimental_listAncestors").length, 1);
  archived = false;
  // With input resolved, a request without an owner covers the coordinator, never its PR owners.
  await harness.behavior.setSettings({ attentionValues: "needs-human", kataEnv: "FAKE_SHARED=1;FAKE_READY=empty" });
  const human = await refresh();
  assert.equal(human.summary.nowThreads?.waiting, 0);
  assert.deepEqual(human.requests.map(row => row.itemRef), ["acme#request"]);
  assert.deepEqual(human.inactive.map(row => row.threadId).sort(), ["thr_approval", "thr_linked", "thr_old", "thr_ready", "thr_uncovered"]);
  for (missing of ["thr_old", "thr_archived"]) assert.deepEqual((await refresh()).inactive, []);
  missing = "";
  await harness.behavior.setSettings({ inactiveHours: 49 });
  assert.deepEqual((await refresh()).inactive, []);
  for (const mode of ["partial", "error"]) {
    await harness.behavior.setSettings({ inactiveHours: 48, kataEnv: `FAKE_SHARED=1;FAKE_READY=${mode}` });
    const incomplete = await refresh();
    assert.deepEqual([incomplete.unavailable, incomplete.inactive], [["ready"], []]);
    assert.equal(incomplete.now[0]!.readyPartial, mode === "partial");
    assert.equal(incomplete.now[0]!.ready === null, mode === "error");
  }
});

test("Ready exhausting the board deadline preserves a failed coordinator and its badge", async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  t.mock.method(KataClient.prototype, "ready", async (signal: AbortSignal) => {
    await new Promise(resolve => setImmediate(resolve));
    deadline.abort(new DOMException("Timed out", "TimeoutError"));
    signal.throwIfAborted();
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example",
      project: "acme", laneKey: "lane", laneNowValue: "now", threadKey: "thread" },
    sdk: { threads: {
      list: async ({ signal }) => {
        signal?.throwIfAborted();
        return [threadRow("thr_alpha", { status: "error" })];
      },
      experimental_listDescendants: async () => ({ threads: [{ threadId: "thr_alpha", descendantIds: [] }] }),
    } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const board = await harness.behavior.callRpc("missionSnapshot", null) as MissionSnapshot;
  assert.deepEqual([board.unavailable, board.summary.failed, board.summary.blocked], [["ready"], 1, 1]);
  assert.deepEqual(await harness.behavior.callRpc("badge", {}), { count: 1 });
});

test("failed and partial Ready reads preserve newly raised and resolved alerts through reload", async t => {
  let flags: "none" | "open" | "error" = "none";
  let preview: "ok" | "error" | "partial" = "ok";
  const list = KataClient.prototype.list;
  t.mock.method(KataClient.prototype, "list", async function(this: KataClient, filters: ListFilters, signal: AbortSignal) {
    if (filters.meta?.includes("attention=help-wanted")) {
      if (flags === "error") throw new Error("Attention unavailable");
      if (flags === "none") return { issues: [], truncated: false, total: null };
    }
    return list.call(this, filters, signal);
  });
  t.mock.method(KataClient.prototype, "ready", async () => {
    if (preview === "error") throw new Error("Ready unavailable");
    return { issues: [], truncated: preview === "partial", total: null };
  });
  let { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example",
      project: "acme", laneKey: "lane", laneNowValue: "now", attentionKey: "attention", attentionValues: "help-wanted" },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const refresh = () => harness.behavior.callRpc("missionSnapshot", { refresh: true }) as Promise<MissionSnapshot>;
  await refresh();
  for (const raised of [true, false]) {
    flags = raised ? "open" : "none";
    preview = raised ? "error" : "partial";
    assert.deepEqual((await refresh()).unavailable, ["ready"]);
    ({ harness } = await harness.lifecycle.reload(plugin));
    flags = "error";
    preview = "ok";
    const fallback = await refresh();
    assert.deepEqual(fallback.unavailable, ["attention"]);
    assert.deepEqual([fallback.decisions.length, fallback.blocked.length], raised ? [1, 1] : [0, 0]);
    assert.deepEqual(await harness.behavior.callRpc("badge", {}), { count: raised ? 2 : 0 });
  }
});
