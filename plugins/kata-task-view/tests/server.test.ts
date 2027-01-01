import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { TaskDetail, TaskView, ThreadInitiative, WriteResult } from "../contract.ts";
import { outcomeMessage } from "bb-kata-decision-card/outcome.ts";
import { answerInputOf, replyMode } from "bb-kata-decision-card/store.ts";
import plugin, { timing } from "../server.ts";
import { KataClient, KataError } from "../kata.ts";
import { currentDetail, currentView, currentWriteResult } from "../ui/current.ts";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const logLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[] });

test("serves every tab, an item's detail, and the two writes through the plugin's RPC methods", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kata-task-view-"));
  const kataLog = join(dir, "kata.log");
  const kataEnv = `FAKE_KATA_AUTHOR_FILE=${join(dir, "author")}; FAKE_KATA_TOKEN_FILE=${join(dir, "token")}; FAKE_KATA_SWAP_FILE=${join(dir, "swap")}; FAKE_KATA_STATUS_HOLD_FILE=${join(dir, "status-hold")}; FAKE_KATA_LOG=${kataLog}; FAKE_KATA_STATE=${join(dir, "state.json")}; FAKE_KATA_DOWN_FILE=${join(dir, "kata-down")}; FAKE_KATA_CONFLICT_FILE=${join(dir, "conflict")}; FAKE_KATA_RACE_FILE=${join(dir, "race")}; FAKE_KATA_LOST_FILE=${join(dir, "lost")}; FAKE_KATA_MAYBE_FILE=${join(dir, "maybe")}; FAKE_KATA_SLOW_FILE=${join(dir, "slow")}; FAKE_KATA_CONNECT_FILE=${join(dir, "connect")}; FAKE_KATA_HOLD_FILE=${join(dir, "hold")}; FAKE_KATA_CLOSED_FILE=${join(dir, "closed")}; FAKE_KATA_NEW_PROJECT_FILE=${join(dir, "new-project")}; FAKE_KATA_RECENT_MODE_FILE=${join(dir, "recent-mode")}; FAKE_KATA_WORK_FAIL_FILE=${join(dir, "work-fail")}; FAKE_KATA_PROJECTS_FAIL_FILE=${join(dir, "projects-fail")}; FAKE_KATA_READY_DOWN_FILE=${join(dir, "ready-down")}; FAKE_KATA_LISTED_FILE=${join(dir, "listed")}; FAKE_KATA_WORD=mutation`;
  const host = () => createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv,
      excludedProjects: "plans", excludedLabels: "scratch", initiativeLabel: "initiative",
      laneKey: "lane", initiativeLaneValues: "now,next", stageKey: "stage", rankKey: "rank", threadKey: "thread", targetKey: "target",
      attentionKey: "attention", attentionValues: "needs-human,stuck", attentionMessageKey: "attention_msg", somedayKey: "someday",
      writeActor: "tester",
    },
    sdk: {
      plugins: { experimental_discoverRpc: async () => [{ pluginId: "mission-control", method: "missionSnapshot" }] },
      threads: {
        list: async () => [{ id: "thr_one", title: "Onboarding coordinator", status: "active", archivedAt: null, hasPendingInteraction: false, runtime: { displayStatus: "active" } }],
      },
    },
  });
  const { bb, harness } = host();
  await plugin(bb);
  const view = async (tab: string, extra: Record<string, unknown> = {}) => await harness.behavior.callRpc("view", { tab, ...extra }) as TaskView;

  assert.deepEqual(await harness.behavior.callRpc("links", {}), { missionControl: true });
  const ready = await view("ready");
  assert.equal(ready.state, "ok");
  assert.deepEqual(ready.items.map(item => [item.ref, item.blockedBy.length]), [["acme#a4", 0]]);
  assert.deepEqual(ready.features, { attention: true, someday: true, initiatives: true, writeActor: "tester", attentionKey: "attention", attentionMessageKey: "attention_msg", recentDays: 7, decisionLabel: "decision" });

  const progress = await view("in-progress");
  assert.deepEqual(progress.items.map(item => [item.ref, item.owner, item.initiative]), [
    ["tools#t1", "bo", { ref: "plans#one", title: "Faster onboarding", stage: "build" }], ["acme#a1", "ana", { ref: "plans#one", title: "Faster onboarding", stage: "build" }]]);
  // Owners that are not thread ids are never looked up in bb.
  assert.deepEqual(progress.threadNames, {});

  // Decision cards in the excluded project show only under Decisions; one elsewhere is blocked on you too.
  const blocked = await view("blocked");
  assert.deepEqual(blocked.items.map(item => [item.ref, item.attention, item.attentionMessage, item.blockedBy, item.decision]), [
    ["acme#a1", "needs-human", "Pick the rollout date", [], null],
    ["acme#a2", null, null, [{ ref: "tools#t1", title: "Ship the CLI flag" }], null],
    ["tools#d8", "needs-human", "Which lint rule?", [], "needs-you"],
  ]);
  assert.deepEqual(blocked.counts["in-progress"], { total: 2, someday: 0 });

  // By initiative finds roots in every project, in lane order then rank, with the shared totals:
  // two deliveries done (one closed in tools), two in progress, the flagged delivery and the
  // decision as requests for you. tools#i1 has a child no read returns, so its totals are partial.
  const lead = { threadId: "thr_one", title: "Onboarding coordinator", status: "running" };
  const totals = { deliveries: 0, done: 0, inProgress: 0, waiting: 0, ready: 0, dropped: 0, needsYou: 0, stalled: 0, partial: false };
  const initiatives = await view("initiatives", { closed: true });
  assert.deepEqual(initiatives.initiatives.map(node => [node.item.ref, node.lane, node.stage, node.target, node.lead, node.totals]), [
    ["tools#i1", "now", null, null, lead, { ...totals, partial: true }],
    ["plans#one", "now", "build", "app", lead, { ...totals, deliveries: 4, done: 2, inProgress: 2, needsYou: 2 }],
    ["plans#two", "next", null, null, null, totals],
  ]);
  // Thread names come from bb, for the threads it returns with a name; the page shows any other by its id.
  assert.deepEqual(initiatives.threadNames, { thr_one: "Onboarding coordinator" });
  // Rows under the delivery they belong to; the decisions sit in the excluded project, so only the totals count them.
  assert.deepEqual(initiatives.initiatives[1]!.deliveries.map(delivery => [delivery.item.ref, delivery.state, delivery.members.map(item => item.ref)]),
    [["tools#t1", "in-progress", []], ["acme#a1", "in-progress", ["acme#a2"]], ["tools#late", "done", []], ["acme#c1", "done", []]]);
  assert.deepEqual([initiatives.initiatives[1]!.members, initiatives.complete, initiatives.warnings], [[], true, []]);
  // Without the closed toggle, closed deliveries leave the rows but not the totals.
  const openOnly = await view("initiatives");
  assert.deepEqual([openOnly.initiatives[1]!.deliveries.map(delivery => delivery.item.ref), openOnly.initiatives[1]!.totals.done], [["tools#t1", "acme#a1"], 2]);
  // A project that cannot be read makes every total partial, never zero.
  writeFileSync(join(dir, "work-fail"), "acme");
  const noAcme = await view("initiatives", { refresh: true });
  rmSync(join(dir, "work-fail"));
  assert.deepEqual([noAcme.complete, noAcme.incomplete, noAcme.warnings], [false, ["initiatives"], ["Kata could not read acme, so every initiative's totals are partial."]]);
  assert.deepEqual(noAcme.initiatives.map(node => [node.totals.partial, node.totals.deliveries]), [[true, 0], [true, 2], [true, 0]]);
  // So does an older copy of the project list, used when Kata cannot list its projects.
  writeFileSync(join(dir, "projects-fail"), "");
  const oldList = await view("initiatives", { refresh: true });
  rmSync(join(dir, "projects-fail"));
  assert.deepEqual([oldList.state, oldList.complete, oldList.initiatives.map(node => node.totals.partial), oldList.warnings],
    ["stale", false, [true, true, true], ["Kata's project list could not be read, so an older copy was used and every initiative's totals are partial."]]);
  await view("initiatives", { refresh: true });

  // All tasks: every task shown, open by default, from the same read of every issue. The plans
  // project is excluded, so its tickets are not rows, but plans#one still holds work shown here.
  const allOpen = await view("all");
  assert.deepEqual(allOpen.items.map(item => item.ref).sort(), ["acme#a1", "acme#a2", "acme#a3", "acme#a4", "tools#d8", "tools#i1", "tools#t1"]);
  assert.deepEqual([allOpen.state, allOpen.complete, allOpen.initiatives, allOpen.facets?.projects, allOpen.facets?.owners, allOpen.facets?.threads, allOpen.facets?.lanes],
    ["ok", true, [], ["acme", "tools"], ["ana", "bo"], ["thr_dev", "thr_one"], ["now"]]);
  assert.deepEqual(allOpen.facets?.initiatives.map(each => [each.ref, each.title]), [["plans#two", "Billing cleanup"], ["plans#one", "Faster onboarding"], ["tools#i1", "Ship the plugin"]]);
  // The owners and threads the filters offer are named too.
  assert.deepEqual(allOpen.threadNames, { thr_one: "Onboarding coordinator" });
  // Mission control's Tasks link: one initiative, as its tree with the lead and totals By initiative showed, and its tasks.
  const onboarding = await view("all", { filters: { initiative: ["plans#one"], status: "all" } });
  assert.deepEqual(onboarding.items.map(item => item.ref), ["tools#t1", "acme#a1", "acme#a2", "tools#late", "acme#c1"]);
  assert.deepEqual(onboarding.initiatives.map(node => [node.item.ref, node.lane, node.lead, node.totals.deliveries, node.deliveries.map(delivery => [delivery.item.ref, delivery.members.map(item => item.ref)])]), [
    ["plans#one", "now", lead, 4, [["tools#t1", []], ["acme#a1", ["acme#a2"]], ["tools#late", []], ["acme#c1", []]]],
  ]);
  // Filters combine, in the list and in the tree; Ready is Kata's ready list.
  const flagged = await view("all", { filters: { initiative: ["plans#one"], label: ["backend"], attention: ["*"] } });
  assert.deepEqual([flagged.items.map(item => item.ref), flagged.initiatives[0]!.deliveries.map(delivery => [delivery.item.ref, delivery.members.length])], [["acme#a1"], [["acme#a1", 0]]]);
  assert.deepEqual((await view("all", { filters: { state: "ready" } })).items.map(item => item.ref), ["acme#a4"]);
  // Regression: Kata found unavailable by the Ready read, beside All tasks' read, never stops that
  // read: only Ready falls back to its older copy.
  writeFileSync(join(dir, "ready-down"), "");
  const readyDown = await view("all", { refresh: true, filters: { state: "ready" } });
  rmSync(join(dir, "ready-down"));
  assert.deepEqual([readyDown.incomplete, readyDown.items.map(item => item.ref)], [["ready"], ["acme#a4"]]);
  assert.equal(currentView(onboarding), onboarding);

  // Recent dates each close by the item or its close event, never by its last update, and reads
  // every page of closed items: the import closed yesterday sits below 1,000 older closes, and the
  // reimported close on two pages is listed once. A close event in the window names the item that
  // closed behind kata's cursor while the pages were read, which is then read on its own.
  const recent = await view("recent");
  assert.deepEqual(recent.items.map(item => item.ref), ["tools#late", "acme#c2", "tools#dup", "acme#c1", "tools#imp"]);
  assert.deepEqual(recent.items[3]!.close, { reason: "done", message: "Shipped behind a flag.", evidence: ["commit", "test"], actor: "ana", at: recent.items[3]!.close!.at });
  // Only the items without a usable close time, and the logged close that could not be read,
  // make it incomplete: the 1,250 old closes do not, nor does the logged close of a deleted item.
  const recentWarnings = [
    "2 closed items have no usable close time in Kata, so Recent leaves them out.",
    "Kata logged a recent close for tools#broken, but that item could not be read, so Recent may miss it.",
  ];
  assert.deepEqual(recent.warnings, recentWarnings);
  assert.deepEqual([recent.complete, recent.incomplete], [false, ["recent"]]);
  // Exactly 2,000 closed items in a project is the whole list; past that, it counts as cut off.
  writeFileSync(join(dir, "closed"), "2000");
  assert.deepEqual((await view("recent", { refresh: true })).warnings, recentWarnings);
  writeFileSync(join(dir, "closed"), "2001");
  assert.deepEqual((await view("recent", { refresh: true })).warnings, [...recentWarnings, "Kata cut a list off at its row limit; some items may be missing."]);
  rmSync(join(dir, "closed"));
  // The project list is read again with Recent once a cache period old, so a new project's close
  // shows up without a refresh.
  writeFileSync(join(dir, "new-project"), "");
  const wallNow = Date.now;
  Date.now = () => wallNow() + 61_000;
  try {
    assert.ok((await view("recent")).items.some(item => item.ref === "extra#n1"));
  } finally {
    Date.now = wallNow;
  }
  rmSync(join(dir, "new-project"));
  // Without a project's close log, Recent is incomplete.
  writeFileSync(join(dir, "recent-mode"), "audit-fail");
  const noLog = await view("recent", { refresh: true });
  assert.deepEqual([noLog.complete, noLog.incomplete, noLog.warnings], [false, ["recent"], ["Close details could not be read for acme, tools."]]);
  // A logged close whose parent Kata does not say still counts in Recent.
  writeFileSync(join(dir, "recent-mode"), "no-links");
  assert.deepEqual([(await view("recent", { refresh: true })).complete, (await view("recent")).warnings], [true, []]);
  rmSync(join(dir, "recent-mode"));

  const detail = await harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail;
  assert.deepEqual([detail.item?.parent, detail.body, detail.comments.map(comment => comment.body)],
    [{ ref: "plans#one", title: "Faster onboarding" }, "Decide **when** to roll out.", ["Friday works for me."]]);
  assert.deepEqual(detail.links.map(link => [link.type, link.direction, link.ref]), [["parent", "out", "plans#one"], ["parent", "in", "acme#a2"]]);
  assert.deepEqual(detail.activity, [{ actor: "ana", actions: ["commented", "assigned:ana"] }]);

  // The page renders a read only when it has this build's shape. bb caches reads across plugin
  // updates, and By initiative crashed on a cached view from before `incomplete` existed.
  for (const read of [initiatives, recent, noLog, noAcme]) assert.equal(currentView(read), read);
  assert.equal(currentDetail(detail), detail);
  const { incomplete: _incomplete, complete: _complete, ...olderView } = initiatives;
  assert.equal(currentView(olderView as TaskView), undefined);
  const { writer: _writer, writesOff: _writesOff, ...olderDetail } = detail;
  assert.equal(currentDetail(olderDetail as TaskDetail), undefined);

  // Comment, then Resolve with what the page showed. A comment leaves the revision as it was, so
  // the revision shown guards the first clear and the revision that clear returns guards the second.
  // Writes send back the writer of the detail read they act on (scope, actor, attention key);
  // Kata's key comes from the scope.
  assert.deepEqual(detail.writer && { ...detail.writer, scope: typeof detail.writer.scope },
    { scope: "string", actor: "tester", actorFrom: "setting", attentionKey: "attention", attentionMessageKey: "attention_msg", issue: "start" });
  const writerOf = async (ref = "acme#a1") => (await harness.behavior.callRpc("detail", { ref }) as TaskDetail).writer;
  const scopeOf = async (ref = "acme#a1") => (await writerOf(ref))?.scope;
  let scope = detail.writer!.scope;
  const key = (requestId: string, under = scope) => `bb-ktv-${createHash("sha256").update(`${under}:${requestId}`).digest("hex").slice(0, 40)}`;
  const call = async (method: string, input: Record<string, unknown>) =>
    await harness.behavior.callRpc(method, { scope, actor: "tester", attentionKey: "attention", ...input }) as WriteResult;
  assert.equal((await call("comment", { ref: "acme#a1", body: "Friday it is.", requestId: "req-0001" })).status, "ok");
  const shown = (await harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail).item!;
  assert.deepEqual([shown.revision, shown.attention], [7, "needs-human"]);
  const resolved = await call("resolve", { ref: "acme#a1", body: "Done.", requestId: "req-0002", revision: 7, attention: "needs-human", message: "Pick the rollout date" });
  assert.deepEqual([resolved.status, resolved.posted, resolved.fresh], ["ok", "yes", { revision: 9, attention: null, attentionMessage: null }]);
  const isWrite = (args: string[]) => args[0] === "comment" || args.slice(0, 2).join(" ") === "meta unset";
  assert.deepEqual(logLines(kataLog).map(entry => entry.args).filter(isWrite), [
    ["comment", "acme#a1", "--body=Friday it is.", "--as=tester", "--idempotency-key", key("req-0001"), "--json"],
    ["comment", "acme#a1", "--body=Done.", "--as=tester", "--idempotency-key", key("req-0002"), "--json"],
    ["meta", "unset", "acme#a1", "attention", "--if-match", "7", "--if-value=needs-human", "--as=tester", "--json"],
    ["meta", "unset", "acme#a1", "attention_msg", "--if-match", "8", "--if-value=Pick the rollout date", "--as=tester", "--json"],
  ]);
  assert.equal((await view("blocked")).items.some(item => item.ref === "acme#a1"), false);
  const state = () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as { revision: number; metadata: Record<string, string> };
  const flag = (revision: number) => writeFileSync(join(dir, "state.json"), JSON.stringify({ revision, metadata: { attention: "stuck", attention_msg: "Waiting on access" } }));
  const writesSince = (count: number) => logLines(kataLog).slice(count).filter(entry => isWrite(entry.args)).map(entry => entry.args.slice(0, 4).join(" "));
  const resolve = (revision: number, requestId: string) => call("resolve", { ref: "acme#a1", body: "Done.", requestId, revision, attention: "stuck", message: "Waiting on access" });

  // Two forced reads share a show while activity is pending. A replacement question with
  // the same flag must still stop Resolve inside the write queue.
  const question = (revision: number, message: string) => writeFileSync(join(dir, "state.json"),
    JSON.stringify({ revision, metadata: { attention: "needs-human", attention_msg: message } }));
  question(7, "Ship to staging?");
  const start = logLines(kataLog).length;
  const hold = join(dir, "state.json.digest-hold");
  writeFileSync(hold, "");
  const refresh = () => harness.behavior.callRpc("detail", { ref: "acme#a1", refresh: true }) as Promise<TaskDetail>;
  const pendingReads = Promise.all([refresh(), refresh()]);
  try {
    const until = Date.now() + 5000;
    while (!logLines(kataLog).slice(start).some(entry => entry.args[0] === "digest")) {
      assert.ok(Date.now() < until, "detail did not reach activity lookup");
      await delay(10);
    }
  } finally { rmSync(hold); }
  const [initialRead, joined] = await pendingReads;
  question(8, "Ship to production?");
  assert.deepEqual([initialRead.item?.revision, joined.item?.revision], [7, 7]);
  assert.equal(logLines(kataLog).slice(start).filter(entry => entry.args[0] === "show").length, 1);
  const reviewed = { ref: "acme#a1", body: "Yes", requestId: "req-guard", revision: joined.item!.revision, attention: joined.item!.attention, message: joined.item!.attentionMessage };
  for (const input of [reviewed, { ...reviewed, revision: 8 }, { ...reviewed, message: "Ship to production?" },
    { ...reviewed, revision: 8, attention: "stuck", message: "Ship to production?" }]) {
    const result = await call("resolve", input);
    assert.deepEqual([result.status, result.step, result.posted, result.fresh?.revision], ["conflict", "preflight", "no", 8]);
  }
  assert.deepEqual(writesSince(start), []);

  // A revision other than the one shown writes nothing; a conflict on clearing stops before the message.
  flag(20);
  let before = logLines(kataLog).length;
  const changed = await resolve(19, "req-0003");
  assert.deepEqual([changed.status, changed.step, changed.posted, changed.fresh?.revision], ["conflict", "preflight", "no", 20]);
  assert.deepEqual(writesSince(before), []);
  writeFileSync(join(dir, "conflict"), "");
  const partial = await resolve(20, "req-0004");
  rmSync(join(dir, "conflict"));
  assert.deepEqual([partial.status, partial.step, partial.posted, partial.message],
    ["partial", "attention", "yes", "Comment posted; attention not cleared; message not cleared (the item changed)."]);
  assert.deepEqual(writesSince(before), ["comment acme#a1 --body=Done. --as=tester", "meta unset acme#a1 attention"]);

  // Regression: a new message posted while the comment posts is never cleared with the old flag.
  flag(30);
  writeFileSync(join(dir, "race"), "Also pick the region");
  before = logLines(kataLog).length;
  const raced = await resolve(30, "req-0005");
  rmSync(join(dir, "race"));
  assert.deepEqual([raced.status, raced.step, raced.posted], ["partial", "attention", "yes"]);
  assert.deepEqual(writesSince(before), ["comment acme#a1 --body=Done. --as=tester", "meta unset acme#a1 attention"]);
  assert.deepEqual(state().metadata, { attention: "stuck", attention_msg: "Also pick the region" });

  // Regression: a clear whose answer is lost is reported as unknown, with every step named.
  flag(40);
  writeFileSync(join(dir, "lost"), "");
  before = logLines(kataLog).length;
  const lost = await resolve(40, "req-0006");
  rmSync(join(dir, "lost"));
  assert.deepEqual([lost.status, lost.step, lost.posted, lost.message], ["unknown", "attention", "yes",
    "Comment posted; whether the attention was cleared is not known; message not cleared. Reload to check."]);
  assert.deepEqual(writesSince(before), ["comment acme#a1 --body=Done. --as=tester", "meta unset acme#a1 attention"]);

  // Regression: when Kata's diagnostic says the mutation may have landed, the outcome stays
  // unknown and the connect-timeout retry does not run, even though a kataEnv value ("mutation")
  // is redacted from the diagnostic: the outcome is read before redaction.
  flag(60);
  writeFileSync(join(dir, "maybe"), "");
  before = logLines(kataLog).length;
  const maybe = await resolve(60, "req-0007");
  rmSync(join(dir, "maybe"));
  assert.deepEqual([maybe.status, maybe.step, maybe.posted], ["unknown", "attention", "yes"]);
  assert.deepEqual(writesSince(before), ["comment acme#a1 --body=Done. --as=tester", "meta unset acme#a1 attention"]);

  // Regression: the guards send Kata's raw values; trimming is only for display and comparison.
  writeFileSync(join(dir, "state.json"), JSON.stringify({ revision: 70, metadata: { attention: "stuck", attention_msg: "Waiting on access  " } }));
  before = logLines(kataLog).length;
  assert.equal((await resolve(70, "req-0008")).status, "ok");
  assert.deepEqual(logLines(kataLog).slice(before).map(entry => entry.args).filter(isWrite).at(-1),
    ["meta", "unset", "acme#a1", "attention_msg", "--if-match", "71", "--if-value=Waiting on access  ", "--as=tester", "--json"]);

  // Regression: other text under a key Kata already holds is reported as such, not as a change.
  flag(80);
  assert.equal((await call("comment", { ref: "acme#a1", body: "First.", requestId: "req-0009" })).status, "ok");
  const mismatch = await call("comment", { ref: "acme#a1", body: "Second.", requestId: "req-0009" });
  assert.deepEqual([mismatch.status, mismatch.posted, mismatch.reconcile], ["error", "no", "mismatch"]);
  assert.equal((await call("comment", { ref: "acme#a1", body: "First.", requestId: "req-0009" })).status, "ok");

  // Regression: a message of only spaces is still cleared, with its raw value as the guard.
  writeFileSync(join(dir, "state.json"), JSON.stringify({ revision: 75, metadata: { attention: "stuck", attention_msg: "   " } }));
  before = logLines(kataLog).length;
  const blank = await call("resolve", { ref: "acme#a1", body: "Done.", requestId: "req-0016", revision: 75, attention: "stuck", message: null });
  assert.deepEqual([blank.status, state().metadata], ["ok", {}]);
  assert.deepEqual(logLines(kataLog).slice(before).map(entry => entry.args).filter(isWrite).at(-1),
    ["meta", "unset", "acme#a1", "attention_msg", "--if-match", "76", "--if-value=   ", "--as=tester", "--json"]);

  // Regression: a scope three days old is refused before kata launches, as Kata may forget a key
  // after seven; the detail then says the scope expired.
  flag(85);
  const realNow = Date.now;
  Date.now = () => realNow() + 3 * 86_400_000;
  try {
    before = logLines(kataLog).length;
    const old = await call("comment", { ref: "acme#a1", body: "Old.", requestId: "req-old1" });
    assert.deepEqual([old.status, old.posted], ["error", "no"]);
    assert.deepEqual(writesSince(before), []);
    const renewed = (await writerOf())!;
    assert.deepEqual([renewed.issue, renewed.scope !== scope], ["expired", true]);
    scope = renewed.scope;
  } finally {
    Date.now = realNow;
  }

  // Regression: a detail fresher than the list shows, and the write acts on, the detail's actor;
  // a write that sends the list's actor writes nothing.
  const listed = await view("blocked");
  await harness.behavior.setSettings({ writeActor: "bob" });
  const fresher = (await writerOf())!;
  assert.deepEqual([listed.features.writeActor, fresher.actor, fresher.attentionKey], ["tester", "bob", "attention"]);
  before = logLines(kataLog).length;
  const asListed = await call("comment", { ref: "acme#a1", body: "As listed.", requestId: "req-0017", scope: fresher.scope });
  assert.deepEqual([asListed.status, asListed.posted, writesSince(before)], ["error", "no", []]);
  const asShown = await call("comment", { ref: "acme#a1", body: "As shown.", requestId: "req-0018", scope: fresher.scope, actor: fresher.actor });
  assert.deepEqual([asShown.status, writesSince(before)], ["ok", ["comment acme#a1 --body=As shown. --as=bob"]]);
  assert.equal(logLines(kataLog).at(-1)!.args[3], "--as=bob");
  await harness.behavior.setSettings({ writeActor: "tester" });
  scope = (await scopeOf())!;

  // Regression: a Kata token with an identity records writes as that actor, whatever --as says.
  // With another writeActor, writes are off and say why; without writeActor the page stays
  // read-only; with the same one, it writes.
  await harness.behavior.setSettings({ kataEnv: `${kataEnv}; FAKE_KATA_TOKEN_ACTOR=bob`, writeActor: "alice" });
  const conflicting = await harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail;
  assert.equal(conflicting.writer, null);
  assert.match(conflicting.writesOff!, /writeActor is alice, but Kata records writes with this token as bob/);
  before = logLines(kataLog).length;
  const refused = await call("comment", { ref: "acme#a1", body: "As alice.", requestId: "req-0020", scope: scope, actor: "alice" });
  assert.deepEqual([refused.status, refused.posted, writesSince(before)], ["error", "no", []]);
  await harness.behavior.setSettings({ writeActor: null });
  const unset = await harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail;
  assert.deepEqual([unset.writer, unset.writesOff], [null, null]);
  await harness.behavior.setSettings({ writeActor: "bob" });
  const token = (await writerOf())!;
  assert.deepEqual([token.actor, token.actorFrom], ["bob", "token"]);
  const asToken = await call("comment", { ref: "acme#a1", body: "As bob.", requestId: "req-0021", scope: token.scope, actor: "bob" });
  assert.deepEqual([asToken.status, asToken.message, asToken.wroteAs], ["ok", "Comment posted as bob.", undefined]);
  assert.equal(logLines(kataLog).at(-1)!.args[3], "--as=bob");

  // Regression: when Kata records a write as someone other than shown, the result says so, and
  // Resolve stops before clearing anything.
  writeFileSync(join(dir, "author"), "carol");
  const other = await call("comment", { ref: "acme#a1", body: "Who am I.", requestId: "req-0022", scope: token.scope, actor: "bob" });
  assert.deepEqual([other.status, other.posted, other.wroteAs, other.message], ["ok", "yes", "carol",
    "Comment posted as carol, not as bob as shown. Kata records writes with this token as carol; check the Kata token and writeActor."]);
  flag(90);
  before = logLines(kataLog).length;
  const otherResolve = await call("resolve", { ref: "acme#a1", body: "Done.", requestId: "req-0023", scope: token.scope, actor: "bob", revision: 90, attention: "stuck", message: "Waiting on access" });
  rmSync(join(dir, "author"));
  assert.deepEqual([otherResolve.status, otherResolve.step, otherResolve.wroteAs, writesSince(before)], ["partial", "attention", "carol", ["comment acme#a1 --body=Done. --as=bob"]]);
  assert.match(otherResolve.message, /^Comment posted as carol, not as bob as shown; attention not cleared; message not cleared\./);

  // Regression: kata rereads its token file on every run. Swapped after the comment, the check
  // before the first clear sees the new identity, so nothing is cleared.
  writeFileSync(join(dir, "token"), "bob");
  writeFileSync(join(dir, "swap"), "carol");
  flag(95);
  before = logLines(kataLog).length;
  const swapped = await call("resolve", { ref: "acme#a1", body: "Done.", requestId: "req-0024", scope: token.scope, actor: "bob", revision: 95, attention: "stuck", message: "Waiting on access" });
  assert.deepEqual([swapped.status, swapped.step, swapped.posted, writesSince(before), state().metadata],
    ["partial", "attention", "yes", ["comment acme#a1 --body=Done. --as=bob"], { attention: "stuck", attention_msg: "Waiting on access" }]);
  assert.equal(swapped.message, "Comment posted; attention not cleared; message not cleared (the Kata token now acts as carol, not as bob as shown).");
  // The refusal drops the identity the page knew, so the next read shows writes off.
  assert.match((await harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail).writesOff!, /writeActor is bob, but Kata records writes with this token as carol/);

  // Regression: a token identity reported without its actor turns writes off.
  writeFileSync(join(dir, "token"), "");
  const noActor = await harness.behavior.callRpc("detail", { ref: "acme#a1", refresh: true }) as TaskDetail;
  assert.equal(noActor.writer, null);
  assert.match(noActor.writesOff!, /Kata did not say which actor/);

  // Regression: a full-name actor, as Kata allows, is passed to kata as one argument.
  writeFileSync(join(dir, "token"), "Alice Smith");
  await harness.behavior.setSettings({ writeActor: "Alice Smith" });
  const fullName = (await writerOf())!;
  const asFullName = await call("comment", { ref: "acme#a1", body: "Hello.", requestId: "req-0025", scope: fullName.scope, actor: "Alice Smith" });
  assert.deepEqual([asFullName.status, asFullName.message], ["ok", "Comment posted as Alice Smith."]);
  assert.equal(logLines(kataLog).at(-1)!.args[3], "--as=Alice Smith");
  // Regression: so is one starting with "-", as Kata allows, joined to --as so it is never a flag.
  writeFileSync(join(dir, "token"), "-alice");
  await harness.behavior.setSettings({ writeActor: "-alice" });
  const dashed = (await writerOf())!;
  const asDashed = await call("comment", { ref: "acme#a1", body: "Hi.", requestId: "req-0027", scope: dashed.scope, actor: "-alice" });
  assert.deepEqual([asDashed.status, asDashed.message, logLines(kataLog).at(-1)!.args[3]], ["ok", "Comment posted as -alice.", "--as=-alice"]);
  rmSync(join(dir, "token"));
  await harness.behavior.setSettings({ kataEnv, writeActor: "tester" });
  scope = (await scopeOf())!;

  // Regression: a settings save while the status check before a write is pending stops the
  // write: the scope is checked again after kata status answers, right before the launch.
  flag(97);
  await writerOf();
  writeFileSync(join(dir, "status-hold"), "");
  before = logLines(kataLog).length;
  const pending = call("comment", { ref: "acme#a1", body: "Pending.", requestId: "req-0026" });
  const statusAfterMeta = () => logLines(kataLog).slice(before).some((entry, index, all) => entry.args[0] === "status" && all.slice(0, index).some(earlier => earlier.args[0] === "meta"));
  while (!statusAfterMeta()) await delay(10);
  await harness.behavior.setSettings({ writeActor: "bob" });
  rmSync(join(dir, "status-hold"));
  const stopped = await pending;
  assert.deepEqual([stopped.status, stopped.posted, writesSince(before)], ["error", "no", []]);
  await harness.behavior.setSettings({ writeActor: "tester" });
  scope = (await scopeOf())!;

  // Regression: a display setting changed while a write waits in kata's queue does not stop it.
  writeFileSync(join(dir, "slow"), "");
  before = logLines(kataLog).length;
  const reading = view("ready", { refresh: true }).catch(() => null);
  while (!logLines(kataLog).slice(before).some(entry => entry.args[0] === "ready")) await delay(10);
  const waiting = call("comment", { ref: "acme#a1", body: "Still sent.", requestId: "req-0019" });
  await delay(100);
  await harness.behavior.setSettings({ recentDays: 10 });
  rmSync(join(dir, "slow"));
  assert.equal((await waiting).status, "ok");
  await reading;
  await harness.behavior.setSettings({ recentDays: 7 });
  assert.equal(await scopeOf(), scope);

  // Regression: writes queued while the settings change to another target write nothing: the
  // one waiting in kata's queue is stopped at launch, the one behind it never starts there.
  writeFileSync(join(dir, "slow"), "");
  before = logLines(kataLog).length;
  const blocking = view("ready", { refresh: true }).catch(() => null);
  while (!logLines(kataLog).slice(before).some(entry => entry.args[0] === "ready")) await delay(10);
  const first = call("comment", { ref: "acme#a1", body: "As tester.", requestId: "req-0012" });
  const second = call("comment", { ref: "acme#a1", body: "Also as tester.", requestId: "req-0013" });
  await delay(100);
  await harness.behavior.setSettings({ writeActor: "bob" });
  rmSync(join(dir, "slow"));
  assert.deepEqual((await Promise.all([first, second])).map(result => [result.status, result.posted]), [["error", "no"], ["error", "no"]]);
  await blocking;
  assert.equal(logLines(kataLog).slice(before).some(entry => entry.args.includes("bob") || entry.args.includes("--body=As tester.") || entry.args.includes("--body=Also as tester.")), false);
  await harness.behavior.setSettings({ writeActor: "tester" });
  scope = (await scopeOf())!;

  // The scope survives a display setting, but not a change of where writes land.
  await harness.behavior.setSettings({ recentDays: 14 });
  assert.equal(await scopeOf(), scope);
  await harness.behavior.setSettings({ kataServer: "https://kata.other.example" });
  await harness.behavior.setSettings({ kataServer: "https://kata.example", recentDays: 7 });
  assert.notEqual(await scopeOf(), scope);

  // Regression: a stale detail's scope paired with a newer read writes nothing.
  flag(88);
  const staleScope = scope;
  scope = (await scopeOf())!;
  before = logLines(kataLog).length;
  const mixed = await call("resolve", { ref: "acme#a1", body: "Done.", requestId: "req-0014", scope: staleScope, revision: 88, attention: "stuck", message: "Waiting on access" });
  assert.deepEqual([mixed.status, mixed.posted, writesSince(before)], ["error", "no", []]);

  // The same request id under a new scope is a new comment, under a different Kata key.
  assert.equal((await call("comment", { ref: "acme#a1", body: "Again.", requestId: "req-0001" })).status, "ok");
  assert.deepEqual(logLines(kataLog).at(-1)!.args.slice(-2), [key("req-0001"), "--json"]);
  assert.notEqual(key("req-0001"), key("req-0001", staleScope));

  // Regression: a write queued behind a slow read does not launch once writes are turned off.
  writeFileSync(join(dir, "slow"), "");
  before = logLines(kataLog).length;
  const held = view("ready", { refresh: true }).catch(() => null);
  while (!logLines(kataLog).slice(before).some(entry => entry.args[0] === "ready")) await delay(10);
  const queued = call("comment", { ref: "acme#a1", body: "Late.", requestId: "req-0010" });
  await delay(100);
  await harness.behavior.setSettings({ writeActor: null });
  rmSync(join(dir, "slow"));
  const late = await queued;
  await held;
  assert.deepEqual([late.status, late.posted], ["error", "no"]);
  assert.equal(logLines(kataLog).some(entry => entry.args.includes("--body=Late.")), false);
  await harness.behavior.setSettings({ writeActor: "tester" });
  scope = (await scopeOf())!;

  // Regression: the connect-timeout retry checks the settings again before it launches.
  writeFileSync(join(dir, "connect"), "");
  writeFileSync(join(dir, "hold"), "");
  const launches = () => logLines(kataLog).filter(entry => entry.args.includes("--body=Retry.")).length;
  const retried = call("comment", { ref: "acme#a1", body: "Retry.", requestId: "req-0011" });
  while (launches() === 0) await delay(10);
  await harness.behavior.setSettings({ writeActor: null });
  rmSync(join(dir, "hold"));
  const notRetried = await retried;
  rmSync(join(dir, "connect"));
  assert.deepEqual([notRetried.status, notRetried.posted, launches()], ["error", "no", 1]);
  await harness.behavior.setSettings({ writeActor: "tester" });

  // A restart issues a new scope, even with the same settings.
  const restarted = host();
  await plugin(restarted.bb);
  const restartedScope = (await restarted.harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail).writer?.scope;
  assert.ok(restartedScope && restartedScope !== scope);
  await restarted.harness.lifecycle.dispose();

  // Kata going down keeps the last good data, marked stale.
  const good = await view("blocked", { refresh: true });
  writeFileSync(join(dir, "kata-down"), "");
  const stale = await view("blocked", { refresh: true });
  assert.deepEqual([stale.state, stale.error?.kind, stale.items.length], ["stale", "daemon_unavailable", good.items.length]);

  // Every kata call was one of the allowed reads or writes, and every write ran as a write actor.
  const allowed = new Set(["list", "ready", "show", "projects list", "audit closes", "digest", "meta get", "status", "comment", "meta unset"]);
  const calls = logLines(kataLog).map(entry => entry.args);
  assert.ok(calls.every(args => allowed.has(args[0]!) || allowed.has(args.slice(0, 2).join(" "))));
  assert.ok(calls.filter(isWrite).every(args => /--as=(tester|bob|Alice Smith|-alice) /.test(args.join(" "))));
  await harness.lifecycle.dispose();
});

test("one click closes any open item with a fixed reason, and nothing when it changed or Kata refuses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kata-task-view-"));
  const kataLog = join(dir, "kata.log");
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv: `FAKE_KATA_LOG=${kataLog}; FAKE_KATA_STATE=${join(dir, "state.json")}`,
      attentionKey: "attention", attentionValues: "needs-human", writeActor: "tester",
    },
  });
  await plugin(bb);
  const read = async (ref: string) => await harness.behavior.callRpc("detail", { ref }) as TaskDetail;
  const close = async (ref: string, as: string, revision?: number) => {
    const { item, writer } = await read(ref);
    return await harness.behavior.callRpc("close", { ref, as, requestId: `req-${ref.slice(-2)}-close`, revision: revision ?? item!.revision, scope: writer!.scope, actor: writer!.actor, attentionKey: writer!.attentionKey }) as WriteResult;
  };
  const closes = () => logLines(kataLog).map(entry => entry.args).filter(args => args[0] === "close");
  const openRefs = async () => (await harness.behavior.callRpc("view", { tab: "all" }) as TaskView).items.map(item => item.ref);
  assert.ok((await openRefs()).includes("acme#a4"));

  // None of these items is flagged.
  const fixed = [
    ["acme#a4", "not-doing", "Closed as not doing, by tester.", ["--wontfix", "--message=Closed as not doing by the human, with one click in the Kata task view. No further work is planned."]],
    ["acme#a3", "duplicate", "Closed as duplicate, by tester.", ["--wontfix", "--message=Closed as a duplicate by the human, with one click in the Kata task view. No duplicate target was given."]],
    ["tools#t1", "already-done", "Closed as already done, by tester.", ["--done", "--message=Closed as already done by the human, with one click in the Kata task view.", "--evidence=external:tester"]],
  ] as const;
  for (const [ref, as, message, flags] of fixed) {
    const result = await close(ref, as);
    assert.deepEqual([result.status, result.message], ["ok", message]);
    const args = closes().at(-1)!;
    assert.match(args.at(-2)!, /^bb-ktv-[0-9a-f]{40}$/);
    assert.deepEqual(args, ["close", ref, ...flags, "--if-match", "3", "--as=tester", "--idempotency-key", args.at(-2), "--json"]);
    // Read again at once: the item is closed, can no longer be written to, and left the lists.
    const after = await read(ref);
    assert.deepEqual([after.item!.status, after.writer, (await openRefs()).includes(ref)], ["closed", null, false]);
  }

  const stale = await close("acme#a2", "not-doing", 2);
  assert.deepEqual([stale.status, stale.message], ["conflict", "The item changed since it was read. Nothing was closed; review it and try again."]);
  // Kata answers this refusal as a conflict too, but the item did not change: its own reason shows.
  const parent = await close("acme#a1", "already-done");
  assert.deepEqual([parent.status, parent.message], ["error", "Nothing was closed: refusing — issue has 1 open children"]);
  assert.deepEqual([(await read("acme#a2")).item!.status, (await read("acme#a1")).item!.status], ["open", "open"]);
  await harness.lifecycle.dispose();
});

test("the thread Info row lists the sites of the initiatives a thread leads or holds a ticket under, or its nearest ancestor's", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kata-task-view-info-"));
  const parents: Record<string, string | null> = { thr_child: "thr_helper", thr_helper: "thr_dev", thr_dev: "thr_one", thr_billing: "thr_one", thr_unplaced: "thr_one", thr_alone: null };
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv: `FAKE_KATA_UNPLACED=1; FAKE_KATA_WORK_CUT_FILE=${join(dir, "work-cut")}; FAKE_KATA_DOWN_FILE=${join(dir, "kata-down")}`,
      threadKey: "thread", laneKey: "lane", initiativeLaneValues: "now,next",
    },
    sdk: { threads: { get: async ({ threadId }) => ({ id: threadId, parentThreadId: parents[threadId] ?? null }) } },
  });
  await plugin(bb);
  const rows = async (threadId: string) => (await harness.behavior.callRpc("threadInitiatives", { threadId }) as { initiatives: ThreadInitiative[] }).initiatives;
  const onboarding = { ref: "plans#one", uid: "uid-one", title: "Faster onboarding", site: "https://example.com/onboarding" };

  // A lead of two initiatives gets both; the holder of a ticket below a delivery gets the root's.
  assert.deepEqual((await rows("thr_one")).sort((a, b) => a.ref.localeCompare(b.ref)),
    [onboarding, { ref: "tools#i1", uid: "uid-i1", title: "Ship the plugin", site: "https://example.com/plugin" }]);
  assert.deepEqual(await rows("thr_dev"), [onboarding]);
  // Without a ticket, the nearest ancestor that has one (thr_dev, two up) decides, not thr_one above it.
  assert.deepEqual(await rows("thr_child"), [onboarding]);
  // An initiative without a site shows nothing, and is still the thread's own: no fallback to its parent.
  assert.deepEqual([await rows("thr_billing"), await rows("thr_alone")], [[], []]);
  // Nor is there a fallback for a ticket whose parent could not be read, or from a read that was cut off.
  assert.deepEqual(await rows("thr_unplaced"), []);
  writeFileSync(join(dir, "work-cut"), "");
  await harness.behavior.callRpc("view", { tab: "initiatives", refresh: true });
  assert.deepEqual([await rows("thr_child"), await rows("thr_one")], [[], []]);
  rmSync(join(dir, "work-cut"));
  await harness.behavior.callRpc("view", { tab: "initiatives", refresh: true });
  assert.deepEqual(await rows("thr_child"), [onboarding]);
  // Kata failing shows nothing, even with an older copy at hand.
  writeFileSync(join(dir, "kata-down"), "");
  await harness.behavior.callRpc("view", { tab: "initiatives", refresh: true });
  assert.deepEqual(await rows("thr_one"), []);
  await harness.lifecycle.dispose();
});

test("decision cards: states from fields, one Reply recorded by answer_id and sent once to the creator only, recovery, and exact-card links", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kata-task-view-decisions-"));
  const kataLog = join(dir, "kata.log");
  const decisionFile = join(dir, "decision.json");
  const kataEnv = `FAKE_KATA_LOG=${kataLog}; FAKE_KATA_STATE=${join(dir, "state.json")}; FAKE_KATA_DECISION_STATE=${decisionFile}; FAKE_KATA_UNSET_FAIL_FILE=${join(dir, "unset-fail")}; FAKE_KATA_DECISION_CLOSED_FAIL=${join(dir, "closed-fail")}; FAKE_KATA_COMMENT_LOST_FILE=${join(dir, "comment-lost")}; FAKE_KATA_SET_AUTHOR_FILE=${join(dir, "set-author")}; FAKE_KATA_FOREIGN_FILE=${join(dir, "foreign")}`;
  type Send = { threadId: string; input: { text: string }[]; sendAt?: number };
  const attempts: Send[] = [];
  let archived = false;
  let sendFails = false;
  let provider = "codex";
  let limited = false;
  const resetsAt = Date.now() + 3_600_000;
  timing.notifyTimeoutMs = 100;
  const host = () => createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv,
      excludedProjects: "plans", excludedLabels: "scratch",
      attentionKey: "attention", attentionValues: "needs-human,stuck", attentionMessageKey: "attention_msg", somedayKey: "someday",
      writeActor: "tester", threadKey: "bb.thread", decisionFileHost: "host_files",
    },
    sdk: {
      plugins: {
        // Provider usage as a provider-usage plugin reports it: the creator's machine, at its five-hour limit when `limited`.
        experimental_discoverRpc: async (args?: { method?: string }) => args?.method === "provider-usage.v1.listResources" ? [{ pluginId: "usage-one", method: args.method }] : [],
        callRpc: async ({ method }: { method: string }) => method === "provider-usage.v1.listResources"
          ? { resources: [{ id: "cc-studio", accountKey: "acct-1", providerId: "claude-code", label: "Claude", scope: { kind: "host", hostId: "host_studio", hostName: "Studio" } }] }
          : { accountKey: "acct-1", observedAt: 1, usage: { status: "ok", windows: [{ id: "5h", kind: "five-hour", label: "Current session", usedPercent: limited ? 100 : 10, resetsAt: new Date(resetsAt).toISOString() }] } },
      },
      threads: {
        list: async ({ threadIds = [] }) => [
          { id: "thr_request1", archivedAt: archived ? 1 : null, deletedAt: null, providerId: provider, environmentHostId: "host_studio" },
          { id: "thr_router1", archivedAt: null, deletedAt: null, providerId: "claude-code", environmentHostId: "host_studio" },
        ].filter(row => threadIds.includes(row.id)),
        defaultExecutionOptions: async () => ({ model: "claude-sonnet-4-6" }),
        send: async input => {
          const args = input as Send;
          attempts.push(args);
          if (sendFails) throw new Error("connection reset");
          return args.sendAt ? { ok: true, delivery: "queued", queuedMessage: { threadId: args.threadId, sendAt: args.sendAt } } : { ok: true, delivery: "sent" };
        },
      },
    },
  });
  let { bb, harness } = host();
  await plugin(bb);
  const view = async (tab: string) => await harness.behavior.callRpc("view", { tab }) as TaskView;
  const detailOf = async (ref: string, extra: Record<string, unknown> = {}) => await harness.behavior.callRpc("detail", { ref, refresh: true, ...extra }) as TaskDetail;
  const refs = (items: { ref: string }[]) => items.map(item => item.ref);
  type Card = { uid: string; revision: number; metadata: Record<string, string>; comments?: { uid: string; author: string; body: string }[] };
  const card = () => JSON.parse(readFileSync(decisionFile, "utf8")) as Card;
  const writes = () => logLines(kataLog).map(entry => entry.args).filter(args => args[0] === "comment" || ["meta set", "meta unset"].includes(args.slice(0, 2).join(" ")));
  /** Reply as the card's page sends it, for the card as `shown` read it; an empty body is Finish. */
  const reply = async (shown: TaskDetail, body: string, requestId: string, extra: Record<string, unknown> = {}) =>
    await harness.behavior.callRpc("reply", { ...answerInputOf(shown.item!, shown.writer!, { requestId }, body), ...extra }) as WriteResult;
  let cardId = 0;
  /** A new card under plans#d1 that needs you: its own UID, a revision, the creator's route, and no comments. */
  const reflag = (revision: number, extra: Record<string, unknown> = {}) => writeFileSync(decisionFile, JSON.stringify({
    uid: `uid-card-${++cardId}`, revision, author: "thr_request1",
    metadata: { "bb.thread": "thr_request1", attention: "needs-human", attention_msg: "Approve the lean plan (B)?" }, ...extra,
  }));

  // Tickets from every project, the excluded one included, by state from their fields: needs-human
  // with no answer needs you, a recorded answer waits for the creator, a stuck one asks nothing.
  const decisions = await view("decisions");
  assert.deepEqual([refs(decisions.decisions!.needsYou), refs(decisions.decisions!.answered), refs(decisions.decisions!.open), refs(decisions.decisions!.closed)],
    [["plans#d1", "tools#d8"], ["plans#d2"], ["plans#d3"], ["plans#d4"]]);
  assert.deepEqual(await harness.behavior.callRpc("replyStatus", null), { reply: true, directReply: true });

  // The card's metadata, every field checked: links bb can open, unknown kinds as text, a file link on decisionFileHost.
  const shown = await detailOf("plans#d1", { uid: "uid-d1" });
  assert.equal(currentDetail(shown), shown);
  assert.deepEqual(shown.decision, {
    state: "needs-you", question: "Approve the lean plan (B)?", unreadable: [],
    options: [{ key: "A", label: "Keep it as is" }, { key: "B", label: "Lean plan" }, { key: "C", label: "Full plan" }],
    recommendedKey: "B", recommendation: null,
    links: [
      { kind: "thread", label: "Coordinator", threadId: "thr_coord1" },
      { kind: "thread-storage", label: "Research", threadId: "thr_coord1", path: "reports/plan.html" },
      { kind: "file", label: "Report file", path: "/work/repo/report.md", hostId: "host_files" },
      { kind: "url", label: "Spec", href: "https://docs.example/spec" },
      { kind: "text", label: "Workspace file" },
      { kind: "text", label: "Bad thread" },
    ],
    answer: null, delivery: null, saving: false, leftover: false,
  });
  assert.equal(replyMode(shown.item!, shown.decision!, shown.writer), "reply");
  // An open card neither flagged nor answered is open, never answered, and offers no Reply.
  const stuck = await detailOf("plans#d3");
  assert.deepEqual([stuck.decision?.state, stuck.decision?.unreadable, replyMode(stuck.item!, stuck.decision!, stuck.writer)], ["open", ["decision.options"], "none"]);
  // A recorded answer names a comment by UID; one not among the comments read shows as not read.
  const recorded = await detailOf("plans#d2");
  assert.deepEqual([recorded.decision?.state, recorded.decision?.answer, recorded.decision?.delivery], ["answered", { id: "c:fix001", author: null, body: null, at: null }, null]);
  assert.equal((await detailOf("acme#a1")).decision, null);

  // Reply: one comment with the answer and notes as written, its UID recorded in decision.answer_id
  // at the revision shown, then the flag and message cleared, each at the revision the step before left.
  const body = "> annotated line\n\nprivate note\n\nB\nkeep it small";
  const replied = await reply(shown, body, "req-reply1");
  assert.deepEqual([replied.status, replied.posted, replied.notified], ["ok", "yes", "yes"]);
  const answerId = card().metadata["decision.answer_id"]!;
  assert.equal(answerId, card().comments!.at(-1)!.uid);
  const key = `bb-ktv-${createHash("sha256").update("answer:uid-d1:req-reply1").digest("hex").slice(0, 40)}`;
  assert.deepEqual(writes(), [
    ["comment", "plans#d1", `--body=${body}`, "--as=tester", "--idempotency-key", key, "--json"],
    ["meta", "set", "plans#d1", "decision.answer_id", answerId, "--if-match", "4", "--as=tester", "--json"],
    ["meta", "unset", "plans#d1", "attention", "--if-match", "5", "--if-value=needs-human", "--as=tester", "--json"],
    ["meta", "unset", "plans#d1", "attention_msg", "--if-match", "6", "--if-value=Approve the lean plan (B)?", "--as=tester", "--json"],
  ]);
  // Exactly one send, to the creator, with the answer as recorded; nothing anywhere else.
  assert.deepEqual(attempts.map(each => each.threadId), ["thr_request1"]);
  assert.equal(attempts[0]!.input[0]!.text, `[decision answered] plans#d1 · Decide: lean plan?\n\n> > annotated line\n>\n> private note\n>\n> B\n> keep it small\n\nThis is the answer recorded on plans#d1 (decision.answer_id ${answerId}). Handle it, record the outcome and close the decision. Keep the delivery open; ask a changed question as a new linked decision.`);
  // The card stays open for its creator, answered, with the answer found by its id and the send recorded.
  const answered = await detailOf("plans#d1");
  assert.deepEqual([answered.item?.status, answered.item?.attention, answered.decision?.state, answered.decision?.answer?.body, answered.decision?.delivery?.state, answered.decision?.delivery?.to],
    ["open", null, "answered", body, "sent", "thr_request1"]);
  assert.equal(replyMode(answered.item!, answered.decision!, answered.writer), "none");
  const after = await view("decisions");
  assert.deepEqual([refs(after.decisions!.needsYou), refs(after.decisions!.answered)], [["tools#d8"], ["plans#d1", "plans#d2"]]);

  // A repeated submission writes and sends nothing new: a retry of the same reply, another page's
  // reply, and a Finish with nothing left.
  let count = writes().length;
  const again = await reply(shown, body, "req-reply1");
  const other = await reply(shown, "A", "req-reply2");
  const nothingLeft = await reply(answered, "", "req-reply3");
  assert.deepEqual([again.status, again.posted, other.status, other.posted, nothingLeft.status, writes().length - count, attempts.length],
    ["ok", "yes", "conflict", "no", "conflict", 0, 1]);

  // An interrupted comment: the answer landed but its receipt was lost. The card shows the answer
  // being saved, another page cannot add a second one, and the retry records the same comment once.
  reflag(10);
  const second = await detailOf("plans#d1");
  writeFileSync(join(dir, "comment-lost"), "");
  const lost = await reply(second, "A", "req-lost1");
  rmSync(join(dir, "comment-lost"));
  assert.deepEqual([lost.status, lost.posted], ["unknown", "unknown"]);
  const saving = await detailOf("plans#d1");
  assert.deepEqual([saving.decision?.state, saving.decision?.saving, replyMode(saving.item!, saving.decision!, saving.writer)], ["needs-you", true, "finish"]);
  const elsewhere = await reply(saving, "B", "req-other");
  assert.deepEqual([elsewhere.status, elsewhere.posted, /still being saved/.test(elsewhere.message)], ["conflict", "no", true]);
  const retried = await reply(saving, "A", "req-lost1");
  assert.deepEqual([retried.status, retried.posted, retried.notified, card().comments!.length, card().metadata["decision.answer_id"] === card().comments![0]!.uid, attempts.length],
    ["ok", "yes", "yes", 1, true, 2]);
  assert.equal(await bb.storage.kv.get(`answer:${card().uid}`), undefined);

  // After a restart, Finish from a page that never sent it completes an answer still being saved, once.
  reflag(20);
  const third = await detailOf("plans#d1");
  writeFileSync(join(dir, "comment-lost"), "");
  await reply(third, "C", "req-lost2");
  rmSync(join(dir, "comment-lost"));
  ({ bb, harness } = await harness.lifecycle.reload(plugin));
  const reread = await detailOf("plans#d1");
  assert.equal(reread.decision?.saving, true);
  const completed = await reply(reread, "", "req-finish1");
  assert.deepEqual([completed.status, completed.posted, completed.notified, card().comments!.length, attempts.length], ["ok", "no", "yes", 1, 3]);

  // An interrupted send that certainly sent nothing (the creator was archived) stays recoverable,
  // and Finish sends it exactly once.
  reflag(30);
  archived = true;
  const unsent = await reply(await detailOf("plans#d1"), "B", "req-arch");
  archived = false;
  assert.deepEqual([unsent.status, unsent.notified, /missing or archived/.test(unsent.message), attempts.length], ["ok", "failed", true, 3]);
  const failed = await detailOf("plans#d1");
  assert.deepEqual([failed.decision?.state, failed.decision?.delivery?.state, replyMode(failed.item!, failed.decision!, failed.writer)], ["answered", "failed", "finish"]);
  count = writes().length;
  const resent = await reply(failed, "", "req-resend");
  assert.deepEqual([resent.status, resent.notified, writes().length - count, attempts.length], ["ok", "yes", 0, 4]);
  assert.deepEqual([(await reply(await detailOf("plans#d1"), "", "req-resend2")).status, attempts.length], ["conflict", 4]);

  // A send that may have gone out is never repeated, nor one cut off by a restart.
  reflag(40);
  sendFails = true;
  const unconfirmed = await reply(await detailOf("plans#d1"), "B", "req-maybe");
  sendFails = false;
  assert.deepEqual([unconfirmed.notified, /unconfirmed/.test(unconfirmed.message), attempts.length], ["failed", true, 5]);
  const maybe = await detailOf("plans#d1");
  assert.deepEqual([maybe.decision?.delivery?.state, replyMode(maybe.item!, maybe.decision!, maybe.writer), (await reply(maybe, "", "req-maybe2")).status, attempts.length],
    ["unconfirmed", "none", "conflict", 5]);
  await bb.storage.kv.set(`delivery:${card().uid}:${maybe.decision!.answer!.id}`, { state: "sending", requestId: "req-maybe", to: "thr_request1", at: null, reason: null });
  assert.equal((await detailOf("plans#d1")).decision?.delivery?.state, "unconfirmed");

  // Only the creator: a bb-thread author other than the card's route gets nothing, and the answer stays on the card.
  reflag(50, { author: "thr_router1" });
  const mismatched = await reply(await detailOf("plans#d1"), "B", "req-route");
  assert.deepEqual([mismatched.status, mismatched.notified, /creator and its route differ/.test(mismatched.message), attempts.length], ["ok", "failed", true, 5]);
  // The creator's own usage limit queues its message until two minutes after the reset.
  reflag(55);
  provider = "claude-code";
  limited = true;
  const queued = await reply(await detailOf("plans#d1"), "B", "req-limit");
  provider = "codex";
  limited = false;
  assert.deepEqual([queued.notified, queued.queuedUntil, attempts.at(-1)!.sendAt, attempts.at(-1)!.threadId], ["queued", resetsAt + 120_000, resetsAt + 120_000, "thr_request1"]);
  assert.match(outcomeMessage(queued, () => "15:45"), /Creator scheduled for 15:45/);

  // The answer is recorded but its flag clear stops: Finish clears what is left, posting nothing.
  reflag(60);
  writeFileSync(join(dir, "unset-fail"), "attention");
  const partial = await reply(await detailOf("plans#d1"), "B", "req-part");
  rmSync(join(dir, "unset-fail"));
  assert.deepEqual([partial.status, partial.step, partial.posted], ["partial", "attention", "yes"]);
  const left = await detailOf("plans#d1");
  assert.deepEqual([left.decision?.state, left.decision?.leftover, replyMode(left.item!, left.decision!, left.writer)], ["answered", true, "finish"]);
  count = writes().length;
  const tidy = await reply(left, "", "req-part");
  assert.deepEqual([tidy.status, writes().slice(count).map(args => args.slice(0, 4).join(" "))], ["ok", ["meta unset plans#d1 attention", "meta unset plans#d1 attention_msg"]]);

  // An answer saved while the creator re-flags the card for something else: Finish records it and
  // clears nothing of the new flag, its message included.
  reflag(80);
  const tenth = await detailOf("plans#d1");
  writeFileSync(join(dir, "comment-lost"), "");
  await reply(tenth, "B", "req-reflag");
  rmSync(join(dir, "comment-lost"));
  writeFileSync(decisionFile, JSON.stringify({ ...card(), revision: 81, metadata: { ...card().metadata, attention: "stuck", attention_msg: "Waiting on CI" } }));
  const reflagged = await detailOf("plans#d1");
  count = writes().length;
  const recordedOnly = await reply(reflagged, "", "req-reflag2");
  assert.deepEqual([recordedOnly.status, writes().slice(count).map(args => args[0] === "comment" ? "comment" : args.slice(0, 2).join(" ")), card().metadata.attention, card().metadata.attention_msg, Boolean(card().metadata["decision.answer_id"])],
    ["ok", ["comment", "meta set"], "stuck", "Waiting on CI", true]);

  // An answer Kata records as another actor is never sent; the answer stays on the card.
  reflag(90);
  writeFileSync(join(dir, "set-author"), "someone-else");
  const sentBefore = attempts.length;
  const otherActor = await reply(await detailOf("plans#d1"), "B", "req-actor");
  rmSync(join(dir, "set-author"));
  const unsentAnswer = await detailOf("plans#d1");
  assert.deepEqual([otherActor.wroteAs, otherActor.notified, attempts.length - sentBefore, unsentAnswer.decision?.delivery?.state, /someone-else/.test(unsentAnswer.decision?.delivery?.reason ?? "")],
    ["someone-else", undefined, 0, "failed", true]);

  // A ref Kata answers with an issue of another project is neither shown nor written, on a fresh
  // start with nothing cached.
  reflag(95);
  ({ bb, harness } = await harness.lifecycle.reload(plugin));
  writeFileSync(join(dir, "foreign"), "");
  const foreign = await detailOf("plans#d1");
  assert.deepEqual([foreign.item, foreign.missing], [null, { movedTo: null }]);
  rmSync(join(dir, "foreign"));
  const local = await detailOf("plans#d1");
  writeFileSync(join(dir, "foreign"), "");
  count = writes().length;
  const crossProject = await reply(local, "B", "req-foreign");
  rmSync(join(dir, "foreign"));
  assert.deepEqual([crossProject.status, /own project/.test(crossProject.message), writes().length - count], ["conflict", true, 0]);

  // A changed card, a ref that now names another issue, and a card that is not asking write nothing.
  reflag(70);
  const ninth = await detailOf("plans#d1");
  count = writes().length;
  const changed = await reply({ ...ninth, item: { ...ninth.item!, revision: 69 } }, "B", "req-stale");
  const otherIssue = await reply(ninth, "B", "req-uid-1", { uid: "uid-tools-d1" });
  const notAsking = await reply(await detailOf("plans#d3"), "B", "req-open");
  assert.deepEqual([changed.status, otherIssue.status, notAsking.status, notAsking.message, writes().length - count],
    ["conflict", "conflict", "conflict", "The card no longer asks for you. Nothing was written.", 0]);

  // Links open exactly the card they name: by project-qualified ref, and by UID when given. A card
  // missing from its project, or a UID that is elsewhere, is never replaced by another card.
  await view("decisions");
  assert.equal((await detailOf("plans#d1", { uid: card().uid })).item?.ref, "plans#d1");
  const absent = await detailOf("acme#d1");
  assert.deepEqual([absent.state, absent.item, absent.decision, absent.missing], ["error", null, null, { movedTo: null }]);
  const sameShort = await detailOf("tools#d1");
  assert.deepEqual([sameShort.item?.ref, sameShort.item?.uid, sameShort.decision?.question], ["tools#d1", "uid-tools-d1", "Which lint config?"]);
  const elsewhereUid = await detailOf("plans#d1", { uid: "uid-d8" });
  assert.deepEqual([elsewhereUid.item, elsewhereUid.missing], [null, { movedTo: "tools#d8" }]);
  await assert.rejects(harness.behavior.callRpc("detail", { ref: "d1" }));
  // Every write ran as the write actor.
  assert.ok(writes().every(args => args.includes("--as=tester")));
  await harness.lifecycle.dispose();
});

test("agent sessions get their thread ID as KATA_AUTHOR only when the setting is on and no explicit one is saved in bb", async t => {
  const inherited = process.env.KATA_AUTHOR;
  t.after(() => { if (inherited === undefined) delete process.env.KATA_AUTHOR; else process.env.KATA_AUTHOR = inherited; });
  delete process.env.KATA_AUTHOR;
  const row = (name: string) => ({ name, value: null, secret: true as const, note: null });
  const builtInGit = { status: "disabled" as const, statusMessage: "" };
  const saved = { variables: [row("OTHER")], inheritedVariables: [] as ReturnType<typeof row>[] };
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    sdk: {
      projects: { machineEnvironment: async () => ({ builtInGit, ...saved }) },
      system: { config: async () => ({ primaryHostId: "host_main" }) as never },
    },
  });
  await plugin(bb);
  const authors = async (threadId: string | null = "thr_example1", hostId = "host_main") => await Promise.all(["claude-code", "codex"].map(async provider =>
    (await harness.behavior.resolveProviderEnv(provider, { threadId, projectId: threadId && "proj_example", hostId })).map(({ name, value }) => [name, value])));
  const set = (id: string) => [[["KATA_AUTHOR", id]], [["KATA_AUTHOR", id]]];

  assert.deepEqual(await authors(), [[], []]);
  await harness.behavior.setSettings({ threadKataAuthor: true });
  assert.deepEqual(await authors(), set("thr_example1"));
  assert.deepEqual(await authors("thr_example2", "host_other"), set("thr_example2"));
  assert.deepEqual(await authors(null), [[], []]);

  // An explicit KATA_AUTHOR in bb's global variables, or in the server's environment for its own host, stays.
  saved.inheritedVariables = [row("KATA_AUTHOR")];
  assert.deepEqual(await authors(), [[], []]);
  saved.inheritedVariables = [];
  process.env.KATA_AUTHOR = "ana";
  assert.deepEqual([await authors(), await authors("thr_example1", "host_other")], [[[], []], set("thr_example1")]);
  process.env.KATA_AUTHOR = "thr_starter";
  assert.deepEqual(await authors(), set("thr_example1"));
  await harness.lifecycle.dispose();
});

test("a view's parts load together, each with the deadline of them all", async t => {
  const limits: number[] = [];
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", (ms: number) => { limits.push(ms); return timeout.call(AbortSignal, ms); });
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", attentionKey: "attention" },
    sdk: { threads: { list: async () => [] } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const decisions = await harness.behavior.callRpc("view", { tab: "decisions" }) as TaskView;
  assert.equal(decisions.state, "ok");
  // Three parts (open cards, the open list, closed cards), each with three kata time limits (60 s) per part.
  assert.deepEqual([...new Set(limits)], [180_000]);
});

test("an optional part failing to connect even with the fallback never skips or fails the main part's retry", async t => {
  // Ready never connects; every other read times out once, then reads with the DNS fallback.
  const timedOut = () => new KataError("daemon_unavailable", "kata timed out while connecting", 7, "daemon_unavailable", { connect: "timeout", structured: true });
  t.mock.method(KataClient.prototype as unknown as { attempt: (config: unknown, args: string[], fallback: boolean) => Promise<unknown> }, "attempt",
    async (_config: unknown, args: string[], fallback: boolean) => {
      if (args[0] === "ready") throw timedOut();
      if (!fallback) { await delay(15); throw timedOut(); }
      return args[0] === "projects" ? { kata_api_version: 1, projects: [{ id: 1, name: "acme" }] } : { kata_api_version: 1, issues: [], complete: true };
    });
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example" },
    sdk: { threads: { list: async () => [] } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const all = await harness.behavior.callRpc("view", { tab: "all", filters: { state: "ready" } }) as TaskView;
  assert.deepEqual([all.state, all.error, all.unavailable], ["ok", null, ["ready"]]);
});

test("one view finding Kata unavailable never changes another view's reads", async t => {
  const demo = { qualified_id: "demo#abc", short_id: "abc", uid: "uid-abc", project_name: "demo", title: "Demo task", status: "open", labels: [], metadata: {} };
  // In progress's open list finds Kata unavailable after 30 ms; every other read succeeds.
  let openFails = true;
  t.mock.method(KataClient.prototype as unknown as { attempt: (config: unknown, args: string[]) => Promise<unknown> }, "attempt",
    async (_config: unknown, args: string[]) => {
      if (args[0] === "projects") return { kata_api_version: 1, projects: [{ id: 1, name: "demo" }] };
      if (args[0] === "ready") return { kata_api_version: 1, issues: [demo] };
      if (args.includes("--all") && args.includes("open") && openFails) {
        openFails = false;
        await delay(30);
        throw new KataError("daemon_unavailable", "selected daemon is unavailable", 7, "daemon_unavailable", { structured: true });
      }
      return { kata_api_version: 1, issues: [demo], complete: true };
    });
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv: "GODEBUG=netdns=go" },
    sdk: { threads: { list: async () => [] } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const view = (tab: string, extra: Record<string, unknown> = {}) => harness.behavior.callRpc("view", { tab, ...extra }) as Promise<TaskView>;
  const inProgress = view("in-progress");
  await delay(5);
  const all = await view("all", { filters: { state: "ready" } });
  const ready = await view("ready");
  assert.equal((await inProgress).state, "error");
  assert.deepEqual([all.items.map(item => item.ref), all.unavailable, ready.state, ready.items.map(item => item.ref)], [["demo#abc"], [], "ok", ["demo#abc"]]);
});

test("a view whose first part finds Kata unavailable still reads its other parts for another view", async t => {
  const demo = { qualified_id: "demo#abc", short_id: "abc", uid: "uid-abc", project_name: "demo", title: "Demo task", status: "open", labels: [], metadata: {} };
  // All tasks' project list finds Kata unavailable; its Ready part reads on its own client.
  let readyReads = 0, projectsFail = true;
  t.mock.method(KataClient.prototype as unknown as { attempt: (config: unknown, args: string[]) => Promise<unknown> }, "attempt",
    async (_config: unknown, args: string[]) => {
      if (args[0] === "projects" && projectsFail) {
        projectsFail = false;
        throw new KataError("daemon_unavailable", "selected daemon is unavailable", 7, "daemon_unavailable", { structured: true });
      }
      if (args[0] === "ready") readyReads += 1;
      return args[0] === "ready" ? { kata_api_version: 1, issues: [demo] } : { kata_api_version: 1, issues: [demo], complete: true };
    });
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv: "GODEBUG=netdns=go" },
    sdk: { threads: { list: async () => [] } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const all = await harness.behavior.callRpc("view", { tab: "all", filters: { state: "ready" } }) as TaskView;
  const ready = await harness.behavior.callRpc("view", { tab: "ready" }) as TaskView;
  assert.deepEqual([all.state, readyReads, ready.state, ready.items.map(item => item.ref)], ["error", 1, "ok", ["demo#abc"]]);
});

/** A host whose Kata answers every read with demo#abc, and Ready as `ready` says, for the cache order tests. */
async function demoHost(t: TestContext, ready: (call: number) => Promise<unknown[]>) {
  const demo = { qualified_id: "demo#abc", short_id: "abc", uid: "uid-abc", project_name: "demo", title: "Demo task", status: "open", labels: [], metadata: {} };
  let readyCalls = 0;
  t.mock.method(KataClient.prototype as unknown as { attempt: (config: unknown, args: string[]) => Promise<unknown> }, "attempt",
    async (_config: unknown, args: string[]) => {
      if (args[0] === "projects") return { kata_api_version: 1, projects: [{ id: 1, name: "demo" }] };
      if (args[0] === "ready") return { kata_api_version: 1, issues: (await ready(readyCalls++)).map(() => demo) };
      return { kata_api_version: 1, issues: [demo], complete: true };
    });
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: { kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example" },
    sdk: { threads: { list: async () => [] } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  return (tab: string, extra: Record<string, unknown> = {}) => harness.behavior.callRpc("view", { tab, ...extra }) as Promise<TaskView>;
}

test("a refresh started while an older read is pending is what the cache and last good copy keep", async t => {
  // All tasks' Ready read answers empty 60 ms late; the refresh of Ready, and every later read, finds demo#abc.
  let failing = false;
  const view = await demoHost(t, async call => {
    if (call === 0) { await delay(60); return []; }
    if (failing) throw new KataError("daemon_unavailable", "selected daemon is unavailable", 7, "daemon_unavailable", { structured: true });
    return [1];
  });
  const all = view("all", { filters: { state: "ready" } });
  await delay(10);
  const refreshed = await view("ready", { refresh: true });
  await all;
  const cached = await view("ready");
  // A failed refresh falls back to the newest complete copy.
  failing = true;
  const fallback = await view("ready", { refresh: true });
  assert.deepEqual([refreshed.items.map(item => item.ref), cached.state, cached.items.map(item => item.ref), fallback.state, fallback.items.map(item => item.ref)],
    [["demo#abc"], "ok", ["demo#abc"], "stale", ["demo#abc"]]);
});

test("an older read that fails after a newer refresh never turns the cached view stale", async t => {
  const view = await demoHost(t, async call => {
    if (call === 0) {
      await delay(60);
      throw new KataError("daemon_unavailable", "selected daemon is unavailable", 7, "daemon_unavailable", { structured: true });
    }
    return [1];
  });
  const all = view("all", { filters: { state: "ready" } });
  await delay(10);
  const refreshed = await view("ready", { refresh: true });
  await all;
  const cached = await view("ready");
  assert.deepEqual([refreshed.state, cached.state, cached.items.map(item => item.ref)], ["ok", "ok", ["demo#abc"]]);
});

test("a status read started before a refresh never replaces the refreshed writer", async t => {
  // The first status read reports the token's former actor 75 ms late; every later one reports the current one.
  type Attempt = (config: unknown, args: string[], fallback: boolean, signal?: AbortSignal) => Promise<unknown>;
  const proto = KataClient.prototype as unknown as { attempt: Attempt };
  const original = proto.attempt;
  let statusReads = 0;
  t.mock.method(proto, "attempt", async function (this: unknown, config: unknown, args: string[], fallback: boolean, signal?: AbortSignal) {
    if (args[0] !== "status") return original.call(this, config, args, fallback, signal);
    if (statusReads++ === 0) {
      await delay(75);
      return { actor: "former", actor_source: "daemon" };
    }
    return { actor: "current", actor_source: "daemon" };
  });
  const dir = mkdtempSync(join(tmpdir(), "kata-task-view-"));
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv: `FAKE_KATA_STATE=${join(dir, "state.json")}`,
      attentionKey: "attention", attentionValues: "needs-human,stuck", attentionMessageKey: "attention_msg", writeActor: "current",
    },
    sdk: { threads: { list: async () => [] } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const detail = (refresh = false) => harness.behavior.callRpc("detail", { ref: "acme#a1", refresh }) as Promise<TaskDetail>;
  const first = detail();
  await delay(20);
  const refreshed = await detail(true);
  await first;
  const revisit = await detail();
  assert.deepEqual([refreshed.writer?.actor, revisit.writer?.actor, revisit.writesOff], ["current", "current", null]);
});

test("an item's detail reads show, its activity and the writer together", async t => {
  // Each of the three reads takes 50 ms more; count how many run at once.
  type Attempt = (config: unknown, args: string[], fallback: boolean, signal?: AbortSignal) => Promise<unknown>;
  const proto = KataClient.prototype as unknown as { attempt: Attempt };
  const original = proto.attempt;
  let running = 0, most = 0;
  const reads: string[] = [];
  t.mock.method(proto, "attempt", async function (this: unknown, config: unknown, args: string[], fallback: boolean, signal?: AbortSignal) {
    if (!["show", "digest", "status"].includes(args[0]!)) return original.call(this, config, args, fallback, signal);
    reads.push(args[0]!);
    most = Math.max(most, ++running);
    try {
      await delay(50);
      return await original.call(this, config, args, fallback, signal);
    } finally { running -= 1; }
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example",
      attentionKey: "attention", attentionValues: "needs-human,stuck", attentionMessageKey: "attention_msg", writeActor: "tester",
    },
    sdk: { threads: { list: async () => [] } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const detail = await harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail;
  assert.deepEqual([most, reads.sort()], [3, ["digest", "show", "status"]]);
  assert.deepEqual([detail.state, detail.item?.attention, detail.body, detail.comments.map(comment => comment.body), detail.activity, detail.activityError, detail.writer?.actor, detail.writesOff],
    ["ok", "needs-human", "Decide **when** to roll out.", ["Friday works for me."], [{ actor: "ana", actions: ["commented", "assigned:ana"] }], null, "tester", null]);
});

test("a writer status read that finds Kata unavailable never stops the detail's own reads", async t => {
  // Status for acme#a1 fails at once; every other read takes 30 ms more. Logged in the order they start.
  type Attempt = (config: unknown, args: string[], fallback: boolean, signal?: AbortSignal) => Promise<unknown>;
  const proto = KataClient.prototype as unknown as { attempt: Attempt };
  const original = proto.attempt;
  let reads: string[] = [];
  t.mock.method(proto, "attempt", async function (this: unknown, config: unknown, args: string[], fallback: boolean, signal?: AbortSignal) {
    reads.push(args.slice(0, 2).join(" "));
    if (args[0] === "status" && args[1] === "acme#a1") {
      throw new KataError("daemon_unavailable", "selected daemon is unavailable", 7, "daemon_unavailable", { structured: true });
    }
    await delay(30);
    return original.call(this, config, args, fallback, signal);
  });
  const host = async (kataEnv: string) => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "kata-task-view",
      settings: {
        kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv,
        attentionKey: "attention", attentionValues: "needs-human,stuck", attentionMessageKey: "attention_msg", writeActor: "tester",
      },
      sdk: { threads: { list: async () => [] } },
    });
    t.after(() => harness.lifecycle.dispose());
    await plugin(bb);
    return (ref: string) => harness.behavior.callRpc("detail", { ref }) as Promise<TaskDetail>;
  };
  const shown = (detail: TaskDetail) => [detail.state, detail.item?.ref, detail.activity.length, detail.writer, /Kata did not say/.test(detail.writesOff ?? "")];

  // Calls one at a time: the reads keep their order, with status after the detail's own reads.
  const alone = await (await host("GODEBUG=netdns=go"))("acme#a1");
  assert.deepEqual([shown(alone), reads.filter(read => read !== "projects list")], [["ok", "acme#a1", 1, null, true], ["show acme#a1", "digest --project-id", "status acme#a1"]]);

  // In parallel, acme#a1's show waits for a slot behind another detail's reads and its own failed status.
  reads = [];
  const detail = await host("");
  const [, attention] = await Promise.all([detail("acme#a2"), detail("acme#a1")]);
  assert.deepEqual(shown(attention), ["ok", "acme#a1", 1, null, true]);
});
