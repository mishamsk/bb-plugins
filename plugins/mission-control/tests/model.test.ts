import { test } from "node:test";
import assert from "node:assert/strict";
import { issueSchema, listPageSchema, parseShow, type KataIssue, type KataList } from "../kata.ts";
import { buildBoard, classifyThread, sortByRank, type ThreadRow } from "../model.ts";
import { parseConfig } from "../settings.ts";
import { parseDysk } from "../disk/dysk.ts";
import { readState } from "../ui/format.ts";

const config = parseConfig({
  project: "acme", initiativeLabel: "initiative", excludedLabels: "scratch",
  laneKey: "lane", laneNowValue: "now", laneNextValue: "next", rankKey: "rank",
  stageKey: "stage", appetiteKey: "appetite", hillKey: "hill", hillUphillValue: "up", hillDownhillValue: "down",
  threadKey: "thread", attentionKey: "attention", attentionValues: "help-wanted,on-hold", attentionMessageKey: "attention_msg",
});

const issue = (ref: string, fields: Record<string, unknown> = {}): KataIssue => issueSchema.parse({
  qualified_id: ref, short_id: ref.split("#")[1], title: `Title ${ref}`, labels: ["initiative"], metadata: {}, ...fields,
});
const link = (from: string, to: string, status = "open") => ({ type: "parent", from: { qualified_id: from, status }, to: { qualified_id: to, status: "open" } });
const list = (issues: KataIssue[]): KataList => ({ issues, truncated: false, total: null });
/** `kata show --json` as kata prints it: the subject has no qualified_id and its web_url is top level. */
const show = (ref: string, fields: { links?: unknown[]; children?: unknown[] } = {}) => parseShow({
  kata_api_version: 1, web_url: `https://kata.example/${ref}`, comments: [], labels: [],
  issue: { uid: "01J0", short_id: ref.split("#")[1], title: `Title ${ref}`, status: "open", metadata: {} },
  links: [], children: [], ...fields,
}, ref);

test("ranks ascending, puts unranked last and drops excluded labels", () => {
  const sorted = sortByRank([
    issue("acme#c"), issue("acme#d", { metadata: { rank: "12 invalid" } }),
    issue("acme#b", { metadata: { rank: "2000" } }), issue("acme#a", { metadata: { rank: 1000 } }),
  ], "rank");
  assert.deepEqual(sorted.map(item => item.short_id), ["a", "b", "c", "d"]);

  const board = buildBoard({
    config, fetchedAt: 1, shows: new Map(), attention: [], threads: new Map(), counters: { triage: null, decay: null },
    now: list([issue("acme#x", { labels: ["initiative", "scratch"] }), issue("acme#y")]),
    next: list([]),
  });
  assert.deepEqual(board.now.map(item => item.ref), ["acme#y"]);
  assert.equal(board.summary.unstaffed, 1);
});

test("maps custom attention flags but keeps child stalls and dependencies off the initiative", () => {
  const shows = new Map([
    ["acme#one", show("acme#one", {
      links: [link("acme#kid", "acme#one"), link("other#remote", "acme#one", "closed"), link("acme#one", "acme#parent")],
      children: [
        issue("acme#kid", { parent: { qualified_id: "acme#one" }, blocked_by: [{ qualified_id: "acme#dep", status: "open" }] }),
        // Closed or excluded children never count as blocked.
        issue("acme#donekid", { status: "closed", parent: { qualified_id: "acme#one" }, blocked_by: [{ qualified_id: "acme#dep", status: "open" }] }),
        issue("acme#hiddenkid", { labels: ["scratch"], parent: { qualified_id: "acme#one" }, blocked_by: [{ qualified_id: "acme#dep", status: "open" }] }),
      ],
    })],
    ["acme#two", show("acme#two")],
  ]);
  const now = list([
    issue("acme#one", { metadata: { rank: "1", thread: "thr_one", hill: "up", stage: "building", appetite: "M" } }),
    issue("acme#two", { metadata: { rank: "2" }, blocked_by: [{ qualified_id: "acme#done", status: "closed" }] }),
  ]);
  const attention = [{ value: "help-wanted", issues: [
    issue("acme#two", { metadata: { attention_msg: "Pick a vendor" } }),
    issue("acme#grandkid", { labels: [], parent: { qualified_id: "acme#kid" } }),
    issue("acme#stray", { labels: [] }),
    issue("acme#hidden", { labels: ["scratch"] }),
    // Decision cards need you: under their initiative (here a Next one), or under none; never as blockers.
    issue("acme#card1", { labels: ["decision"], parent: { qualified_id: "acme#nextone" }, metadata: { attention_msg: "Pick A or B?" } }),
    issue("acme#card2", { labels: ["decision"] }),
    issue("acme#card3", { labels: ["decision", "scratch"] }),
    // Outside the initiative project the label does not make a card: the task view would not show it as one.
    issue("tools#card5", { labels: ["decision"] }),
  ] }, { value: "on-hold", issues: [issue("acme#nextone", { labels: [] }), issue("acme#card4", { labels: ["decision"], parent: { qualified_id: "acme#one" } })] }];
  const threads = new Map([["thr_one", { threadId: "thr_one", title: "Coordinator", status: "running" as const, detail: null }]]);

  const board = buildBoard({
    config, now, shows, attention, threads, fetchedAt: 1, counters: { triage: 2, decay: 0 },
    next: list([issue("acme#nextone", { metadata: { stage: "shaped" } }), issue("acme#nexttwo", { blocked_by: [{ qualified_id: "acme#dep" }] })]),
  });

  const [one, two] = board.now;
  assert.deepEqual(one!.children, { open: 2, closed: 2, total: 4 });
  assert.deepEqual(one!.hill, { raw: "up", direction: "up" });
  assert.equal(one!.coordinator?.status, "running");
  assert.equal(two!.coordinator, null);
  assert.deepEqual(board.blocked.map(entry => [entry.initiativeRef, entry.signal, entry.itemRef]), [
    ["acme#one", "help-wanted", "acme#grandkid"],
    ["acme#two", "help-wanted", "acme#two"],
    ["acme#nextone", "on-hold", "acme#nextone"],
  ]);
  assert.equal(board.blocked.find(entry => entry.itemRef === "acme#two")!.reason, "Pick a vendor");
  assert.equal(board.blocked.find(entry => entry.itemRef === "acme#nextone")!.lane, "next");
  assert.deepEqual(board.other.map(entry => entry.itemRef), ["acme#stray", "tools#card5"]);
  assert.equal(one!.blocked, false);
  assert.equal(two!.blocked, true);
  assert.deepEqual(board.next.map(item => item.blocked), [true, false]);
  assert.deepEqual(board.summary, { inFlight: 2, running: 1, waiting: 0, failed: 0, idle: 0, unstaffed: 1, other: 0, blocked: 5, needsYou: 3 });
  // Now's initiatives first, then Next's, then cards under neither.
  assert.deepEqual(board.decisions.map(entry => [entry.ref, entry.initiativeRef, entry.lane, entry.question]), [
    ["acme#card4", "acme#one", "now", null],
    ["acme#card1", "acme#nextone", "next", "Pick A or B?"],
    ["acme#card2", null, null, null],
  ]);

  // A card whose attention value could not be read now is carried from the last good board.
  const carried = buildBoard({
    config, now, shows, threads, fetchedAt: 2, counters: { triage: null, decay: null }, next: list([]),
    attention: [{ value: "help-wanted", issues: [] }], carriedDecisions: [board.decisions[0]!],
  });
  assert.deepEqual([carried.decisions.map(entry => entry.ref), carried.summary.needsYou], [["acme#card4"], 1]);
});

test("a nested coordinator counts once for input even when its parent also sees the wait", () => {
  // A nested coordinator may also show up in its parent’s worker read.
  const threads = new Map([
    ["thr_lead", { threadId: "thr_lead", title: "Lead", status: "waiting" as const, detail: "Worker “Nested” is waiting for your input.", waitingThreadId: "thr_nested" }],
    ["thr_nested", { threadId: "thr_nested", title: "Nested", status: "waiting" as const, detail: null }],
  ]);
  const board = buildBoard({
    config, fetchedAt: 1, shows: new Map(), attention: [], threads, counters: { triage: null, decay: null }, next: list([]),
    workerWaits: new Map([["thr_lead", [{ threadId: "thr_nested", title: "Nested" }]]]),
    now: list([issue("acme#lead", { metadata: { thread: "thr_lead" } }), issue("acme#nested", { metadata: { thread: "thr_nested" } })]),
  });
  assert.deepEqual(board.requests.map(entry => [entry.initiativeRef, entry.signal, entry.threadId]), [["acme#nested", "waiting for input", "thr_nested"]]);
  assert.deepEqual([board.summary.waiting, board.summary.blocked, board.summary.needsYou], [2, 0, 1]);
});

test("parses kata's show and list envelopes", () => {
  const parsed = show("acme#one", { children: [issue("acme#kid", { parent: { qualified_id: "acme#one" } })] });
  assert.equal(parsed.issue.qualified_id, "acme#one");
  assert.equal(parsed.issue.web_url, "https://kata.example/acme#one");
  assert.deepEqual(parsed.children.map(child => child.qualified_id), ["acme#kid"]);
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

test("Review & reply only when the task view can read and reply; Review card when it can only read", async () => {
  const { tasksLinks } = await import("../ui/format.ts");
  const methods = ["view", "detail", "guardedComment", "resolve", "replyStatus"];
  assert.equal(tasksLinks(methods, false, true).taskWrites, true);
  assert.equal(tasksLinks(methods, true).taskWrites, false);
  assert.equal(tasksLinks(["detail", "comment", "resolve"], true, true).taskWrites, false);
  const can = tasksLinks(["view", "detail", "reply", "replyStatus"], true);
  assert.deepEqual([can.read, can.reply, can.card?.("acme#c1"), can.tasks?.("acme#i1"), can.item?.("acme#t1")],
    [true, true, "/plugins/kata-task-view/tasks/decisions/acme%23c1", "/plugins/kata-task-view/tasks/initiatives/acme%23i1", "/plugins/kata-task-view/tasks/blocked/acme%23t1"]);
  assert.equal(can.ready?.("tools#r1"), "/plugins/kata-task-view/tasks/ready/tools%23r1");
  // Writes off there, or an older task view without replyStatus: the modal opens read-only.
  const off = tasksLinks(["view", "detail", "reply", "replyStatus"], false);
  assert.deepEqual([off.read, off.reply], [true, false]);
  // No task view: the modal shows the board's own copy; no links into Tasks.
  const none = tasksLinks([], false);
  assert.deepEqual([none.known, none.read, none.reply, none.card, none.tasks, none.item], [true, false, false, null, null, null]);
  // Not asked yet: the modal waits rather than say the task view is missing.
  assert.deepEqual([tasksLinks(null, false).known, tasksLinks(null, false).read], [false, false]);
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

test("Ready ranks visible Now work across projects and fresh flags replace stale entries across sections", () => {
  const parent = { qualified_id: "acme#now" };
  const task = (ref: string, fields = {}) => issue(ref, { parent, labels: [], priority: 1, updated_at: "2026-02-02", ...fields });
  const input = {
    config: { ...config, attentionValues: ["stuck", "needs-human"] }, fetchedAt: 1, threads: new Map(), counters: { triage: null, decay: null },
    shows: new Map([["acme#now", show("acme#now", { links: [link("lib#parent", "acme#now")] })]]),
    now: list([issue("acme#now", { blocked_by: [{ qualified_id: "lib#sequence" }] })]), next: list([issue("acme#next")]),
    ready: list([
      task("lib#high", { priority: 0, parent: { qualified_id: "lib#parent" } }),
      task("acme#current"), task("acme#current"), task("acme#another"), task("acme#old", { updated_at: "2026-02-01" }),
      task("acme#later", { priority: 2, updated_at: "2026-03-01" }), task("acme#unset", { priority: null }),
      task("acme#ask"), task("acme#stall"), task("acme#flag", { metadata: { attention: "needs-human" } }),
      task("acme#card", { labels: ["decision"] }), task("lib#hidden", { labels: ["scratch"], priority: 0 }),
      task("acme#nested", { labels: ["initiative"], priority: 0 }), task("acme#nexttask", { parent: { qualified_id: "acme#next" } }),
    ]),
  };
  const previous = buildBoard({ ...input, attention: [
    { value: "stuck", issues: [task("acme#ask"), task("acme#stall", { labels: ["decision"] })] },
  ] });
  const board = buildBoard({ ...input, carried: previous.blocked, carriedDecisions: previous.decisions, attention: [
    { value: "needs-human", issues: [task("acme#ask"), task("acme#stall"), task("acme#card", { labels: ["decision"] }),
      task("lib#other", { parent: null }), task("lib#next", { parent: { qualified_id: "acme#next" } })] },
    { value: "stuck", issues: [task("acme#card", { labels: ["decision"] }), task("acme#closed", { status: "closed" })] },
  ] });
  assert.deepEqual(board.now[0]?.ready?.map(item => item.ref), ["lib#high", "acme#another"]);
  assert.equal("ready" in board.next[0]!, false);
  assert.deepEqual(board.requests.map(row => [row.itemRef, row.lane]), [
    ["acme#ask", "now"], ["acme#stall", "now"], ["lib#next", "next"], ["lib#other", null],
  ]);
  assert.deepEqual([board.decisions.map(row => row.ref), board.summary.needsYou, board.summary.blocked], [["acme#card"], 5, 0]);
  const empty = buildBoard({ ...input, ready: list([]), attention: [] });
  assert.deepEqual([empty.now[0]?.ready, empty.summary.blocked], [[], 0]);
  const stalled = buildBoard({ ...input, attention: [{ value: "stuck", issues: [task("lib#child"), issue("acme#next")] }] });
  assert.deepEqual([stalled.now[0]?.blocked, stalled.next[0]?.blocked, stalled.summary.blocked], [false, true, 2]);
});
