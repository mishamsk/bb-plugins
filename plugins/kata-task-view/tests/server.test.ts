import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { TaskDetail, TaskView, WriteResult } from "../contract.ts";
import { outcomeMessage } from "bb-kata-decision-card/outcome.ts";
import { entryOf, replyInputOf, targetFor, writes as drafts } from "bb-kata-decision-card/store.ts";
import plugin, { timing } from "../server.ts";
import { currentDetail, currentView, currentWriteResult } from "../ui/current.ts";

const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const logLines = (path: string) => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as { args: string[] });

test("serves every tab, an item's detail, and the two writes through the plugin's RPC methods", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kata-task-view-"));
  const kataLog = join(dir, "kata.log");
  const kataEnv = `FAKE_KATA_AUTHOR_FILE=${join(dir, "author")}; FAKE_KATA_TOKEN_FILE=${join(dir, "token")}; FAKE_KATA_SWAP_FILE=${join(dir, "swap")}; FAKE_KATA_STATUS_HOLD_FILE=${join(dir, "status-hold")}; FAKE_KATA_LOG=${kataLog}; FAKE_KATA_STATE=${join(dir, "state.json")}; FAKE_KATA_DOWN_FILE=${join(dir, "kata-down")}; FAKE_KATA_CONFLICT_FILE=${join(dir, "conflict")}; FAKE_KATA_RACE_FILE=${join(dir, "race")}; FAKE_KATA_LOST_FILE=${join(dir, "lost")}; FAKE_KATA_MAYBE_FILE=${join(dir, "maybe")}; FAKE_KATA_SLOW_FILE=${join(dir, "slow")}; FAKE_KATA_CONNECT_FILE=${join(dir, "connect")}; FAKE_KATA_HOLD_FILE=${join(dir, "hold")}; FAKE_KATA_CLOSED_FILE=${join(dir, "closed")}; FAKE_KATA_NEW_PROJECT_FILE=${join(dir, "new-project")}; FAKE_KATA_RECENT_MODE_FILE=${join(dir, "recent-mode")}; FAKE_KATA_WORD=mutation`;
  const host = () => createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv,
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
  const { bb, harness } = host();
  await plugin(bb);
  const view = async (tab: string, extra: Record<string, unknown> = {}) => await harness.behavior.callRpc("view", { tab, ...extra }) as TaskView;

  assert.deepEqual(await harness.behavior.callRpc("links", {}), { missionControl: true });
  const ready = await view("ready");
  assert.equal(ready.state, "ok");
  assert.deepEqual(ready.items.map(item => [item.ref, item.blockedBy.length]), [["acme#a4", 0]]);
  assert.deepEqual(ready.features, { attention: true, someday: true, initiatives: true, writeActor: "tester", attentionKey: "attention", attentionMessageKey: "attention_msg", recentDays: 7, decisionLabel: "decision" });

  const progress = await view("in-progress");
  assert.deepEqual(progress.items.map(item => [item.ref, item.owner, item.initiative?.title]), [["tools#t1", "bo", "Faster onboarding"], ["acme#a1", "ana", "Faster onboarding"]]);

  // Decision cards in the excluded initiative project show only under Decisions.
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
    [["tools#t1", []], ["acme#a1", ["acme#a2"]], ["tools#late", []], ["acme#c1", []]]);

  // Recent dates each close by the item or its close event, never by its last update, and reads
  // every page of closed items: the import closed yesterday sits below 200 older closes, and the
  // reimported close on two pages is listed once. A close event in the window names the item that
  // closed behind kata's cursor while the pages were read, which is then read on its own.
  const recent = await view("recent");
  assert.deepEqual(recent.items.map(item => item.ref), ["tools#late", "acme#c2", "tools#dup", "acme#c1", "tools#imp"]);
  assert.deepEqual(recent.items[3]!.close, { reason: "done", message: "Shipped behind a flag.", evidence: ["commit", "test"], actor: "ana", at: recent.items[3]!.close!.at });
  // Only the items without a usable close time, and the logged close that could not be read,
  // make it incomplete: the 250 old closes do not, nor does the logged close of a deleted item.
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
  // Without a project's close log, Recent and By initiative's closed children are incomplete.
  writeFileSync(join(dir, "recent-mode"), "audit-fail");
  const noLog = await view("recent", { refresh: true });
  assert.deepEqual([noLog.complete, noLog.incomplete, noLog.warnings], [false, ["recent"], ["Close details could not be read for acme, tools."]]);
  assert.deepEqual((await view("initiatives", { closed: true, refresh: true })).incomplete, ["recent"]);
  // A logged close whose parent Kata does not say leaves only By initiative's closed children incomplete.
  writeFileSync(join(dir, "recent-mode"), "no-links");
  assert.deepEqual([(await view("recent", { refresh: true })).complete, (await view("recent")).warnings], [true, []]);
  const unplaced = await view("initiatives", { closed: true, refresh: true });
  assert.deepEqual([unplaced.incomplete, unplaced.warnings], [["recent"], ["Kata did not say the parent of tools#late, so closed children may be missing."]]);
  rmSync(join(dir, "recent-mode"));

  const detail = await harness.behavior.callRpc("detail", { ref: "acme#a1" }) as TaskDetail;
  assert.deepEqual([detail.item?.parent, detail.body, detail.comments.map(comment => comment.body)],
    [{ ref: "plans#one", title: "Faster onboarding" }, "Decide **when** to roll out.", ["Friday works for me."]]);
  assert.deepEqual(detail.links.map(link => [link.type, link.direction, link.ref]), [["parent", "out", "plans#one"], ["parent", "in", "acme#a2"]]);
  assert.deepEqual(detail.activity, [{ actor: "ana", actions: ["commented", "assigned:ana"] }]);

  // The page renders a read only when it has this build's shape. bb caches reads across plugin
  // updates, and By initiative crashed on a cached view from before `incomplete` existed.
  for (const read of [initiatives, recent, noLog, unplaced]) assert.equal(currentView(read), read);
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
  assert.deepEqual([shown.revision, shown.attention], [7, "needs-help"]);
  const resolved = await call("resolve", { ref: "acme#a1", body: "Done.", requestId: "req-0002", revision: 7, attention: "needs-help", message: "Pick the rollout date" });
  assert.deepEqual([resolved.status, resolved.posted, resolved.fresh], ["ok", "yes", { revision: 9, attention: null, attentionMessage: null }]);
  const isWrite = (args: string[]) => args[0] === "comment" || args.slice(0, 2).join(" ") === "meta unset";
  assert.deepEqual(logLines(kataLog).map(entry => entry.args).filter(isWrite), [
    ["comment", "acme#a1", "--body=Friday it is.", "--as=tester", "--idempotency-key", key("req-0001"), "--json"],
    ["comment", "acme#a1", "--body=Done.", "--as=tester", "--idempotency-key", key("req-0002"), "--json"],
    ["meta", "unset", "acme#a1", "attention", "--if-match", "7", "--if-value=needs-help", "--as=tester", "--json"],
    ["meta", "unset", "acme#a1", "attention_msg", "--if-match", "8", "--if-value=Pick the rollout date", "--as=tester", "--json"],
  ]);
  assert.equal((await view("blocked")).items.some(item => item.ref === "acme#a1"), false);
  const state = () => JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as { revision: number; metadata: Record<string, string> };
  const flag = (revision: number) => writeFileSync(join(dir, "state.json"), JSON.stringify({ revision, metadata: { attention: "stuck", attention_msg: "Waiting on access" } }));
  const writesSince = (count: number) => logLines(kataLog).slice(count).filter(entry => isWrite(entry.args)).map(entry => entry.args.slice(0, 4).join(" "));
  const resolve = (revision: number, requestId: string) => call("resolve", { ref: "acme#a1", body: "Done.", requestId, revision, attention: "stuck", message: "Waiting on access" });

  // Two forced reads share a show while activity is pending. A replacement question with
  // the same flag must still stop the comment inside the write queue.
  const question = (revision: number, message: string) => writeFileSync(join(dir, "state.json"),
    JSON.stringify({ revision, metadata: { attention: "needs-help", attention_msg: message } }));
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
    question(8, "Ship to production?");
  } finally { rmSync(hold); }
  const [initialRead, joined] = await pendingReads;
  assert.deepEqual([initialRead.item?.revision, joined.item?.revision], [7, 7]);
  const reviewed = { ref: "acme#a1", body: "Yes", requestId: "req-guard", revision: joined.item!.revision, attention: joined.item!.attention, message: joined.item!.attentionMessage };
  for (const input of [reviewed, { ...reviewed, revision: 8 }, { ...reviewed, message: "Ship to production?" },
    { ...reviewed, revision: 8, attention: "stuck", message: "Ship to production?" }]) {
    const result = await call("guardedComment", input);
    assert.deepEqual([result.status, result.step, result.posted, result.fresh?.revision], ["conflict", "preflight", "no", 8]);
  }
  assert.deepEqual(writesSince(start), []);
  assert.equal((await call("guardedComment", { ...reviewed, revision: 8, message: "Ship to production?" })).posted, "yes");
  assert.deepEqual(writesSince(start), ["comment acme#a1 --body=Yes --as=tester"]);
  assert.equal(state().metadata.attention, "needs-help");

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

  await harness.behavior.setSettings({ attentionValues: "needs-help,stuck,needs-human" });
  assert.equal((await harness.behavior.callRpc("replyStatus", null) as { taskWrites: boolean }).taskWrites, true);
  await harness.behavior.setSettings({ attentionValues: "needs-help,stuck" });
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

test("decision cards: the Decisions tab, the card detail, and direct Reply with a separate receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kata-task-view-decisions-"));
  const kataLog = join(dir, "kata.log");
  const token = join(dir, "token");
  const kataEnv = `FAKE_KATA_LOG=${kataLog}; FAKE_KATA_STATE=${join(dir, "state.json")}; FAKE_KATA_DECISION_STATE=${join(dir, "decision.json")}; FAKE_KATA_UNSET_FAIL_FILE=${join(dir, "unset-fail")}; FAKE_KATA_UNSET_HOLD_FILE=${join(dir, "unset-hold")}; FAKE_KATA_DECISION_CLOSED_FAIL=${join(dir, "closed-fail")}; FAKE_KATA_LOST_FILE=${join(dir, "clear-lost")}; FAKE_KATA_COMMENT_LOST_FILE=${join(dir, "comment-lost")}; FAKE_KATA_TOKEN_FILE=${token}`;
  type Send = { threadId: string; input: { text: string }[]; sendAt?: number };
  const sent: Send[] = [];
  const attempts: Send[] = [];
  const logs: string[] = [];
  let requester: string | undefined = "thr_request1";
  let archived = false;
  let provider = "codex";
  let chiefProvider = "claude-code";
  let busy = false;
  let badResult = false;
  let afterSend: (() => void) | undefined;
  let duringUsage: (() => void) | undefined;
  let sendFails = "";
  let sendHangs = false;
  let queueFails = false;
  timing.notifyTimeoutMs = 100;
  // Provider usage as a provider-usage plugin reports it: Claude on two machines under one account
  // and in a pool, each reading with a five-hour window, a weekly one below its limit and, when
  // set, a weekly Sonnet window; a switch that makes the usage plugin fail, and a gate that holds it.
  type Usage = { status?: string; observedAt?: number; five?: number; sonnet?: number };
  let usage: Record<string, Usage> = {};
  const resetsAt = Date.now() + 3_600_000;
  const sonnetResetsAt = resetsAt + 7_200_000;
  let usageDown = false;
  let usageGate: Promise<void> | null = null;
  let usageAsked = false;
  const host = () => createFakePluginHost({
    pluginId: "kata-task-view",
    settings: {
      kataExecutable: join(fixtures, "fake-kata.mjs"), kataServer: "https://kata.example", kataEnv,
      excludedProjects: "plans", excludedLabels: "scratch", initiativeProject: "plans",
      attentionKey: "attention", attentionValues: "needs-help,stuck", attentionMessageKey: "attention_msg", somedayKey: "someday",
      writeActor: "tester", threadKey: "bb.thread", decisionNotifyThread: "thr_router1", decisionFileHost: "host_files",
    },
    sdk: {
      plugins: {
        experimental_discoverRpc: async (args?: { method?: string }) => args?.method === "provider-usage.v1.listResources" ? [{ pluginId: "usage-one", method: args.method }] : [],
        callRpc: async ({ method, input }: { method: string; input?: unknown }) => {
          usageAsked = true;
          duringUsage?.();
          duringUsage = undefined;
          if (usageGate) await usageGate;
          if (usageDown) throw new Error("usage plugin is not answering");
          if (method === "provider-usage.v1.listResources") return { resources: [
            { id: "cc-studio", accountKey: "acct-1", providerId: "claude-code", label: "Claude", scope: { kind: "host", hostId: "host_studio", hostName: "Studio" } },
            { id: "cc-laptop", accountKey: "acct-1", providerId: "claude-code", label: "Claude", scope: { kind: "host", hostId: "host_laptop", hostName: "Laptop", label: "host_studio" } },
            { id: "cc-pool", accountKey: "acct-pool", providerId: "claude-code", label: "Claude", scope: { kind: "pool", label: "Team pool" } },
            { id: "codex-studio", accountKey: "acct-x", providerId: "codex", label: "Codex", scope: { kind: "host", hostId: "host_studio", hostName: "Studio" } },
          ] };
          const id = (input as { resourceId?: string } | undefined)?.resourceId ?? "";
          const { status = "ok", observedAt = 1, five = 0, sonnet } = usage[id] ?? {};
          if (status !== "ok") return { accountKey: null, observedAt, usage: { status, message: "Could not read plan usage" } };
          return { accountKey: id === "cc-pool" ? "acct-pool" : "acct-1", observedAt, usage: { status, windows: [
            { id: "5h", kind: "five-hour", label: "Current session", usedPercent: five, resetsAt: new Date(resetsAt).toISOString() },
            { id: "week", kind: "weekly", label: "Weekly limit", usedPercent: id === "codex-studio" ? 100 : 40, resetsAt: new Date(resetsAt + 86_400_000).toISOString() },
            ...(sonnet === undefined ? [] : [{ id: "sonnet", kind: "weekly", model: "sonnet", label: "Sonnet", usedPercent: sonnet, resetsAt: new Date(sonnetResetsAt).toISOString() }]),
          ] } };
        },
      },
      threads: {
        list: async ({ threadIds = [] }) => [
          { id: "thr_request1", archivedAt: archived ? 1 : null, deletedAt: null, providerId: provider, environmentHostId: "host_studio" },
          { id: "thr_router1", archivedAt: null, deletedAt: null, providerId: chiefProvider, environmentHostId: "host_studio" },
        ].filter(row => threadIds.includes(row.id)),
        defaultExecutionOptions: async () => ({ model: "claude-sonnet-4-6" }),
        send: async input => {
          const args = input as Send;
          attempts.push(args);
          if (sendFails === args.threadId || (queueFails && args.sendAt)) throw new Error("private details " + args.input[0]!.text);
          if (sendHangs) return await new Promise(() => {});
          if (badResult) return { ok: false, delivery: "sent" };
          sent.push(args);
          afterSend?.();
          return args.sendAt || busy ? { ok: true, delivery: "queued", queuedMessage: { threadId: args.threadId, sendAt: args.sendAt ?? null } }
            : { ok: true, delivery: "sent" };
        },
      },
    },
  });
  let { bb, harness } = host();
  bb.log.info = bb.log.warn = message => { logs.push(message); };
  await plugin(bb);
  const view = async (tab: string) => await harness.behavior.callRpc("view", { tab }) as TaskView;
  const detailOf = async (ref: string) => await harness.behavior.callRpc("detail", { ref }) as TaskDetail;

  // The excluded initiative project's cards are listed by state; parked cards are not hidden,
  // a card with an excluded label is, and only closes in the recent window show.
  const decisions = await view("decisions");
  const refs = (items: { ref: string }[]) => items.map(item => item.ref);
  assert.deepEqual([refs(decisions.decisions!.needsYou), refs(decisions.decisions!.answered), refs(decisions.decisions!.closed)],
    [["plans#d1", "plans#d3"], ["plans#d2"], ["plans#d4"]]);
  assert.deepEqual([decisions.counts.decisions, decisions.decisions!.needsYou[0]!.initiative?.ref], [{ total: 2, someday: 0 }, "plans#one"]);
  assert.equal(currentView(decisions), decisions);
  const { decisions: _decisions, ...olderView } = decisions;
  assert.equal(currentView(olderView as TaskView), undefined);

  // The closed history failing leaves the open cards fresh and marks only the closed section.
  writeFileSync(join(dir, "closed-fail"), "");
  const noHistory = await harness.behavior.callRpc("view", { tab: "decisions", refresh: true }) as TaskView;
  rmSync(join(dir, "closed-fail"));
  assert.deepEqual([noHistory.state, noHistory.unavailable, refs(noHistory.decisions!.needsYou), refs(noHistory.decisions!.closed)],
    ["ok", ["decisions-closed"], ["plans#d1", "plans#d3"], []]);
  await harness.behavior.callRpc("view", { tab: "decisions", refresh: true });
  // The open cards keep their last good copy under their own key, never the combined copy of an earlier build.
  assert.deepEqual([Boolean(await bb.storage.kv.get("last:decisions-open:v4")), (await bb.storage.kv.get("last:decisions:v4")) ?? null], [true, null]);

  // Mission control asks whether a reply can go out before it offers Reply.
  assert.deepEqual(await harness.behavior.callRpc("replyStatus", null), { reply: true, taskWrites: false, directReply: true });

  // The card's metadata, every field checked: links bb can open, unknown kinds as text, and a
  // file link opening on decisionFileHost. A malformed field is named and left out; a plain item has no decision.
  const card = await detailOf("plans#d1");
  assert.equal(currentDetail(card), card);
  assert.match(card.decision!.binding!, /^[0-9a-f]{64}$/);
  assert.deepEqual(card.decision, {
    binding: card.decision!.binding,
    state: "needs-you", question: "Approve the lean plan (B)?", round: 1, answered: false, messageSet: true, unreadable: [],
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
  });
  assert.deepEqual([(await detailOf("plans#d3")).decision?.unreadable, (await detailOf("plans#d3")).decision?.options], [["decision.options", "decision.round"], []]);
  assert.equal((await detailOf("acme#a1")).decision, null);

  // Reply: the answer comment in the ledger format under a key from the card, round and request,
  // the flag and message cleared under the revision shown, then a direct reply and a metadata-only receipt.
  const writer = card.writer!;
  const binding = async () => (await harness.behavior.callRpc("detail", { ref: "plans#d1", refresh: true }) as TaskDetail).decision!.binding;
  const reply = async (input: Record<string, unknown>) => await harness.behavior.callRpc("reply", {
    binding: await binding(),
    ref: "plans#d1", requestId: "req-reply1", scope: writer.scope, actor: writer.actor, attentionKey: writer.attentionKey,
    revision: 4, attention: "needs-help", message: "Approve the lean plan (B)?", round: 1, body: "B\nkeep it small", ...input,
  }) as WriteResult;
  const writes = () => logLines(kataLog).map(entry => entry.args).filter(args => args[0] === "comment" || args.slice(0, 2).join(" ") === "meta unset");
  const legacy = await reply({ binding: undefined });
  assert.match(legacy.message, /reload bb/);
  await harness.behavior.setSettings({ threadKey: "other.thread" });
  const staleDraft = await reply({ binding: card.decision!.binding });
  assert.deepEqual([staleDraft.status, writes().length, attempts.length], ["conflict", 0, 0]);
  await harness.behavior.setSettings({ threadKey: "bb.thread" });
  const replied = await reply({ body: "> annotated line\n\nprivate note\n\nB\nkeep it small" });
  assert.deepEqual([replied.status, replied.posted, replied.notified, replied.routeRecorded, replied.receipt],
    ["ok", "yes", "yes", true, "sent"]);
  const key = `bb-ktv-${createHash("sha256").update(`${writer.scope}:req-reply1:plans#d1:r1`).digest("hex").slice(0, 40)}`;
  assert.deepEqual(writes().slice(0, 3), [
    // The ledger line the decision sweep parses, then this request's tag.
    ["comment", "plans#d1", `--body=answer r:d1.r1 · src button · req ${createHash("sha256").update("req-reply1").digest("hex").slice(0, 8)}\n> > annotated line\n>\n> private note\n>\n> B\n> keep it small`, "--as=tester", "--idempotency-key", key, "--json"],
    ["meta", "unset", "plans#d1", "attention", "--if-match", "4", "--if-value=needs-help", "--as=tester", "--json"],
    ["meta", "unset", "plans#d1", "attention_msg", "--if-match", "5", "--if-value=Approve the lean plan (B)?", "--as=tester", "--json"],
  ]);
  const receipt = { threadId: "thr_router1", mode: "queue-if-active", input: [{ type: "text", mentions: [],
    text: "[decision receipt] plans#d1 r:d1.r1 → thr_request1" }] };
  assert.deepEqual([...sent], [
    { threadId: "thr_request1", mode: "queue-if-active", input: [{ type: "text", mentions: [],
      text: '[decision] r:d1.r1 plans#d1\nQuoted user answer\n> > annotated line\n>\n> private note\n>\n> B\n> keep it small\n\nCheck the question and answer on plans#d1. Act only if round 1 is current, the quote matches its sole answer and no "applied r:d1.r1" exists. After applying, comment "applied r:d1.r1 → <what>" with --idempotency-key ap-d1.r1 and describe what you did.' }] },
    receipt,
  ]);
  assert.deepEqual(writes()[3]!.slice(0, 5), ["comment", "plans#d1", "--body=routed r:d1.r1 → thr_request1", "--as=tester", "--idempotency-key"]);
  assert.match(writes()[3]![5]!, /^bb-ktv-[0-9a-f]{40}$/);
  // Answered: open with the flag cleared, so it moves out of Needs you.
  const after = await view("decisions");
  assert.deepEqual([refs(after.decisions!.needsYou), refs(after.decisions!.answered)], [["plans#d3"], ["plans#d1", "plans#d2"]]);

  // A failed or ambiguous send leaves the answer in Kata and never emits a receipt.
  // Independent scenarios share a fixture ref. Give each a new card UID unless reopening a card.
  let fixtureId = 0;
  const reflag = (revision: number, round = "1", extra: Record<string, unknown> = {}) => writeFileSync(join(dir, "decision.json"), JSON.stringify({
    uid: `uid-card-${++fixtureId}`, revision,
    metadata: { "bb.thread": requester, attention: "needs-help", attention_msg: "Approve the lean plan (B)?", "decision.round": round }, ...extra,
  }));
  // A comment key persisted in Kata even when the answer no longer appears on the card.
  reflag(9, "1", { uid: "uid-d1" });
  const mismatch = await reply({ revision: 9, body: "A different reply" });
  assert.deepEqual([mismatch.reconcile, mismatch.posted, attempts.length], ["mismatch", "no", 2]);
  assert.deepEqual(await bb.storage.kv.list("reply:"), []);
  reflag(10);
  sendFails = requester;
  const unnotified = await reply({ requestId: "req-reply2", revision: 10 });
  sendFails = "";
  assert.deepEqual([unnotified.status, unnotified.notified, unnotified.receipt], ["ok", "failed", undefined]);
  assert.doesNotMatch(unnotified.message, /private|keep it small/);
  reflag(11);
  sendHangs = true;
  const hung = await reply({ requestId: "req-reply8", revision: 11 });
  sendHangs = false;
  assert.deepEqual([hung.status, hung.notified, attempts.length], ["ok", "failed", 4]);
  assert.match(hung.message, /unconfirmed/);
  // Settings that move the notice elsewhere while the write runs skip it: it never goes to the new thread.
  reflag(70);
  writeFileSync(join(dir, "unset-hold"), "");
  const moving = reply({ requestId: "req-reply9", revision: 70 });
  while (!logLines(kataLog).some(entry => entry.args.slice(0, 4).join(" ") === "meta unset plans#d1 attention" && entry.args.includes("70"))) await new Promise(done => setTimeout(done, 20));
  await harness.behavior.setSettings({ decisionNotifyThread: "thr_other1" });
  rmSync(join(dir, "unset-hold"));
  const moved = await moving;
  assert.deepEqual([moved.status, moved.step, moved.notified, sent.length], ["conflict", "message", undefined, 2]);
  assert.equal((await detailOf("plans#d1")).decision!.messageSet, true);
  await harness.behavior.setSettings({ decisionNotifyThread: "thr_router1" });
  // The write scope after the settings changed back; a card with nothing to answer has no writer to read it from.
  let scope = "";
  const live = async () => scope ||= (await harness.behavior.callRpc("detail", { ref: "plans#d1", refresh: true }) as TaskDetail).writer!.scope;

  // No second answer per round. The answer posts but the flag does not clear: the reply keeps
  // its request, says Reply finishes it, and the next Reply clears the flag without posting again.
  const answers = () => writes().filter(args => args[0] === "comment" && args[2]!.startsWith("--body=answer r:d1.r1")).length;
  reflag(30);
  writeFileSync(join(dir, "unset-fail"), "attention");
  let answered = answers();
  const beforePartial = sent.length;
  const same = { requestId: "req-part1", revision: 30, scope: await live() };
  const [stopped, concurrent] = await Promise.all([reply(same), reply({ ...same, body: "" })]);
  assert.deepEqual([stopped.routeRecorded, concurrent.notified, sent.length - beforePartial], [true, undefined, 2]);
  rmSync(join(dir, "unset-fail"));
  assert.deepEqual([stopped.status, stopped.posted, /press Reply again to finish/.test(stopped.message), answers() - answered], ["partial", "yes", true, 1]);
  const halfway = await detailOf("plans#d1");
  assert.deepEqual([halfway.decision?.answered, halfway.item?.attention], [true, "needs-help"]);
  // A clear that fails again: still posted, still to finish, never "nothing was written".
  writeFileSync(join(dir, "unset-fail"), "attention");
  const again1 = await reply({ requestId: "req-part1", revision: 30, scope: await live() });
  rmSync(join(dir, "unset-fail"));
  assert.deepEqual([again1.status, again1.posted, answers() - answered], ["partial", "yes", 1]);
  const finished = await reply({ ...same, body: "" });
  assert.deepEqual([finished.status, finished.posted, sent.length - beforePartial, answers() - answered], ["ok", "yes", 2, 1]);
  assert.match(finished.message, /Already routed/);
  // The flag cleared but not the message: the card offers its writer, and Reply clears the message only.
  reflag(40);
  writeFileSync(join(dir, "unset-fail"), "attention_msg");
  answered = answers();
  const half = await reply({ requestId: "req-part2", revision: 40, scope: await live() });
  rmSync(join(dir, "unset-fail"));
  assert.deepEqual([half.status, half.step], ["partial", "message"]);
  const left = await detailOf("plans#d1");
  assert.deepEqual([left.item?.attention, left.decision?.question, left.decision?.answered, left.writer !== null], [null, "Approve the lean plan (B)?", true, true]);
  let before = writes().length;
  const tidy = await reply({ requestId: "req-part3", revision: 41, attention: null, body: "", scope: await live() });
  assert.deepEqual([tidy.status, writes().slice(before).map(args => args.slice(0, 4).join(" ")), answers() - answered], ["ok", ["meta unset plans#d1 attention_msg"], 1]);
  // Nothing left to clear: refused.
  before = writes().length;
  const again = await reply({ requestId: "req-part4", revision: 42, attention: null, message: null, scope: await live() });
  assert.deepEqual([again.status, again.message, writes().length - before], ["conflict", "An answer for round 1 is already on the card.", 0]);
  // The decision thread answered in chat first (the race): this text is not posted, the flag clears, nobody is told.
  reflag(50, "1", { comments: [{ author: "cos", body: "answer r:d1.r1 · src chat\n> A", created_at: new Date().toISOString() }] });
  const sentBefore = sent.length;
  before = writes().length;
  const raced = await reply({ requestId: "req-race1", revision: 50, body: "B", scope: await live() });
  assert.deepEqual([raced.status, raced.posted, raced.message, writes().slice(before).map(args => args[0] + " " + args[1]), sent.length - sentBefore],
    ["ok", "no", "An answer for round 1 was already on the card (from chat), so this text was not posted; the flag is now cleared.", ["meta unset", "meta unset"], 0]);
  // Finishing under the chat's answer with no text: the flag clears, and nobody is told it was a button reply.
  reflag(55, "1", { comments: [{ author: "cos", body: "answer r:d1.r1 · src chat\n> A", created_at: new Date().toISOString() }] });
  const chatFinish = await reply({ requestId: "req-race2", revision: 55, body: "", scope: await live() });
  assert.deepEqual([chatFinish.status, chatFinish.posted, chatFinish.message, sent.length - sentBefore],
    ["ok", "no", "Flag cleared: the answer for round 1 on the card is from chat.", 0]);
  // A message of only spaces left after the flag cleared still offers the finish.
  reflag(57, "1", { comments: [{ author: "tester", body: "answer r:d1.r1 · src button\n> B", created_at: new Date().toISOString() }] });
  writeFileSync(join(dir, "decision.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "decision.json"), "utf8")), metadata: { attention_msg: "  ", "decision.round": "1" } }));
  const blank = await detailOf("plans#d1");
  assert.deepEqual([blank.decision?.question, blank.decision?.messageSet, blank.decision?.answered, blank.writer !== null], [null, true, true, true]);
  const untagged = await reply({ requestId: "req-untagged", revision: 57, attention: null, message: null, body: "", scope: await live() });
  assert.equal(untagged.status, "conflict");
  assert.equal((await detailOf("plans#d1")).decision!.messageSet, true);
  // A tagged button answer with no submission proof cannot authorize a clear on another page.
  const otherTab = { author: "tester", body: "answer r:d1.r1 · src button · req deadbeef\n> A", created_at: new Date().toISOString() };
  reflag(61, "1", { comments: [otherTab] });
  let sentAt = sent.length;
  const stale = await reply({ requestId: "req-stale1", revision: 61, body: "B", scope: await live() });
  assert.deepEqual([stale.status, stale.posted, sent.length - sentAt], ["conflict", "no", 0]);
  assert.equal((await detailOf("plans#d1")).item!.attention, "needs-help");
  // A chat answer and a clear that stops part way: partial, but this text is not posted, and nobody is told.
  reflag(63, "1", { comments: [{ author: "cos", body: "answer r:d1.r1 · src chat\n> A", created_at: new Date().toISOString() }] });
  writeFileSync(join(dir, "unset-fail"), "attention_msg");
  sentAt = sent.length;
  const chatPartial = await reply({ requestId: "req-chat3", revision: 63, body: "B", scope: await live() });
  rmSync(join(dir, "unset-fail"));
  assert.deepEqual([chatPartial.status, chatPartial.posted, /from chat\), so this text was not posted/.test(chatPartial.message), sent.length - sentAt], ["partial", "no", true, 0]);
  // A Finish that does nothing (this request's answer is there and nothing is left): no second notice.
  const ownTag = createHash("sha256").update("req-done1").digest("hex").slice(0, 8);
  writeFileSync(join(dir, "decision.json"), JSON.stringify({ revision: 65, metadata: { "decision.round": "1" },
    comments: [{ author: "tester", body: `answer r:d1.r1 · src button · req ${ownTag}\n> B`, created_at: new Date().toISOString() }] }));
  sentAt = sent.length;
  const noop = await reply({ requestId: "req-done1", revision: 65, attention: null, message: null, scope: await live() });
  assert.deepEqual([noop.status, noop.posted, noop.message, sent.length - sentAt], ["conflict", "yes", "An answer for round 1 is already on the card.", 0]);

  // A timeout before the comment lands. Exercise the shared Start a new reply flow
  // against a reloaded writer with a new scope and the same durable guard.
  const stateFile = join(dir, "decision.json");
  const ref = "plans#d1";
  const readCard = async () => await harness.behavior.callRpc("detail", { ref, refresh: true }) as TaskDetail;
  const submit = async ({ item, decision, writer }: TaskDetail) => {
    await drafts.send(ref, "reply", writer!.scope, async (draft, text) => {
      const input = replyInputOf(item!, decision!, writer!, draft, text);
      return await harness.behavior.callRpc("reply", input) as WriteResult;
    }, { target: targetFor(decision!) });
    return entryOf(ref).result!;
  };
  reflag(75);
  const unanswered = readFileSync(stateFile, "utf8");
  const firstCard = await readCard();
  drafts.edit(ref, "B\nkeep it small", firstCard.writer!.scope, targetFor(firstCard.decision!));
  const originalId = entryOf(ref).draft.requestId;
  const retryKeys = await bb.storage.kv.list("reply:");
  before = writes().length;
  sentAt = attempts.length;
  writeFileSync(join(dir, "comment-lost"), "before");
  const lost = await submit(firstCard);
  rmSync(join(dir, "comment-lost"));
  assert.deepEqual([lost.status, lost.posted, readFileSync(stateFile, "utf8")], ["unknown", "unknown", unanswered]);
  const [retryKey] = (await bb.storage.kv.list("reply:")).filter(key => !retryKeys.includes(key));
  assert.ok(retryKey);
  const saved = await bb.storage.kv.get<{ answer: string; question: string; retry: { tag: string; commentKey: string } }>(retryKey);
  assert.ok(saved);
  assert.match(saved.answer, /^[a-f0-9]{64}$/);
  assert.match(saved.question, /^[a-f0-9]{64}$/);
  assert.deepEqual(saved, {
    answer: saved.answer, question: saved.question, pending: false,
    retry: { tag: createHash("sha256").update(originalId).digest("hex").slice(0, 8), commentKey: writes()[before]![5]!.slice("bb-ktv-".length) },
  });
  ({ bb, harness } = await harness.lifecycle.reload(plugin));
  const retryCard = await readCard();
  scope = retryCard.writer!.scope;
  assert.notEqual(scope, firstCard.writer!.scope);
  assert.equal(retryCard.decision!.answered, false);
  drafts.startNew(ref, scope);
  const restartedDraft = entryOf(ref).draft;
  assert.notEqual(restartedDraft.requestId, originalId);
  assert.deepEqual(restartedDraft.priorRequestIds, [originalId]);
  const retryInput = replyInputOf(retryCard.item!, retryCard.decision!, retryCard.writer!, restartedDraft, restartedDraft.body);
  for (const change of ["answer", "question", "requester", "marker"]) {
    const state = JSON.parse(unanswered);
    if (change === "question") state.metadata.attention_msg = "Different question?";
    if (change === "requester") state.metadata["bb.thread"] = "thr_router1";
    if (change === "marker") state.comments = [{ author: "tester", body: "routed r:d1.r1 → thr_request1" }];
    writeFileSync(stateFile, JSON.stringify(state));
    const refused = await reply({ ...retryInput, binding: await binding(), message: state.metadata.attention_msg,
      body: change === "answer" ? "Different answer" : retryInput.body });
    assert.equal(refused.step, "preflight");
  }
  assert.deepEqual([writes().length - before, attempts.length - sentAt], [1, 0]);
  writeFileSync(stateFile, unanswered);
  const retried = await submit(retryCard);
  assert.deepEqual([retried.status, retried.notified, retried.receipt, attempts.length - sentAt], ["ok", "yes", "sent", 2]);
  // Exact original ledger tag, quote and --idempotency-key despite the new draft and scope.
  assert.deepEqual(writes()[before + 1], writes()[before]);
  assert.equal((await readCard()).comments.filter(c => c.body.startsWith("answer r:d1.r1")).length, 1);
  assert.equal(await bb.storage.kv.get(retryKey), undefined);

  // A first Reply whose answer lands but whose receipt is lost; then new write settings force a new
  // request; its Finish carries the old id, finds that answer as its own, posts nothing, clears the
  // flag, and delivers the original quote once.
  reflag(80);
  answered = answers();
  writeFileSync(join(dir, "comment-lost"), "");
  const lostFirst = await reply({ requestId: "req-lost1", revision: 80, scope: await live() });
  rmSync(join(dir, "comment-lost"));
  assert.deepEqual([lostFirst.status, lostFirst.posted, answers() - answered], ["unknown", "yes", 1]);
  type Card = { uid: string; metadata: Record<string, string>; comments: { author: string; body: string }[] };
  // Even a fresh page without the original request id cannot clear a replacement question.
  const original = readFileSync(stateFile, "utf8");
  const edits: ((card: Card) => void)[] = [
    card => { card.metadata.attention_msg = "Replacement question?"; },
    card => { card.metadata.attention_msg = "    Approve the lean plan (B)?"; },
    card => { card.metadata["bb.thread"] = "thr_router1"; },
    card => { card.comments[0]!.body += "\n> replacement"; },
    card => { card.comments[0]!.body = card.comments[0]!.body.replace("src button", "src chat"); },
    card => { card.comments[0]!.author = "other"; },
    card => { card.metadata["decision.options"] = "[]"; },
    card => { card.comments.push({ author: "other", body: "question r:d1.r1\nReplacement" }); },
  ];
  before = writes().length;
  sentAt = attempts.length;
  ({ bb, harness } = await harness.lifecycle.reload(plugin));
  scope = "";
  for (const edit of edits) {
    const changed = JSON.parse(original) as Card;
    edit(changed);
    writeFileSync(stateFile, JSON.stringify(changed));
    for (const priorRequestIds of [[], ["req-lost1"]]) {
      const refused = await reply({ requestId: "req-finish", priorRequestIds, revision: 80, scope: await live(), body: "", message: changed.metadata.attention_msg });
      assert.equal(refused.status, "conflict");
      assert.match(refused.message, /could not be verified/);
      assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")), changed);
      assert.equal((await detailOf("plans#d1")).decision!.recovery, undefined);
    }
  }
  // Even if another writer removes both fields, absence alone never authorizes recovery.
  const removed = JSON.parse(original) as Card;
  delete removed.metadata.attention;
  delete removed.metadata.attention_msg;
  writeFileSync(stateFile, JSON.stringify({ ...removed, revision: 82 }));
  const erased = await harness.behavior.callRpc("detail", { ref: "plans#d1", refresh: true }) as TaskDetail;
  assert.equal(erased.decision!.recovery, undefined);
  writeFileSync(stateFile, original);
  await harness.behavior.setSettings({ decisionNotifyProvider: "claude-code" });
  const changedSettings = await reply({ requestId: "req-new-tab", revision: 80, scope: await live(), body: "" });
  assert.match(changedSettings.message, /could not be verified/);
  assert.deepEqual([writes().length, attempts.length], [before, sentAt]);
  await harness.behavior.setSettings({ decisionNotifyProvider: "" });
  const oldScope = scope;
  await harness.behavior.setSettings({ attentionValues: "needs-help,stuck,later" });
  scope = "";
  assert.notEqual(await live(), oldScope);
  sentAt = sent.length;
  const recovered = await reply({ requestId: "req-lost2", body: "", priorRequestIds: ["req-lost1"], revision: 80, scope: await live() });
  assert.deepEqual([recovered.status, recovered.posted, answers() - answered, sent.length - sentAt],
    ["ok", "yes", 1, 2]);
  assert.match(sent[sentAt]!.input[0]!.text, /> B\n> keep it small/);
  await harness.behavior.setSettings({ attentionValues: "needs-help,stuck" });
  scope = "";

  // A concurrent question comment does not bump Kata's revision. A second page must
  // still stop before clearing the message, even though the flag clear already began.
  reflag(83);
  writeFileSync(join(dir, "comment-lost"), "");
  const another = await reply({ requestId: "req-other-page", revision: 83, scope: await live() });
  rmSync(join(dir, "comment-lost"));
  assert.equal(another.posted, "yes");
  const posted = JSON.parse(readFileSync(stateFile, "utf8")) as Card;
  sentAt = attempts.length;
  writeFileSync(join(dir, "unset-hold"), "");
  const finishing = reply({ requestId: "req-next-page", revision: 83, scope: await live(), body: "" });
  const deadline = Date.now() + 5_000;
  while (!writes().some(args => args[3] === "attention" && args.includes("83"))) {
    assert.ok(Date.now() < deadline, "expected a guarded attention clear");
    await delay(10);
  }
  writeFileSync(stateFile, JSON.stringify({ ...posted, comments: [...posted.comments, { author: "other", body: "question r:d1.r1\nChanged" }] }));
  rmSync(join(dir, "unset-hold"));
  const interrupted = await finishing;
  assert.deepEqual([interrupted.status, interrupted.step, attempts.length], ["conflict", "message", sentAt]);
  const remaining = JSON.parse(readFileSync(stateFile, "utf8")) as Card;
  assert.equal(remaining.metadata.attention_msg, posted.metadata.attention_msg);
  // With the original ledger restored, another page can finish safely. It cannot
  // claim the post or dispatch it as a side effect of clearing the remaining field.
  writeFileSync(stateFile, JSON.stringify({ ...remaining, comments: posted.comments }));
  const safe = await reply({ requestId: "req-last-page", revision: 84, attention: null, scope: await live(), body: "" });
  assert.deepEqual([safe.status, safe.posted, attempts.length], ["ok", "no", sentAt]);
  assert.match((await detailOf("plans#d1")).decision!.recovery!, /^[a-f0-9]{64}$/);

  // Comments Kata cut off could hide an answer: refused rather than risk a second one.
  reflag(60, "1", { truncated: true });
  before = writes().length;
  const cut = await reply({ requestId: "req-cut1", revision: 60, scope: await live() });
  assert.deepEqual([cut.status, /comments off/.test(cut.message), writes().length - before], ["error", true, 0]);


  // The configured limit holds the receipt independently of the requester's actual provider.
  const watch = async (value: string) => { await harness.behavior.setSettings({ decisionNotifyProvider: value }); scope = ""; };
  await watch("claude-code:studio");
  const lastSent = () => sent.at(-1)!;
  let revision = 90;
  const replyNow = async (requestId: string) => { reflag(revision); return await reply({ requestId, revision: revision++, scope: await live() }); };
  usage = { "codex-studio": { five: 100 }, "cc-studio": { five: 100, observedAt: 1 }, "cc-laptop": { five: 30, observedAt: 2 }, "cc-pool": { five: 10 } };
  const queued = await replyNow("req-limit1");
  const sendAt = resetsAt + 120_000;
  assert.deepEqual([queued.notified, queued.queuedUntil, queued.receipt, queued.receiptQueuedUntil, sent.at(-2)!.sendAt],
    ["yes", undefined, "queued", sendAt, undefined]);
  assert.deepEqual(lastSent(), { ...receipt, sendAt });
  assert.deepEqual([(await detailOf("plans#d1")).item?.attention, currentWriteResult(queued)], [null, queued]);
  assert.match(outcomeMessage(queued, at => at === sendAt ? "14:32" : "?"), /Receipt scheduled for 14:32/);
  chiefProvider = "codex";
  for (const setting of ["claude-code:studio", "codex:studio"]) {
    await watch(setting);
    const exempt = await replyNow(`req-codex-${revision}`);
    assert.deepEqual([exempt.notified, exempt.receipt, lastSent()], ["yes", "sent", receipt]);
  }
  await watch("claude-code:studio");
  chiefProvider = "claude-code";
  provider = "claude-code";
  // The requester's actual Sonnet window applies even though the receipt ignores it. A newer
  // reading on a different host with a misleading label cannot override the exact host id.
  usage = { "cc-studio": { five: 60, sonnet: 100 }, "cc-laptop": { observedAt: 2 } };
  const sonnetOnly = await replyNow("req-limit2");
  assert.deepEqual([sonnetOnly.notified, sonnetOnly.queuedUntil, sent.at(-2)!.sendAt, sonnetOnly.receipt, lastSent().sendAt],
    ["queued", sonnetResetsAt + 120_000, sonnetResetsAt + 120_000, "sent", undefined]);
  assert.match(outcomeMessage(sonnetOnly, () => "15:45"), /Requester scheduled for 15:45/);
  await watch("claude-code:studio:sonnet");
  const sonnetQueued = await replyNow("req-limit3");
  assert.deepEqual([sonnetQueued.receipt, lastSent().sendAt], ["queued", sonnetResetsAt + 120_000]);
  // Every account: each account's newest reading counts (Studio's 100% over Laptop's older 95%),
  // and the pool is full too, so it is queued; any reading that fails sends it now.
  await watch("claude-code");
  usage = { "cc-studio": { five: 100, observedAt: 2 }, "cc-laptop": { five: 95, observedAt: 1 }, "cc-pool": { five: 100 } };
  const allFull = await replyNow("req-limit4");
  assert.deepEqual([allFull.receipt, lastSent().sendAt], ["queued", sendAt]);
  usage["cc-laptop"] = { status: "error" };
  const oneFailed = await replyNow("req-limit5");
  assert.deepEqual([oneFailed.receipt, lastSent().sendAt], ["sent", undefined]);
  // Unknown usage sends now. An unconfirmed queue attempt never falls back to a second send.
  await watch("claude-code:studio");
  usage = { "cc-studio": { five: 100 } };
  usageDown = true;
  const unread = await replyNow("req-limit6");
  usageDown = false;
  assert.deepEqual([unread.notified, unread.queuedUntil], ["yes", undefined]);
  const beforeQueue = attempts.length;
  queueFails = true;
  const unqueued = await replyNow("req-limit7");
  queueFails = false;
  assert.deepEqual([unqueued.notified, unqueued.receipt, attempts.length - beforeQueue], ["failed", undefined, 1]);
  assert.doesNotMatch(unqueued.message, /private|keep it small/);
  // The destination moves while usage is read: nothing is sent, to either thread.
  let release = () => {};
  usageGate = new Promise(done => { release = done; });
  usageAsked = false;
  const sentBeforeMove = sent.length;
  const movingUsage = replyNow("req-limit8");
  while (!usageAsked) await delay(10);
  await harness.behavior.setSettings({ decisionNotifyThread: "thr_other1" });
  usageGate = null;
  release();
  const movedUsage = await movingUsage;
  assert.deepEqual([movedUsage.status, movedUsage.notified, sent.length - sentBeforeMove], ["ok", "failed", 0]);
  await harness.behavior.setSettings({ decisionNotifyThread: "thr_router1", decisionNotifyProvider: "" });
  scope = "";

  // The last card read, after usage, must still agree, including comments that don't change revision.
  const races: ((card: Card) => void)[] = [
    card => { card.metadata["bb.thread"] = "thr_router1"; },
    card => { card.metadata["decision.round"] = "2"; },
    card => { card.comments[0]!.author = "other"; },
    card => { card.comments[0]!.body += "\n> changed"; },
    ...["answer r:d1.r1 · src chat\n> A", "routed r:d1.r1 → thr_old", "applied r:d1.r1"].map(body =>
      (card: Card) => { card.comments.push({ author: "other", body }); }),
  ];
  const beforeRaces = attempts.length;
  for (const race of races) {
    duringUsage = () => {
      const card = JSON.parse(readFileSync(stateFile, "utf8")) as Card;
      race(card);
      writeFileSync(stateFile, JSON.stringify(card));
    };
    const raced = await replyNow(`req-race-${revision}`);
    assert.equal(raced.posted, "yes");
    assert.match(raced.message, /Nothing (?:was sent|resent)/);
  }
  for (requester of [undefined, "thr_request1\nthr_router1", "thr_missing", "thr_request1"]) {
    archived = requester === "thr_request1";
    const missing = await replyNow(`req-target-${revision}`);
    assert.deepEqual([missing.posted, missing.notified], ["yes", "failed"]);
  }
  archived = false;
  assert.equal(attempts.length, beforeRaces);

  requester = "thr_router1";
  usage = {};
  const wake = await replyNow("req-wake1");
  assert.deepEqual([wake.notified, wake.receipt, attempts.length - beforeRaces], ["yes", undefined, 1]);
  assert.equal(lastSent().input[0]!.text, "[decision] r:d1.r1 plans#d1\nRead the answer on the card.");
  requester = "thr_request1";
  busy = true;
  const queuedBusy = await replyNow("req-busy1");
  busy = false;
  assert.deepEqual([queuedBusy.notified, queuedBusy.queuedUntil, queuedBusy.receipt, queuedBusy.routeRecorded], ["queued", undefined, "queued", true]);
  badResult = true;
  const invalid = await replyNow("req-badresult");
  badResult = false;
  assert.deepEqual([invalid.notified, invalid.receipt, invalid.routeRecorded], ["failed", undefined, undefined]);

  // Kata lost the final unset response. A fresh show proves the write, so no Finish is needed.
  answered = answers();
  sentAt = attempts.length;
  writeFileSync(join(dir, "clear-lost"), "attention_msg");
  const lostClear = await replyNow("req-lost-clear");
  rmSync(join(dir, "clear-lost"));
  assert.deepEqual([lostClear.status, lostClear.notified, lostClear.receipt, answers() - answered, attempts.length - sentAt],
    ["ok", "yes", "sent", 1, 2]);
  assert.doesNotMatch(lostClear.message, /finish|again/i);
  assert.equal((await detailOf("plans#d1")).decision!.recovery, undefined);

  // Without a durable pending guard bb must not be called. A fresh read can offer delivery only.
  const kv = bb.storage.kv;
  const save = kv.set.bind(kv);
  kv.set = async (key, value) => {
    if (key.startsWith("reply:") && (value as { pending: boolean }).pending) throw new Error("unavailable");
    return save(key, value);
  };
  sentAt = attempts.length;
  const blocked = await replyNow("req-persist");
  kv.set = save;
  assert.deepEqual([blocked.posted, blocked.notified, attempts.length], ["yes", "failed", sentAt]);
  const ready = await detailOf("plans#d1");
  const recovery = ready.decision!.recovery;
  assert.match(recovery!, /^[0-9a-f]{64}$/);
  before = writes().length;
  const retry = { requestId: "req-deliver", recovery, revision: ready.item!.revision, scope: ready.writer!.scope, attention: null, message: null, body: "" };
  const [delivered, repeated] = await Promise.all([reply(retry), reply(retry)]);
  assert.deepEqual([delivered.notified, delivered.receipt, repeated.status, attempts.length - sentAt], ["yes", "sent", "conflict", 2]);
  assert.deepEqual(writes().slice(before).map(write => write[2]), ["--body=routed r:d1.r1 → thr_request1"]);

  // A change while saving the reservation is still caught before entering threads.send.
  kv.set = async (key, value) => {
    await save(key, value);
    if (key.startsWith("reply:") && (value as { pending: boolean }).pending) {
      const changed = JSON.parse(readFileSync(stateFile, "utf8")) as Card;
      changed.metadata["bb.thread"] = "thr_router1";
      writeFileSync(stateFile, JSON.stringify(changed));
    }
  };
  sentAt = attempts.length;
  const duringReservation = await replyNow("req-reservation");
  kv.set = save;
  assert.deepEqual([duringReservation.posted, duringReservation.notified, attempts.length], ["yes", "failed", sentAt]);

  // An ambiguous send, failed marker (actor rotated) or failed receipt cannot trigger another send on Finish.
  for (const failure of ["timeout", "marker", "receipt", "both"]) {
    const requestId = `req-fail-${failure}`;
    writeFileSync(join(dir, "unset-fail"), "attention");
    sendHangs = failure === "timeout";
    sendFails = failure === "receipt" || failure === "both" ? "thr_router1" : "";
    if (failure === "marker" || failure === "both") afterSend = () => writeFileSync(token, "other");
    const count = attempts.length;
    const priorKeys = await bb.storage.kv.list("reply:");
    const partial = await replyNow(requestId);
    assert.equal(partial.status, "partial");
    assert.deepEqual([partial.notified, partial.routeRecorded, partial.receipt], sendHangs
      ? ["failed", undefined, undefined] : ["yes", !afterSend, sendFails ? "failed" : "sent"]);
    assert.doesNotMatch(partial.message, /private|keep it small/);
    const expected = sendHangs ? 1 : 2;
    if (afterSend) rmSync(token);
    afterSend = undefined;
    sendHangs = false;
    sendFails = "";
    rmSync(join(dir, "unset-fail"));
    const keys = (await bb.storage.kv.list("reply:")).filter(key => !priorKeys.includes(key));
    assert.equal(keys.length, 1);
    assert.match(keys[0]!, /^reply:[0-9a-f]{64}$/);
    const guard = await bb.storage.kv.get<{ pending: boolean; answer: string; question: string }>(keys[0]!);
    assert.deepEqual(Object.keys(guard!).sort(), ["answer", "pending", "question"]);
    assert.equal(guard!.pending, true);
    assert.match(guard!.answer, /^[0-9a-f]{64}$/);
    assert.match(guard!.question, /^[0-9a-f]{64}$/);
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    scope = "";
    if (failure === "timeout") {
      // A missing answer is never permission to replay an uncertain bb dispatch.
      const posted = readFileSync(stateFile, "utf8");
      writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(posted), comments: [] }));
      const afterTimeout = writes().length;
      const refused = await reply({ requestId: "req-ambiguous", priorRequestIds: [requestId], revision: revision - 1, scope: await live() });
      assert.deepEqual([refused.step, writes().length, attempts.length - count], ["preflight", afterTimeout, 1]);
      writeFileSync(stateFile, posted);
    }
    const done = await reply({ requestId: "req-reloaded", priorRequestIds: [requestId], revision: revision - 1, scope: await live(), body: "" });
    assert.deepEqual([done.posted, done.status, attempts.length - count], ["yes", "ok", expected]);
    if (failure === "receipt") assert.equal(await bb.storage.kv.get(keys[0]!), undefined);
    else {
      assert.match(done.message, /unconfirmed/);
      assert.equal((await detailOf("plans#d1")).decision!.recovery, "unconfirmed");
    }
  }
  assert.doesNotMatch(logs.join("\n"), /private|annotated line|keep it small|lean plan/i);

  // The ledger header is editable. Neither a missing/replaced tag nor rewriting
  // the button answer as chat may hide an outstanding proof from a fresh page.
  for (const field of ["attention", "attention_msg"]) {
    writeFileSync(join(dir, "unset-fail"), field);
    const requestId = `req-header-${field.replace("_", "-")}`;
    const partial = await replyNow(requestId);
    rmSync(join(dir, "unset-fail"));
    assert.deepEqual([partial.status, partial.routeRecorded], ["partial", true]);
    const original = JSON.parse(readFileSync(stateFile, "utf8")) as Card & { revision: number };
    const attemptCount = attempts.length;
    const writeCount = writes().length;
    const attention = original.metadata.attention ?? null;
    for (const source of ["button", "button · req deadbeef", "chat", "chat · req deadbeef"]) {
      const changed = structuredClone(original);
      changed.comments[0]!.body = changed.comments[0]!.body.replace(/src button · req [0-9a-f]{8}/, `src ${source}`);
      if (source !== "button · req deadbeef") {
        changed.metadata.attention_msg = "Replacement question?";
        changed.revision++;
      }
      writeFileSync(stateFile, JSON.stringify(changed));
      ({ bb, harness } = await harness.lifecycle.reload(plugin));
      scope = "";
      const refused = await reply({ requestId: "req-fresh", revision: changed.revision, scope: await live(),
        attention, message: changed.metadata.attention_msg, body: "" });
      assert.deepEqual([refused.status, writes().length, attempts.length], ["conflict", writeCount, attemptCount]);
      assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")), changed);
    }
    writeFileSync(stateFile, JSON.stringify(original));
    const retry = await reply({ requestId: "req-retry", priorRequestIds: [requestId], revision: original.revision,
      attention, scope: await live(), body: "" });
    assert.deepEqual([retry.status, retry.posted, attempts.length], ["ok", "yes", attemptCount]);
  }

  // Accepted and marked, but still flagged. The marker suppresses a resend and
  // the guard must survive reads and reloads to protect the unfinished clears.
  const priorKeys = await bb.storage.kv.list("reply:");
  writeFileSync(join(dir, "unset-fail"), "attention");
  const partial = await replyNow("req-restart1");
  rmSync(join(dir, "unset-fail"));
  assert.equal(partial.routeRecorded, true);
  const routed = JSON.parse(readFileSync(stateFile, "utf8")) as Card & { revision: number };
  const prior = attempts.length;
  before = writes().length;
  ({ bb, harness } = await harness.lifecycle.reload(plugin));
  scope = "";
  const finish = { requestId: "req-new-page", revision: routed.revision, scope: await live(), body: "" };
  const keys = (await bb.storage.kv.list("reply:")).filter(key => !priorKeys.includes(key));
  assert.equal(keys.length, 1);
  for (const edit of edits) {
    const changed = structuredClone(routed);
    edit(changed);
    writeFileSync(stateFile, JSON.stringify(changed));
    const refused = await reply({ ...finish, message: changed.metadata.attention_msg });
    assert.equal(refused.status, "conflict");
    assert.deepEqual(JSON.parse(readFileSync(stateFile, "utf8")), changed);
  }
  writeFileSync(stateFile, JSON.stringify(routed));
  // A new host without the original KV cannot use the marker as proof, even with the old id.
  const restarted = host();
  await plugin(restarted.bb);
  const detail = await restarted.harness.behavior.callRpc("detail", { ref: "plans#d1" }) as TaskDetail;
  const resumed = await restarted.harness.behavior.callRpc("reply", {
    ref: "plans#d1", binding: detail.decision!.binding, requestId: "req-restart2", priorRequestIds: ["req-restart1"], scope: detail.writer!.scope,
    actor: "tester", attentionKey: "attention", revision: detail.item!.revision, attention: detail.item!.attention,
    message: detail.decision!.question, round: 1, body: "",
  }) as WriteResult;
  assert.deepEqual([resumed.status, writes().length, attempts.length], ["conflict", before, prior]);
  await restarted.harness.lifecycle.dispose();
  const remove = bb.storage.kv.delete.bind(bb.storage.kv);
  bb.storage.kv.delete = async () => { throw new Error("unavailable"); };
  const verified = await reply(finish);
  bb.storage.kv.delete = remove;
  assert.deepEqual([verified.status, verified.posted, attempts.length], ["ok", "no", prior]);
  const completed = readFileSync(stateFile, "utf8");
  assert.ok(await bb.storage.kv.get(keys[0]!));
  // Reopening the same round cannot reuse the completed submission, even for identical text.
  reflag(revision + 5, "1", { uid: routed.uid, comments: routed.comments });
  const reopenedCard = readFileSync(stateFile, "utf8");
  before = writes().length;
  const leftover = await reply({ ...finish, revision: revision + 5 });
  assert.deepEqual([leftover.status, writes().length, attempts.length], ["conflict", before, prior]);
  // Reading the completed ledger retries cleanup. The marker alone still cannot authorize Finish.
  writeFileSync(stateFile, completed);
  await harness.behavior.callRpc("detail", { ref: "plans#d1", refresh: true });
  assert.equal(await bb.storage.kv.get(keys[0]!), undefined);
  writeFileSync(stateFile, reopenedCard);
  const reopened = await reply({ ...finish, revision: revision + 5 });
  assert.deepEqual([reopened.status, writes().length, attempts.length], ["conflict", before, prior]);

  // A card on another round, a changed card, or an item that is no decision card writes nothing.
  reflag(20, "2");
  before = writes().length;
  const otherRound = await reply({ requestId: "req-reply3", revision: 20, scope: await live() });
  assert.deepEqual([otherRound.status, otherRound.step, writes().length - before], ["conflict", "preflight", 0]);
  reflag(21, "x");
  const noRound = await reply({ requestId: "req-reply7", revision: 21, scope: await live() });
  assert.deepEqual([noRound.status, /round cannot be read/.test(noRound.message), writes().length - before], ["conflict", true, 0]);
  reflag(20, "2");
  const changed = await reply({ requestId: "req-reply4", revision: 19, round: 2, scope: await live() });
  assert.deepEqual([changed.status, writes().length - before], ["conflict", 0]);
  const notACard = await reply({ ref: "acme#a1", requestId: "req-reply5", revision: 7, message: "Pick the rollout date", scope: await live() });
  assert.deepEqual([notACard.status, notACard.message, writes().length - before], ["conflict", "This is no longer an open decision card. Nothing was written.", 0]);

  // Without decisionNotifyThread nobody is told.
  await harness.behavior.setSettings({ decisionNotifyThread: "" });
  const quietWriter = (await detailOf("plans#d1")).writer!;
  const sentSoFar = sent.length;
  const quiet = await reply({ requestId: "req-reply6", revision: 20, round: 2, scope: quietWriter.scope });
  assert.deepEqual([quiet.status, quiet.notified, sent.length - sentSoFar], ["ok", "off", 0]);
  reflag(100, "1", { comments: [otherTab] });
  const quietFinish = await reply({ requestId: "req-quiet", body: "", revision: 100, scope: quietWriter.scope });
  assert.deepEqual([quietFinish.status, quietFinish.posted, attempts.length], ["ok", "no", prior]);
  await harness.lifecycle.dispose();
});
