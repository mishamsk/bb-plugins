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
import { records, expected, rules } from "bb-initiative-rollup/fixtures/four-deliveries.ts";
import { issueSchema, KataClient, KataError } from "../kata.ts";
import { parseConfig, settingsDescriptors } from "../settings.ts";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const logLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));

const threadRow = (id: string, fields: Record<string, unknown>) => ({
  id, title: "Alpha coordinator", titleFallback: null, status: "idle", archivedAt: null, hasPendingInteraction: false,
  lastReadAt: 1, latestAttentionAt: 1, runtime: { displayStatus: "idle", failure: null }, ...fields,
});

test("serves the board, usage and disk through the plugin's RPC methods", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mission-control-"));
  const kataLog = join(dir, "kata.log");
  const kataEnv = `FAKE_KATA_LOG=${kataLog}; FAKE_KATA_DNS=1; FAKE_KATA_DOWN_FILE=${join(dir, "kata-down")}; FAKE_KATA_SLOW_FILE=${join(dir, "kata-slow")}; FAKE_KATA_PARTIAL_FILE=${join(dir, "kata-partial")}`;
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
      kataEnv,
      initiativeLabel: "initiative", excludedLabels: "scratch",
      laneKey: "lane", laneNowValue: "now", laneNextValue: "next", rankKey: "rank",
      stageKey: "stage", appetiteKey: "appetite", hillKey: "hill", hillUphillValue: "uphill", hillDownhillValue: "downhill",
      threadKey: "thread", attentionKey: "attention", attentionValues: "needs-human,help-wanted", attentionMessageKey: "attention_msg",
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
  assert.deepEqual([alpha!.totals.done, alpha!.totals.deliveries, alpha!.totals.stalled], [1, 2, 1]);
  assert.deepEqual(alpha!.hill, { raw: "uphill", direction: "up" });
  assert.deepEqual(alpha!.coordinator, { threadId: "thr_alpha", title: "Alpha coordinator", status: "waiting", detail: "Ship on Friday?" });
  assert.equal(beta!.coordinator, null);
  assert.deepEqual(snapshot.next.map(item => item.ref), ["tools#gamma"]);
  assert.deepEqual(snapshot.blocked.map(entry => [entry.source, entry.signal, entry.reason]), [
    ["kata", "help-wanted", "Choose the rollout date"],
  ]);
  assert.deepEqual(snapshot.requests.map(entry => [entry.source, entry.signal, entry.reason]), [
    ["bb", "waiting for input", "Ship on Friday?"],
  ]);
  assert.deepEqual(alpha!.ready?.map(task => task.ref), ["tools#build"]);
  assert.equal(alpha!.blocked, false);
  // Ready starts beside the list, so a superseded read has started one too; the next read is
  // served from the cache.
  const readyCalls = () => logLines(kataLog).filter(call => call.args[0] === "ready").map(call => call.args);
  const readsBefore = readyCalls().length;
  await harness.behavior.callRpc("missionSnapshot", null);
  assert.equal(readyCalls().length, readsBefore);
  assert.ok(readyCalls().every(args => args.join(" ") === "ready --all --json"));
  assert.deepEqual(snapshot.counters, { triage: 1, decay: 1 });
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
  assert.ok(cut.now.every(item => item.totals.partial));
  assert.equal(cut.decisions[0].ref, "acme#card1");
  assert.equal((await bb.storage.kv.get<{ value: MissionSnapshot }>("last-snapshot"))?.value.fetchedAt, good);

  // The first calls (the list and Ready, started together) timed out while connecting and were
  // retried with the Go resolver, which is kept.
  const calls = logLines(kataLog);
  const retried = calls.findIndex(call => call.godebug === "netdns=go");
  assert.deepEqual(calls.slice(0, retried).map(call => call.args[0]).sort(), ["list", "ready"]);
  assert.ok(calls.slice(0, retried).every(call => call.godebug === null));
  assert.ok(calls.slice(retried).every(call => call.godebug === "netdns=go"));
  assert.ok(calls.every(call => ["list", "ready"].includes(call.args[0])));
  // Lists read bounded pages and follow the cursor.
  const nowCalls = calls.filter(call => call.args[0] === "list");
  assert.ok(nowCalls.every(call => call.args.includes("--all") && call.args.includes("all")));
  assert.ok(nowCalls.every(call => call.args.join(" ").includes("--sort created --limit 1000")));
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
  await harness.behavior.setSettings({ kataEnv: kataEnv + ";FAKE_DRAFT=1;GODEBUG=netdns=go" });
  writeFileSync(join(dir, "kata-slow"), "");
  const running = harness.behavior.callRpc("missionSnapshot", { refresh: false });
  const queued = harness.behavior.callRpc("missionSnapshot", { refresh: true });
  await new Promise(resolve => setTimeout(resolve, 150));
  await harness.behavior.setSettings({ kataEnv });
  rmSync(join(dir, "kata-slow"));
  const raced = await Promise.all([running, queued]) as MissionSnapshot[];
  assert.deepEqual(raced.map(item => item.state), ["ok", "ok"]);
  assert.equal(await lastScope(), goodScope);
  // The queued read never started Kata with the old settings.
  assert.equal(logLines(kataLog).filter(call => call.draft).length, 1);

  // Concurrent refreshes share one read.
  const kataCalls = () => logLines(kataLog).length;
  let before = kataCalls();
  await harness.behavior.callRpc("missionSnapshot", { refresh: true });
  const oneRead = kataCalls() - before;
  assert.ok(oneRead > 0);
  writeFileSync(join(dir, "kata-slow"), "");
  before = kataCalls();
  await Promise.all([harness.behavior.callRpc("missionSnapshot", { refresh: true }), harness.behavior.callRpc("missionSnapshot", { refresh: true })]);
  assert.equal(kataCalls() - before, oneRead);
  rmSync(join(dir, "kata-slow"));

  // Kata going down keeps the last good board, marked stale.
  writeFileSync(join(dir, "kata-down"), "");
  const stale = await harness.behavior.callRpc("missionSnapshot", { refresh: true }) as MissionSnapshot;
  assert.equal(stale.state, "stale");
  assert.equal(stale.error?.kind, "daemon_unavailable");
  assert.equal(stale.now.length, 2);
  assert.ok([...stale.now, ...stale.next].every(item => item.totals.partial));
  assert.equal(stale.now[0].totals.done, 1);
  // Another credential never sees that board, not even as the badge's count.
  await harness.behavior.setSettings({ kataAuthToken: "other" });
  const other = await harness.behavior.callRpc("missionSnapshot", { refresh: false }) as MissionSnapshot;
  assert.deepEqual([other.state, other.now.length], ["error", 0]);
  assert.deepEqual(await harness.behavior.callRpc("badge", {}), { count: null, failed: true });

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

test("Ready exhausting the board deadline preserves a failed coordinator and its badge", async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  // Ready starts beside the list and outlasts the deadline once the owner threads are read.
  let threadsRead: () => void;
  const threadsStarted = new Promise<void>(resolve => { threadsRead = resolve; });
  t.mock.method(KataClient.prototype, "ready", async (signal: AbortSignal) => {
    await threadsStarted;
    await new Promise(resolve => setImmediate(resolve));
    deadline.abort(new DOMException("Timed out", "TimeoutError"));
    signal.throwIfAborted();
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example",
      laneKey: "lane", laneNowValue: "now", threadKey: "thread" },
    sdk: { threads: {
      list: async ({ signal }) => {
        signal?.throwIfAborted();
        threadsRead();
        return [threadRow("thr_alpha", { status: "error" })];
      },
      experimental_listDescendants: async () => ({ threads: [{ threadId: "thr_alpha", descendantIds: [] }] }),
    } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const board = await harness.behavior.callRpc("missionSnapshot", null) as MissionSnapshot;
  assert.deepEqual([board.unavailable, board.summary.failed, board.summary.blocked], [["ready"], 1, 1]);
  assert.deepEqual(await harness.behavior.callRpc("badge", {}), { count: 1, failed: false });
});

test("Kata found unavailable by Ready, read beside the board's list, never stops the list's next page", async t => {
  const dir = mkdtempSync(join(tmpdir(), "mission-control-"));
  // The first page answers 400 ms late; Ready fails at once.
  writeFileSync(join(dir, "kata-slow"), "");
  const { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example",
      kataEnv: `FAKE_READY=error; FAKE_KATA_SLOW_FILE=${join(dir, "kata-slow")}`, laneKey: "lane", laneNowValue: "now", threadKey: "thread" },
    sdk: { threads: { list: async () => [], experimental_listDescendants: async () => ({ threads: [] }) } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const board = await harness.behavior.callRpc("missionSnapshot", null) as MissionSnapshot;
  assert.deepEqual([board.state, board.truncated, board.now.map(item => item.ref).sort(), board.unavailable.includes("ready")], ["ok", false, ["acme#alpha", "acme#beta"], true]);
});

test("Ready failing to connect even with the fallback never skips or fails the list's retry", async t => {
  // Ready never connects; the list times out once, then reads with the DNS fallback.
  const timedOut = () => new KataError("daemon_unavailable", "kata timed out while connecting", true);
  t.mock.method(KataClient.prototype as unknown as { attempt: (config: unknown, args: string[], fallback: boolean) => Promise<unknown> }, "attempt",
    async (_config: unknown, args: string[], fallback: boolean) => {
      if (args[0] === "ready") throw timedOut();
      if (!fallback) { await new Promise(resolve => setTimeout(resolve, 15)); throw timedOut(); }
      return { kata_api_version: 1, issues: [], complete: true };
    });
  const { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", laneKey: "lane", laneNowValue: "now" },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const board = await harness.behavior.callRpc("missionSnapshot", null) as MissionSnapshot;
  assert.deepEqual([board.state, board.error], ["ok", null]);
});

test("the refresh interval setting has a default and bounds", () => {
  const { default: fallback, experimental_schema: schema } = settingsDescriptors.refreshSeconds;
  assert.equal(parseConfig({}).refreshMs, 300_000);
  assert.equal(parseConfig({ refreshSeconds: 30 }).refreshMs, 30_000);
  assert.equal(fallback, 300);
  assert.deepEqual([14, 15, 3600, 3601, 30.5].map(value => schema.safeParse(value).success), [false, true, true, false, false]);
});

test("a background refresh reads Kata every interval, drops one due while it runs, and logs each", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const issues = [issueSchema.parse({ qualified_id: "acme#work", short_id: "work", labels: ["initiative"], metadata: { lane: "now" } })];
  let gate: Promise<void> | null = null;
  let down = true;
  const list = t.mock.method(KataClient.prototype, "list", async () => {
    await gate;
    if (down) throw new KataError("daemon_unavailable", "no daemon");
    return { issues: [...issues], truncated: false };
  });
  t.mock.method(KataClient.prototype, "ready", async () => ({ issues: [], truncated: false }));
  // The longest cache must not hold the badge back.
  const { bb, harness } = createFakePluginHost({ pluginId: "mission-control", settings: {
    laneKey: "lane", laneNowValue: "now", attentionKey: "attention", attentionValues: "needs-human", cacheSeconds: 3600, refreshSeconds: 30,
  } });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const lines = () => harness.inspection.logEntries.map(entry => entry.message).filter(line => line.startsWith("mission-control refresh "));
  const events = () => lines().map(line => /event=(\w+)/.exec(line)![1] + (/ result=\w+/.exec(line)?.[0] ?? ""));
  const until = async (count: number) => { while (lines().length < count) await new Promise(resolve => setImmediate(resolve)); };
  const badge = () => harness.behavior.callRpc("badge", {});

  // Without the required settings, Kata is never read.
  harness.behavior.runService("refresh");
  await until(2);
  assert.deepEqual([events(), list.mock.callCount()], [["start", "finish result=setup"], 0]);

  // Kata failing before any board was read leaves the count unknown, never 0.
  await harness.behavior.setSettings({ kataServer: "https://kata.example" });
  assert.deepEqual(await badge(), { count: null, failed: false });
  t.mock.timers.tick(30_000);
  await until(4);
  assert.equal(events().at(-1), "finish result=error");
  assert.deepEqual(await badge(), { count: null, failed: true });
  // A settings change, to the Kata connection or not, keeps it unknown until a read succeeds.
  for (const [key, value] of [["cacheSeconds", 1800], ["kataServer", "https://kata-two.example"]] as const) {
    await harness.behavior.setSettings({ [key]: value });
    assert.deepEqual(await badge(), { count: null, failed: true });
  }

  // A slow refresh, joined by a page's read, makes the next one due a logged drop.
  down = false;
  let release = () => {};
  gate = new Promise(resolve => { release = resolve; });
  t.mock.timers.tick(30_000);
  const page = harness.behavior.callRpc("missionSnapshot", { refresh: false });
  t.mock.timers.tick(30_000);
  await until(6);
  release();
  await page;
  await until(7);
  assert.deepEqual(events().slice(4), ["start", "drop", "finish result=ok"]);
  assert.equal(list.mock.callCount(), 2);
  const [start, drop, finish] = lines().slice(4);
  const id = /id=([0-9a-f]{6}-3)$/.exec(start)![1];
  assert.match(drop, new RegExp(`^mission-control refresh event=drop running_id=${id} running_ms=\\d+$`));
  assert.match(finish, new RegExp(`^mission-control refresh event=finish id=${id} ms=\\d+ result=ok$`));
  assert.deepEqual(await badge(), { count: 0, failed: false });

  // The next one reads Kata again, although the board is still cached.
  issues.push(issueSchema.parse({ qualified_id: "acme#ask", short_id: "ask", labels: ["decision"], metadata: { attention: "needs-human" } }));
  const seen = harness.inspection.experimental_rpcInvalidations.length;
  t.mock.timers.tick(30_000);
  await until(9);
  assert.equal(list.mock.callCount(), 3);
  assert.ok(harness.inspection.experimental_rpcInvalidations.slice(seen).some(tags => tags?.includes("badge")));
  assert.deepEqual(await badge(), { count: 1, failed: false });

  // A changed interval applies without a reload.
  await harness.behavior.setSettings({ refreshSeconds: 60 });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30_000);
  assert.equal(lines().length, 9);
  gate = new Promise(() => {});
  t.mock.timers.tick(30_000);
  assert.equal(events().at(-1), "start");

  // Unloading logs the running refresh as aborted and stops the timer.
  await harness.lifecycle.dispose();
  assert.equal(events().at(-1), "finish result=aborted");
  t.mock.timers.tick(120_000);
  assert.equal(lines().length, 11);
});

test("local gaps and incomplete Ready reads preserve newly raised and resolved alerts through reload", async t => {
  let flags: "none" | "open" | "error" = "none";
  let preview: "ok" | "error" | "partial" = "ok";
  t.mock.method(KataClient.prototype, "list", async () => {
    if (flags === "error") throw new Error("Kata unavailable");
    const issues = [
      issueSchema.parse({ qualified_id: "acme#work", short_id: "work", labels: ["initiative"], metadata: { lane: "now" }, child_counts: { total: 1, open: 1 } }),
      issueSchema.parse({ qualified_id: "tools#orphan", short_id: "orphan", parent: { qualified_id: "tools#gone" } }),
    ];
    if (flags === "open") issues.push(issueSchema.parse({ qualified_id: "acme#ask", short_id: "ask", labels: ["decision"], metadata: { attention: "needs-human" } }));
    return { issues, truncated: false, total: null };
  });
  t.mock.method(KataClient.prototype, "ready", async () => {
    if (preview === "error") throw new Error("Ready unavailable");
    return { issues: [], truncated: preview === "partial", total: null };
  });
  let { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example",
      laneKey: "lane", laneNowValue: "now", attentionKey: "attention", attentionValues: "needs-human,help-wanted" },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const refresh = () => harness.behavior.callRpc("missionSnapshot", { refresh: true }) as Promise<MissionSnapshot>;
  await refresh();
  for (const raised of [true, false]) {
    flags = raised ? "open" : "none";
    preview = raised ? "error" : "partial";
    const current = await refresh();
    assert.deepEqual(current.unavailable, ["ready"]);
    assert.ok(current.now[0].totals.partial);
    assert.equal(current.standalone[0].missingParent, "tools#gone");
    ({ harness } = await harness.lifecycle.reload(plugin));
    flags = "error";
    preview = "ok";
    const fallback = await refresh();
    assert.equal(fallback.state, "stale");
    assert.deepEqual([fallback.decisions.length, fallback.blocked.length], raised ? [1, 0] : [0, 0]);
    assert.deepEqual(await harness.behavior.callRpc("badge", {}), { count: raised ? 1 : 0, failed: false });
  }
});

test("the shared four deliveries span two targets and stay open through an answer and creator close", async t => {
  const issues = records.map(record => {
    const link = (peer: { ref: string }) => ({ ...peer, qualified_id: peer.ref });
    return issueSchema.parse({
      ...record, project_name: record.project, qualified_id: record.project + "#" + record.shortId, short_id: record.shortId,
      closed_reason: record.closedReason, parent: record.parent && link(record.parent), blocked_by: record.blockedBy.map(link),
      child_counts: record.childCount && { total: record.childCount, open: record.childCount },
    });
  });
  t.mock.method(KataClient.prototype, "list", async () => ({ issues, truncated: false }));
  t.mock.method(KataClient.prototype, "ready", async () => ({ issues: [], truncated: false }));
  const { bb, harness } = createFakePluginHost({ pluginId: "mission-control", settings: {
    kataServer: "https://kata.example", ...rules, excludedLabels: "", attentionValues: rules.attentionValues.join(","), laneNowValue: "now", laneNextValue: "next",
  } });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const refresh = () => harness.behavior.callRpc("missionSnapshot", { refresh: true }) as Promise<MissionSnapshot>;
  const board = await refresh();
  const [root] = board.now;
  assert.deepEqual(root.totals, expected);
  assert.deepEqual([root.lead, root.assignee], ["thr_lead0001", "lead-agent"]);
  assert.deepEqual(root.deliveries.map(d => [d.project, d.target, d.state, d.thread]), [
    ["home", "docs", "done", "thr_owner001"], ["home", "widgets", "in-progress", "thr_owner002"],
    ["home", "widgets", "waiting", null], ["home", "docs", "ready", null],
  ]);
  assert.deepEqual(root.deliveries[1].members.map(item => [item.kind, item.status]), [["review", "done"], ["fix", "open"]]);
  assert.deepEqual(root.deliveries[2].waitingOn, ["home#d102"]);
  assert.deepEqual([board.summary.needsYou, board.summary.blocked, board.decisions[0].ref], [1, 0, "home#q107"]);
  const decision = issues.find(issue => issue.short_id === "q107")!;
  decision.metadata["decision.answer_id"] = "reply-uid";
  // An outstanding flag cannot resurrect an answered decision.
  const answered = await refresh();
  assert.deepEqual([answered.summary.needsYou, answered.decisions, answered.awaitingCreator.map(item => item.ref)], [0, [], ["home#q107"]]);
  delete decision.metadata["work.attention"];
  assert.deepEqual((await refresh()).now[0].totals, { ...expected, needsYou: 0 });
  decision.status = "closed";
  const handled = await refresh();
  assert.deepEqual(handled.awaitingCreator, []);
  assert.deepEqual(handled.now[0].totals, { ...expected, needsYou: 0 });
});

test("independent Now leads and delivery owners count once regardless of parentage or title", async t => {
  const root = (ref: string, thread: string, lane = "now") => issueSchema.parse({
    qualified_id: ref, short_id: ref.split("#")[1], labels: ["initiative"], metadata: { lane, "bb.thread": thread },
  });
  const url = "https://github.com/example/widgets/pull/";
  const delivery = (id: string, metadata: object) => issueSchema.parse({
    qualified_id: "tools#" + id, project_name: "former", short_id: "old-" + id,
    title: "PR owner: widgets", parent: { qualified_id: "home#same" }, metadata,
  });
  const issues = [
    root("home#same", "lead1"), root("tools#same", "lead2"), root("home#more", "lead1"), root("home#next", "", "next"),
    delivery("build", { "bb.thread": "owner", "work.pr_url": url + "1", "pr.urls": [url + "1", url + "2"] }),
    delivery("docs", {}),
  ];
  t.mock.method(KataClient.prototype, "list", async () => ({ issues, truncated: false }));
  t.mock.method(KataClient.prototype, "ready", async () => ({ issues: [], truncated: false }));
  const cutoff = Date.now() - 48 * 3_600_000;
  const rows = ["lead1", "lead2", "owner", "unrelated"].map(id => threadRow(id, {
    title: id === "unrelated" ? "PR owner: widgets" : id, parentThreadId: null, updatedAt: cutoff - 100,
  }));
  let unread = "";
  const { bb, harness } = createFakePluginHost({
    pluginId: "mission-control",
    settings: { kataServer: "https://kata.example", laneKey: "lane", laneNowValue: "now", laneNextValue: "next",
      threadKey: "bb.thread", attentionKey: "work.attention", attentionValues: "needs-human" },
    sdk: { threads: {
      list: async ({ threadIds }) => rows.filter(row => threadIds?.includes(row.id)),
      experimental_listDescendants: async ({ threadIds }) => ({
        threads: threadIds.filter(id => id !== unread).map(threadId => ({ threadId, descendantIds: [] })),
      }),
    } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const board = await harness.behavior.callRpc("missionSnapshot", {}) as MissionSnapshot;
  assert.deepEqual([board.summary.inFlight, board.summary.idle, board.summary.nowThreads?.total], [3, 2, 3]);
  assert.deepEqual(board.inactive.map(item => [item.threadId, item.role]), [["lead1", "lead"], ["owner", "delivery owner"], ["lead2", "lead"]]);
  assert.deepEqual(board.now[0].deliveries.map(item => item.prs.map(pr => pr.url)), [[url + "1", url + "2"], []]);
  assert.deepEqual(board.now[0].deliveries.map(item => [item.project, item.ref]), [["tools", "tools#build"], ["tools", "tools#docs"]]);
  assert.equal(board.now[0].deliveries[0].activity?.threadId, "owner");
  assert.equal(board.next[0].lead, null);

  const refresh = () => harness.behavior.callRpc("missionSnapshot", { refresh: true }) as Promise<MissionSnapshot>;
  unread = "lead2";
  assert.deepEqual((await refresh()).inactive, []);
  unread = "";
  issues.push(issueSchema.parse({
    qualified_id: "tools#ask", short_id: "ask", parent: { qualified_id: "home#same" }, labels: ["decision"],
    metadata: { "work.attention": "needs-human", "decision.links": [{ kind: "thread", threadId: "lead2" }] },
  }));
  const waiting = await refresh();
  assert.deepEqual(waiting.inactive.map(item => item.threadId), ["owner"]);
  issues.find(issue => issue.qualified_id === "tools#build")!.blocked_by = [{ qualified_id: "tools#docs", status: "open" }];
  assert.deepEqual((await refresh()).inactive, []);
});

