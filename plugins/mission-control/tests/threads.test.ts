import { test } from "node:test";
import assert from "node:assert/strict";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readCoordinators, readOwnerTree, WORKER_LIMIT } from "../threads.ts";
import { buildBoard } from "../model.ts";
import { parseConfig } from "../settings.ts";
import { issueSchema } from "../kata.ts";

type Row = Record<string, unknown> & { id: string };
const row = (id: string, fields: Record<string, unknown> = {}): Row => ({
  id, title: id, titleFallback: null, status: "idle", archivedAt: null, hasPendingInteraction: false, parentThreadId: null,
  lastReadAt: 1, latestAttentionAt: 1, runtime: { displayStatus: "idle" }, ...fields,
});
const running = { status: "active", runtime: { displayStatus: "active" } };

/** A bb with these threads; `descendantsFail` makes the descendant read reject. */
function fakeSdk(threads: Row[], options: { descendantsFail?: boolean } = {}) {
  const calls: string[] = [];
  const below = (id: string): string[] => threads.filter(t => t.parentThreadId === id).flatMap(t => [t.id, ...below(t.id)]);
  const sdk = {
    threads: {
      list: async ({ threadIds, archived }: { threadIds: string[]; archived?: boolean }) => {
        calls.push("list");
        return threads.filter(t => threadIds.includes(t.id) && Boolean(t.archivedAt) === Boolean(archived));
      },
      // Like bb, hidden descendants are left out unless asked for.
      experimental_listDescendants: async ({ threadIds, includeHidden }: { threadIds: readonly string[]; includeHidden?: boolean }) => {
        calls.push("descendants");
        if (options.descendantsFail) throw new Error("bb is busy");
        const shown = (id: string) => {
          const item = threads.find(t => t.id === id)!;
          return !item.archivedAt && (includeHidden || item.visibility !== "hidden");
        };
        return { threads: threadIds.map(threadId => ({ threadId, descendantIds: below(threadId).filter(shown) })) };
      },
      interactions: { list: async () => [{ payload: { questions: [{ question: "Ship it?" }] } }] },
      output: async () => ({ output: "Done." }),
    },
  };
  return { sdk: sdk as unknown as BbPluginApi["sdk"], calls };
}

test("an idle coordinator counts as running while one of its workers runs, and a waiting worker surfaces", async () => {
  const { sdk, calls } = fakeSdk([
    // Idle between turns while a worker and a worker's worker run.
    row("thr_busy"), row("thr_w1", { parentThreadId: "thr_busy", ...running }),
    row("thr_w2", { parentThreadId: "thr_busy" }), row("thr_w2a", { parentThreadId: "thr_w2", activity: { activeBackgroundCommandCount: 1 } }),
    // Idle with only idle and archived workers, and one too deep to count.
    row("thr_quiet"), row("thr_q1", { parentThreadId: "thr_quiet" }), row("thr_q2", { parentThreadId: "thr_quiet", archivedAt: 5, ...running }),
    row("thr_q1a", { parentThreadId: "thr_q1" }), row("thr_q1b", { parentThreadId: "thr_q1a" }), row("thr_q1c", { parentThreadId: "thr_q1b", ...running }),
    // Its own question wins over a running worker.
    row("thr_asks", { hasPendingInteraction: true }), row("thr_a1", { parentThreadId: "thr_asks", ...running }),
    // A worker waiting for input makes its coordinator wait.
    row("thr_lead"), row("thr_l1", { parentThreadId: "thr_lead", hasPendingInteraction: true, title: "Fix login" }),
    // A hidden worker counts.
    row("thr_shy"), row("thr_s1", { parentThreadId: "thr_shy", visibility: "hidden", ...running }),
    // Running workers outrank a coordinator that is only offline or queued.
    row("thr_away", { status: "pending", runtime: { displayStatus: "waiting-for-host" } }), row("thr_aw1", { parentThreadId: "thr_away", ...running }),
    row("thr_wait", { status: "pending", runtime: { displayStatus: "pending" } }), row("thr_wt1", { parentThreadId: "thr_wait", ...running }),
  ]);
  const read = await readCoordinators(sdk, ["thr_busy", "thr_quiet", "thr_asks", "thr_lead", "thr_shy", "thr_away", "thr_wait"], new AbortController().signal);
  const state = (id: string) => [read.coordinators.get(id)?.status, read.coordinators.get(id)?.detail];
  assert.deepEqual(state("thr_busy"), ["running", "2 workers running"]);
  assert.deepEqual(state("thr_quiet"), ["idle", null]);
  assert.deepEqual(state("thr_asks"), ["waiting", "Ship it?"]);
  assert.deepEqual(state("thr_lead"), ["waiting", "Worker “Fix login” is waiting for your input."]);
  assert.equal(read.coordinators.get("thr_lead")?.waitingThreadId, "thr_l1");
  assert.deepEqual(state("thr_shy"), ["running", "1 worker running"]);
  assert.deepEqual(state("thr_away"), ["running", "coordinator offline · 1 worker running"]);
  assert.deepEqual(state("thr_wait"), ["running", "coordinator queued · 1 worker running"]);
  assert.deepEqual([read.partial.size, read.workersUnread.size], [0, 0]);
  // Bounded: the coordinators, their descendants in one call, and the descendants' rows.
  assert.deepEqual(calls, ["list", "descendants", "list"]);
  // No guessed root when linked threads disagree or one link cannot be read.
  const first = read.rows.get("thr_busy")!, second = read.rows.get("thr_quiet")!;
  first.parentThreadId = "thr_one";
  second.parentThreadId = "thr_two";
  for (const id of ["thr_quiet", "thr_missing"]) {
    assert.equal(await readOwnerTree(sdk, ["thr_busy", id], read.rows, new AbortController().signal), null);
  }
  assert.equal(calls.length, 3);
});

test("live work counts beside an archived branch, but an unverified gap stays unknown", async () => {
  const threads = [row("lead"), row("live", { parentThreadId: "lead", ...running }),
    row("old", { parentThreadId: "lead", archivedAt: 5 }), row("wait", { parentThreadId: "old", hasPendingInteraction: true })];
  const { sdk } = fakeSdk(threads);
  const signal = new AbortController().signal;
  const read = await readCoordinators(sdk, ["lead"], signal);
  assert.deepEqual([read.coordinators.get("lead")?.status, read.workersUnread.size, read.workerWaits.size], ["running", 0, 0]);
  const list = sdk.threads.list;
  sdk.threads.list = async args => args.archived ? [] : list(args);
  const gap = await readCoordinators(sdk, ["lead"], signal);
  assert.deepEqual([gap.coordinators.get("lead")?.status, [...gap.workersUnread]], ["unknown", ["lead"]]);
});

test("with its workers unread, a coordinator shows only what its own row proves", async () => {
  const { sdk } = fakeSdk([
    row("thr_quiet"), row("thr_asks", { hasPendingInteraction: true }), row("thr_busy", running),
    row("thr_away", { status: "pending", runtime: { displayStatus: "waiting-for-host" } }),
  ], { descendantsFail: true });
  const read = await readCoordinators(sdk, ["thr_quiet", "thr_asks", "thr_busy", "thr_away"], new AbortController().signal);
  assert.deepEqual([...read.coordinators.values()].map(c => c.status), ["unknown", "waiting", "running", "unknown"]);
  // Even a waiting coordinator could have other workers waiting.
  assert.deepEqual([[...read.partial], [...read.workersUnread]], [[], ["thr_quiet", "thr_asks", "thr_busy", "thr_away"]]);
});

test("a coordinator with more workers than the cap shows only what its own row proves", async () => {
  // A running worker among the first ones, and one waiting for input past the cap.
  const workers = Array.from({ length: WORKER_LIMIT + 1 }, (_, index) => row(`thr_w${index}`, {
    parentThreadId: "thr_big", ...index === 0 ? running : index === WORKER_LIMIT ? { hasPendingInteraction: true } : {},
  }));
  const { sdk } = fakeSdk([row("thr_big"), ...workers]);
  const read = await readCoordinators(sdk, ["thr_big"], new AbortController().signal);
  assert.equal(read.coordinators.get("thr_big")?.status, "unknown");
  assert.deepEqual([...read.workersUnread], ["thr_big"]);
});

test("Now counts own activity once across shared and nested coordinators and direct open card owners", async () => {
  const worker = (id: string, fields = {}) => row(id, { parentThreadId: "lead", ...fields });
  const { sdk } = fakeSdk([
    row("lead"), worker("one", running), worker("two", running),
    row("background", { activity: { activeBackgroundCommandCount: 1 } }),
    worker("pr", { title: "PR owner: update", queuedWork: "waiting" }), worker("storage"), worker("closed"),
    worker("scheduled", { queuedWork: "waiting" }), worker("failed", { status: "error" }),
    worker("old", { archivedAt: 5 }), row("hiddenByArchive", { parentThreadId: "old", ...running }),
  ]);
  const ids = ["lead", "lead", "lead", "background"];
  const issue = (id: string, metadata: object, status = "open") => issueSchema.parse({
    qualified_id: "acme#" + id, short_id: id, status, labels: ["decision"], title: id, metadata,
  });
  const config = parseConfig({ project: "acme", threadKey: "owner" });
  const card = { owner: "lead", "decision.links": [
    ...["pr", "one", "failed"].map(threadId => ({ kind: "thread", threadId })),
    { kind: "thread-storage", threadId: "storage" },
  ] };
  const read = await readCoordinators(sdk, ids, new AbortController().signal);
  const input = {
    config, now: { issues: ids.map((owner, i) => issue(String(i), { owner })), truncated: false, total: null },
    next: null, shows: new Map(), threads: read.coordinators, nowRows: read.nowRows,
    counters: { triage: null, decay: null }, fetchedAt: 1,
  };
  const board = buildBoard({ ...input, attention: [{ value: "help-wanted", issues: [
    issue("a", card), issue("b", card), issue("c", { owner: "closed" }, "closed"),
  ] }] });
  assert.deepEqual([board.summary.running, board.summary.needsYou, board.summary.blocked], [4, 2, 0]);
  assert.deepEqual(board.summary.nowThreads, {
    total: 9, running: 2, background: 1, waiting: 2, idle: 2, queued: 1, failed: 1, offline: 0, unknown: 0, partial: false,
  });
  const fallback = buildBoard({ ...input, attention: [], unavailable: ["attention"], carriedDecisions: board.decisions });
  assert.equal(fallback.summary.nowThreads?.waiting, 0);
  assert.equal(fallback.summary.nowThreads?.partial, true);
  const nested = await readCoordinators(sdk, [...ids, "one"], new AbortController().signal);
  assert.deepEqual(nested.nowRows, read.nowRows);
});

test("Now threads prefer live disconnects and idle card waits over stale activity", async () => {
  const command = { activity: { activeBackgroundCommandCount: 1 } };
  const offline = { runtime: { displayStatus: "waiting-for-host" } };
  const worker = (id: string, fields: object) => row(id, { parentThreadId: "lead", ...fields });
  const { sdk } = fakeSdk([
    row("lead", { ...running, ...offline }),
    worker("disconnected", { ...running, ...offline, ...command }),
    worker("stale", { ...offline, ...command }),
    worker("owner", command), worker("busy", running),
    worker("prompt", { ...running, ...offline, hasPendingInteraction: true }),
    worker("error", { ...offline, status: "error" }),
  ]);
  const read = await readCoordinators(sdk, ["lead"], new AbortController().signal);
  const initiative = issueSchema.parse({ qualified_id: "acme#work", short_id: "work", title: "Work", metadata: { owner: "lead" } });
  const card = issueSchema.parse({
    qualified_id: "acme#card", short_id: "card", title: "Choose", labels: ["decision"],
    metadata: { "decision.links": ["owner", "busy"].map(threadId => ({ kind: "thread", threadId })) },
  });
  const board = buildBoard({
    config: parseConfig({ project: "acme", threadKey: "owner" }), fetchedAt: 1, shows: new Map(),
    now: { issues: [initiative], truncated: false, total: null }, next: null, counters: { triage: null, decay: null },
    attention: [{ value: "help-wanted", issues: [card] }],
    threads: read.coordinators, nowRows: read.nowRows, workerWaits: read.workerWaits,
  });
  assert.deepEqual(board.summary.nowThreads, {
    total: 7, offline: 3, waiting: 2, running: 1, failed: 1, background: 0, idle: 0, queued: 0, unknown: 0, partial: false,
  });
  assert.deepEqual(board.requests.map(entry => entry.threadId), ["prompt"]);
  assert.equal(board.summary.needsYou, 2);
});
