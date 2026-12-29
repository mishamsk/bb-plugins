import { test } from "node:test";
import assert from "node:assert/strict";
import { issueSchema, listPageSchema, type KataIssue, type KataList } from "../kata.ts";
import { buildBoard, classifyThread, initiativeIndex, type ThreadRow } from "../model.ts";
import { parseConfig } from "../settings.ts";
import { parseDysk } from "../disk/dysk.ts";
import { webLinks } from "bb-kata-decision-card/web.ts";
import { copyRef, readState, tasksLinks } from "../ui/format.ts";

const config = parseConfig({
  initiativeLabel: "initiative", excludedLabels: "scratch",
  laneKey: "lane", laneNowValue: "now", laneNextValue: "next", rankKey: "rank",
  stageKey: "stage", appetiteKey: "appetite", hillKey: "hill", hillUphillValue: "up", hillDownhillValue: "down",
  threadKey: "thread", attentionKey: "attention", attentionValues: "needs-human,help-wanted,on-hold", attentionMessageKey: "attention_msg",
});

const issue = (ref: string, fields: Record<string, unknown> = {}): KataIssue => issueSchema.parse({
  qualified_id: ref, short_id: ref.split("#")[1], title: `Title ${ref}`, labels: ["initiative"], metadata: {}, ...fields,
});
const list = (issues: KataIssue[]): KataList => ({ issues, truncated: false, total: null });
const root = (ref: string, metadata = {}) => issue(ref, { metadata: { lane: "now", ...metadata } });

test("ranked roots, partial totals, unplaced requests and stalls use only visible issue identities", () => {
  const parent = { qualified_id: "acme#one" };
  const request = issue("tools#ask", { uid: "ask", labels: [], parent: { qualified_id: "lost#parent" }, metadata: { attention: "needs-human" } });
  const issues = [
    root("acme#two", { rank: "12 invalid", attention: "on-hold", "plan.site": "https://example.com/roadmap" }),
    issue("acme#one", { metadata: { lane: "now", rank: 1, "plan.site": "example.com/roadmap" }, child_counts: { open: 3, total: 3 } }),
    issue("tools#kid", { labels: [], parent, metadata: { attention: "help-wanted" } }),
    issue("tools#excluded", { labels: ["scratch"], parent, metadata: { attention: "needs-human" } }),
    issue("tools#deep", { labels: [], parent: { qualified_id: "tools#excluded" }, metadata: { attention: "needs-human" } }),
    request, request, issue("tools#other", { labels: [], metadata: { attention: "on-hold" } }),
  ];
  const board = buildBoard({ config, fetchedAt: 1, index: initiativeIndex(config, list(issues)), threads: new Map() });
  assert.deepEqual(board.now.map(item => [item.ref, item.blocked, item.totals.partial]), [["acme#one", false, true], ["acme#two", true, false]]);
  assert.equal(board.now[0].totals.stalled, 1);
  // Only an absolute http or https plan.site becomes the card's site link.
  assert.deepEqual(board.now.map(item => item.site), [null, "https://example.com/roadmap"]);
  assert.deepEqual(board.requests.map(row => row.itemRef), ["tools#ask"]);
  assert.deepEqual(board.standalone.map(row => [row.ref, row.missingParent]), [["tools#ask", "lost#parent"], ["tools#other", null]]);
  assert.deepEqual(board.other.map(row => row.itemRef), ["tools#other"]);
  assert.deepEqual([board.summary.blocked, board.summary.needsYou], [3, 1]);
});

test("a nested coordinator counts once for input even when its parent also sees the wait", () => {
  // A nested coordinator may also show up in its parent’s worker read.
  const threads = new Map([
    ["thr_lead", { threadId: "thr_lead", title: "Lead", status: "waiting" as const, detail: "Worker “Nested” is waiting for your input.", waitingThreadId: "thr_nested" }],
    ["thr_nested", { threadId: "thr_nested", title: "Nested", status: "waiting" as const, detail: null }],
  ]);
  const board = buildBoard({
    config, fetchedAt: 1, threads,
    workerWaits: new Map([["thr_lead", [{ threadId: "thr_nested", title: "Nested" }]]]),
    index: initiativeIndex(config, list([root("acme#lead", { thread: "thr_lead" }), root("acme#nested", { thread: "thr_nested" })])),
  });
  assert.deepEqual(board.requests.map(entry => [entry.initiativeRef, entry.signal, entry.threadId]), [["acme#nested", "waiting for input", "thr_nested"]]);
  assert.deepEqual([board.summary.waiting, board.summary.blocked, board.summary.needsYou], [2, 0, 1]);
});

test("parses Kata list envelopes", () => {
  assert.deepEqual(listPageSchema.parse({ kata_api_version: 1, issues: null }).issues, []);
  assert.throws(() => listPageSchema.parse({}));
  assert.throws(() => listPageSchema.parse({ error: { message: "nope" } }));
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
  assert.equal(status({ status: "pending", runtime: { displayStatus: "pending" } }), "queued");
  assert.equal(status({}, "Done.\n\nShould I merge it?**"), "question");
  assert.equal(status({ lastReadAt: 30 }, "Should I merge it?"), "idle");
  assert.equal(status({}, "Is this right?\n\nMerged."), "idle");
  // Workers: a waiting one outranks everything but the coordinator's own question and failure;
  // a running one makes an idle coordinator running, ahead of a possible question.
  const withWorkers = (fields: Partial<ThreadRow>, workers: { running: number; waiting: { threadId: string; title: string | null }[] } | null, output?: string) =>
    classifyThread("thr_a", row(fields), { workers, output });
  const waitingWorker = { running: 0, waiting: [{ threadId: "thr_w", title: null }, { threadId: "thr_v", title: "Docs" }] };
  assert.deepEqual([withWorkers({}, waitingWorker).status, withWorkers({}, waitingWorker).detail], ["waiting", "2 workers are waiting for your input."]);
  assert.equal(withWorkers({ status: "error", runtime: { displayStatus: "error" } }, waitingWorker).status, "failed");
  assert.deepEqual([withWorkers({}, { running: 1, waiting: [] }).status, withWorkers({}, { running: 1, waiting: [] }).detail], ["running", "1 worker running"]);
  assert.equal(withWorkers({}, { running: 1, waiting: [] }, "Should I merge it?").status, "running");
  const background = { activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 2, activeWorkflowCount: 0 } };
  assert.deepEqual([withWorkers(background, { running: 1, waiting: [] }).status, withWorkers(background, { running: 1, waiting: [] }).detail],
    ["running", "1 worker running · 2 background tasks"]);
  assert.equal(withWorkers({}, null).status, "unknown");
  assert.equal(withWorkers({ status: "active", runtime: { displayStatus: "active" } }, null).status, "running");
});

test("parses dysk output: the machine's own disk, merged mounts and the mount filter", () => {
  const entry = (mount: string, fields: Record<string, unknown> = {}) => ({
    "mount-point": mount, fs: "/dev/sda1", "fs-type": "ext4", disk: { type: "SSD", removable: false }, bound: false, remote: false, unreachable: false,
    stats: { blocks: 100, bavail: 25, bused: 75, bsize: 4096 }, ...fields,
  });
  const text = `[user@host] noise before\n${JSON.stringify([
    // Root storage counts even when its disk says removable (a machine booting from USB).
    entry("/", { disk: { type: "remov", removable: true } }), entry("/srv/root-again"),
    // Root-reserved blocks: 10 free but only 5 available, so 95% is used, as df reports it.
    entry("/mnt/backup", { fs: "/dev/sdb1", disk: { type: "HDD", removable: false }, stats: { blocks: 100, bfree: 10, bavail: 5, bused: 90, bsize: 4096 } }),
    entry("/media/card", { fs: "/dev/sdc1", disk: { type: "remov", removable: true } }),
    entry("/bind", { fs: "/dev/sdd1", bound: true }), entry("/net", { fs: "host:/x", "fs-type": "nfs", remote: true }), entry("/gone", { fs: "/dev/sde1", unreachable: true }),
  ])}\nprompt$`;
  assert.deepEqual(parseDysk(text).map(fs => [fs.mount, fs.diskType, fs.sizeBytes, fs.availBytes, fs.usedPercent]), [
    ["/", "remov", 409600, 102400, 75],
    ["/mnt/backup", "HDD", 409600, 20480, 95],
  ]);
  assert.deepEqual(parseDysk(text, ["/mnt/backup"]).map(fs => fs.mount), ["/mnt/backup"]);
  // A listed mount is shown even on a removable disk; a remote one never is.
  assert.deepEqual(parseDysk(text, ["/media/card", "/net"]).map(fs => fs.mount), ["/media/card"]);
});

test("on macOS counts only the system disk's container, once, and leaves /Volumes out unless listed", () => {
  const apfs = (mount: string, fs: string, fields: Record<string, unknown> = {}) => ({
    "mount-point": mount, fs, "fs-type": "APFS", disk: { type: "SSD", removable: false }, bound: false, remote: false, unreachable: false,
    stats: { blocks: 1000, bavail: 400, bused: 600, bsize: 4096 }, ...fields,
  });
  const text = JSON.stringify([
    // One container, as `dysk --all` lists it: its free space is shared, so it counts once.
    apfs("/", "/dev/disk3s1s1", { stats: { blocks: 1000, bavail: 400, bused: 20, bsize: 4096 } }),
    apfs("/System/Volumes/Data", "/dev/disk3s5", { disk: { type: "remov", removable: true } }),
    apfs("/System/Volumes/VM", "/dev/disk3s6"),
    apfs("/Volumes/External", "/dev/disk8s1", { stats: { blocks: 5000, bavail: 4000, bused: 1000, bsize: 4096 } }),
    // A network Time Machine backup: the share is remote, its disk image a local volume on a removable disk.
    apfs("/Volumes/.timemachine/nas._smb._tcp.local./ABC/timemachine", "//user@nas/timemachine", { "fs-type": "smbfs", disk: null, remote: true }),
    apfs("/Volumes/Backups of Laptop", "/dev/disk5s1", { disk: { type: "remov", removable: true }, stats: { blocks: 9000, bavail: 900, bused: 8100, bsize: 4096 } }),
    apfs("/Volumes/com.apple.TimeMachine.localsnapshots/Backups.backupdb/x", "com.apple.TimeMachine.2026-01-01@/dev/disk7"),
  ]);
  assert.deepEqual(parseDysk(text).map(fs => [fs.mount, fs.availBytes]), [["/", 400 * 4096]]);
  assert.deepEqual(parseDysk(text, ["/System/Volumes/Data", "/Volumes/External"]).map(fs => fs.mount), ["/System/Volumes/Data", "/Volumes/External"]);
});

test("never presents kept data as current while a read runs or after it failed", () => {
  const state = (hasData: boolean, error: boolean, isFetching: boolean, isLoading = false) => readState({ hasData, error, isLoading, isFetching });
  assert.deepEqual([state(false, false, true, true), state(false, true, false), state(true, false, false), state(true, false, true), state(true, true, false)],
    ["loading", "error", "current", "refreshing", "stale"]);
});

test("Needs you links each request to its exact ticket, even with the same short ID in two projects", () => {
  const metadata = { attention: "needs-human" };
  const issues = [
    issue("acme#ask", { uid: "uid-acme", labels: ["decision"], metadata }),
    issue("tools#ask", { uid: "uid-tools", labels: [], metadata }),
  ];
  const board = buildBoard({ config, fetchedAt: 1, index: initiativeIndex(config, list(issues)), threads: new Map() });
  const entries = [...board.decisions, ...board.requests];
  const links = tasksLinks(["view", "detail"], entries);
  assert.deepEqual(entries.map(entry => links.review(entry).href), [
    "/plugins/kata-task-view/tasks/decisions/acme%23ask/uid-acme",
    "/plugins/kata-task-view/tasks/blocked/tools%23ask/uid-tools",
  ]);
  assert.deepEqual(board.standalone.map(item => links.item?.(item.ref, item.uid)), [null, null]);
  // An initiative opens All tasks filtered to it, as its tree; a ready task opens there among the ready ones; other work by itself.
  assert.equal(links.tasks?.("acme#i1"), "/plugins/kata-task-view/tasks/all/initiative=acme%23i1");
  assert.equal(links.ready?.("tools#r1", "uid-ready"), "/plugins/kata-task-view/tasks/all/state=ready/tools%23r1/uid-ready");
  assert.equal(links.item?.("tools#d2", "uid-d2"), "/plugins/kata-task-view/tasks/all/tools%23d2/uid-d2");

  for (const entry of entries) {
    const missing = tasksLinks([], entries).review(entry);
    assert.equal(missing.href, null);
    assert.match(missing.message!, /Install or enable/);
    const incomplete = links.review({ ...entry, uid: null });
    assert.equal(incomplete.href, null);
    assert.match(incomplete.message!, /Refresh/);
  }
  assert.equal(links.review({ ...board.decisions[0], ref: "ask" }).href, null);
});

test("plain questions and task titles link only web URLs, including fragments and balanced parentheses", () => {
  const text = "Check https://example.org/#answers → see (http://example.test/a(b)). <b>javascript:alert(1)</b> https://.";
  assert.deepEqual([...webLinks(text)].map(link => link.href), ["https://example.org/#answers", "http://example.test/a(b)"]);
});

test("lists accounts at their 5-hour limit until the window resets", async () => {
  const { fiveHourLimitsReached } = await import("../ui/format.ts");
  const now = Date.parse("2026-01-01T12:00:00Z");
  const window = (kind: string, usedPercent: number | null, resetsAt: string | null) => ({ id: kind, label: kind, kind, usedPercent, resetsAt });
  const account = (key: string, windows: ReturnType<typeof window>[], machines = ["Laptop"], status = "ok") => ({
    key, providerId: "acme", label: `Acme ${key}`, planLabel: null, status, message: null, windows, machines, failures: [], observedAt: now,
  });
  const limits = fiveHourLimitsReached([
    account("a", [window("five-hour", 100, "2026-01-01T13:12:30Z"), window("weekly", 40, "2026-01-05T00:00:00Z")], ["Laptop", "Desktop"]),
    account("b", [window("five-hour", 100, null)], ["Laptop", "Desktop", "Server"]),
    account("c", [window("five-hour", 99, "2026-01-01T13:00:00Z")]),
    account("d", [window("five-hour", 100, "2026-01-01T11:59:00Z")]), // reset already
    account("e", [window("weekly", 100, "2026-01-02T00:00:00Z")]), // not the 5-hour window
    account("f", [window("five-hour", 100, "2026-01-01T13:00:00Z")], ["Laptop"], "error"),
  ], now);
  assert.deepEqual(limits.map(limit => [limit.key, limit.machines, limit.resetsIn]), [
    ["a", "Laptop · Desktop", "1h 12m"],
    ["b", "3 machines", null],
  ]);
});

test("Ready ranks tasks by priority across projects under the nearest initiative", () => {
  const parent = { qualified_id: "acme#now" };
  const task = (ref: string, fields = {}) => issue(ref, { parent, labels: [], priority: 1, ...fields });
  const tasks = [
    task("lib#high", { priority: 0, parent: { qualified_id: "lib#parent" } }),
    task("acme#current"), task("acme#another"), task("acme#ask", { metadata: { attention: "needs-human" } }),
    task("acme#card", { labels: ["decision"] }), task("lib#hidden", { labels: ["scratch"], priority: 0 }),
    task("acme#nested", { labels: ["initiative"], priority: 0, metadata: { lane: "next" } }),
  ];
  const board = buildBoard({
    config, fetchedAt: 1, threads: new Map(), ready: list(tasks),
    index: initiativeIndex(config, list([root("acme#now"), task("lib#parent"), ...tasks])),
  });
  assert.deepEqual(board.now[0].ready?.map(item => item.ref), ["lib#high", "acme#another"]);
  assert.equal(board.next[0].parent, "acme#now");
  assert.deepEqual([board.now[0].totals.needsYou, board.summary.needsYou], [1, 1]);
});

test("the copy button copies the qualified ref without setting off the link or row around it", async () => {
  const calls: string[] = [];
  const event = { preventDefault: () => { calls.push("prevent"); }, stopPropagation: () => { calls.push("stop"); } };
  const write = (ok: boolean) => async ({ text }: { text: string }) => { calls.push(text); return ok; };
  assert.equal(await copyRef(event, "acme#ab12", write(true)), "copied");
  assert.deepEqual(calls, ["prevent", "stop", "acme#ab12"]);
  assert.equal(await copyRef(event, "acme#ab12", write(false)), "failed");
});
