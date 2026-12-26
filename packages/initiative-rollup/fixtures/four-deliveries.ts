/**
 * The four-delivery example both boards check against (design record: one Now initiative,
 * four deliveries and one pending decision). Fictional projects and threads.
 *
 * | Target  | Delivery        | State                                         |
 * |---------|-----------------|-----------------------------------------------|
 * | docs    | Role guidance   | Done                                          |
 * | widgets | Card delivery   | In progress, review complete and fix open     |
 * | widgets | Card navigation | Waiting on card delivery                      |
 * | docs    | Examples        | Ready and unassigned                          |
 *
 * Both boards show 1 of 4 done, 1 in progress, 1 waiting, 1 ready, 1 human request and 0 stalls.
 */
import type { IssueRecord, Rules } from "../index.ts";

export const rules: Rules = {
  initiativeLabel: "initiative", decisionLabel: "decision", reviewLabel: "review-round", fixLabel: "review-fix",
  laneKey: "plan.lane", stageKey: "plan.stage", rankKey: "plan.rank", threadKey: "bb.thread", targetKey: "bb.project",
  attentionKey: "work.attention", attentionValues: ["needs-human", "stuck"],
};

const at = "2026-01-10T12:00:00Z";
const record = (ref: string, fields: Partial<IssueRecord> = {}): IssueRecord => {
  const [project, shortId] = ref.split("#") as [string, string];
  return {
    project, shortId, uid: `UID-${project.toUpperCase()}-${shortId.toUpperCase()}`, status: "open", closedReason: null,
    labels: [], metadata: {}, owner: null, parent: null, blockedBy: [], childCount: null, updatedAt: at, ...fields,
  };
};
const under = (ref: string) => ({ ref, uid: `UID-${ref.replace("#", "-").toUpperCase()}`, status: "open" });

export const root = "home#r100";
export const records: IssueRecord[] = [
  record(root, {
    labels: ["initiative"], owner: "lead-agent", childCount: 5,
    metadata: { "plan.lane": "now", "plan.stage": "build", "plan.rank": "1", "bb.thread": "thr_lead0001", "bb.project": "widgets" },
  }),
  record("home#d101", { status: "closed", closedReason: "done", parent: under(root), metadata: { "bb.project": "docs", "bb.thread": "thr_owner001" } }),
  record("home#d102", { parent: under(root), childCount: 2, metadata: { "bb.project": "widgets", "bb.thread": "thr_owner002" } }),
  record("home#v103", { status: "closed", closedReason: "done", labels: ["review-round"], parent: under("home#d102") }),
  record("home#f104", { labels: ["review-fix"], parent: under("home#d102"), owner: "thr_owner002" }),
  record("home#d105", { parent: under(root), blockedBy: [under("home#d102")], metadata: { "bb.project": "widgets" } }),
  record("home#d106", { parent: under(root), metadata: { "bb.project": "docs" } }),
  record("home#q107", {
    labels: ["decision"], parent: under(root),
    metadata: { "work.attention": "needs-human", "bb.thread": "thr_owner002" },
  }),
];

export const expected = { deliveries: 4, done: 1, inProgress: 1, waiting: 1, ready: 1, dropped: 0, needsYou: 1, stalled: 0, partial: false };
