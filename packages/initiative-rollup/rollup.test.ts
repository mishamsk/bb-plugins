import { test } from "node:test";
import assert from "node:assert/strict";
import { ANSWER_KEY, rollup, SITE_KEY, type IssueRecord } from "./index.ts";
import { expected, records, root, rules } from "./fixtures/four-deliveries.ts";

const edit = (ref: string, change: (record: IssueRecord) => IssueRecord) =>
  records.map(record => `${record.project}#${record.shortId}` === ref ? change(record) : record);
const only = (result: ReturnType<typeof rollup>, ref = root) => result.initiatives.find(initiative => initiative.ref === ref)!;

test("the four-delivery example: each delivery counted once, reviews and fixes under their delivery", () => {
  const result = rollup(records, rules);
  const initiative = only(result);
  assert.deepEqual(initiative.totals, expected);
  assert.deepEqual([initiative.lane, initiative.stage, initiative.rank, initiative.lead, initiative.owner], ["now", "build", 1, "thr_lead0001", "lead-agent"]);
  assert.deepEqual(initiative.deliveries.map(delivery => [delivery.ref, delivery.state, delivery.target, delivery.thread, delivery.members]), [
    ["home#d101", "done", "docs", "thr_owner001", []],
    ["home#d102", "in-progress", "widgets", "thr_owner002", ["home#v103", "home#f104"]],
    ["home#d105", "waiting", "widgets", null, []],
    ["home#d106", "ready", "docs", null, []],
  ]);
  // The decision sits in the initiative, outside the delivery count.
  assert.deepEqual([initiative.members, result.decisions], [["home#q107"], [{ ref: "home#q107", state: "needs-you", initiative: root }]]);
  assert.deepEqual(result.placement.get("home#f104"), { initiative: root, delivery: "home#d102", missingParent: null });

  // Finishing card delivery: 2 of 4 done, and card navigation is ready alongside examples.
  const finished = rollup(edit("home#d102", record => ({ ...record, status: "closed", closedReason: "done" })).map(record =>
    record.shortId === "d105" ? { ...record, blockedBy: [{ ...record.blockedBy[0]!, status: "closed" }] } : record), rules);
  assert.deepEqual(only(finished).totals, { ...expected, done: 2, inProgress: 0, waiting: 0, ready: 2 });

  // A stall is a non-human flag on a delivery, never a dependency wait. A dropped delivery leaves the total.
  const stalled = rollup(edit("home#d106", record => ({ ...record, metadata: { ...record.metadata, "work.attention": "stuck" } })), rules);
  assert.deepEqual([only(stalled).totals.stalled, only(stalled).totals.ready], [1, 1]);
  const dropped = rollup(edit("home#d106", record => ({ ...record, status: "closed", closedReason: "wontfix" })), rules);
  assert.deepEqual(only(dropped).totals, { ...expected, deliveries: 3, ready: 0, dropped: 1 });
  // An excluded label leaves the item out with everything under it, without making totals partial.
  const hidden = rollup(edit("home#d102", record => ({ ...record, labels: ["scratch"] })), { ...rules, excludedLabels: ["scratch"] });
  assert.deepEqual([only(hidden).totals, hidden.placement.has("home#f104")], [{ ...expected, deliveries: 3, inProgress: 0 }, false]);

  // A nested initiative has its own totals; the outer one stays at one of four.
  const nested = rollup([...records,
    { ...records[0]!, shortId: "r200", uid: "UID-HOME-R200", childCount: 1, parent: { ref: root, uid: "UID-HOME-R100" }, metadata: { "plan.lane": "next" } },
    { ...records[6]!, shortId: "d201", uid: "UID-HOME-D201", parent: { ref: "home#r200", uid: "UID-HOME-R200" } },
  ], rules);
  assert.deepEqual(only(nested).totals, expected);
  assert.deepEqual(only(nested).nested, ["home#r200"]);
  assert.deepEqual([only(nested, "home#r200").parent, only(nested, "home#r200").totals.deliveries, only(nested, "home#r200").totals.ready], [root, 1, 1]);
});

test("an answered decision leaves Needs you but stays open for its creator", () => {
  const answered = rollup(edit("home#q107", record => ({ ...record, metadata: { "bb.thread": "thr_owner002", [ANSWER_KEY]: "c:ab12cd" } })), rules);
  assert.deepEqual(only(answered).totals, { ...expected, needsYou: 0 });
  assert.deepEqual([answered.decisions, answered.needsYou], [[{ ref: "home#q107", state: "answered", initiative: root }], []]);
  // Closing it is handling it; the delivery count does not move.
  const closed = rollup(edit("home#q107", record => ({ ...record, status: "closed", closedReason: "done" })), rules);
  assert.deepEqual([only(closed).totals, closed.decisions[0]!.state], [{ ...expected, needsYou: 0 }, "closed"]);
});

test("a root moved straight to another project is found at its new location by UID", () => {
  const moved = records.map(record => record.shortId === "r100" ? { ...record, project: "atlas", shortId: "k2m4", updatedAt: "2026-01-11T00:00:00Z" } : record);
  // An older copy at the original ref is still around; children still name the old ref with the UID.
  const result = rollup([records[0]!, ...moved], rules);
  assert.deepEqual(result.initiatives.map(initiative => initiative.ref), ["atlas#k2m4"]);
  assert.deepEqual(only(result, "atlas#k2m4").totals, expected);
  assert.equal(result.placement.get("home#f104")!.initiative, "atlas#k2m4");
});

test("two projects with matching short IDs never collide", () => {
  const twin = (project: string): IssueRecord[] => records.map(record => ({
    ...record, project, uid: `${project}-${record.uid}`,
    parent: record.parent && { ...record.parent, ref: record.parent.ref.replace("home#", `${project}#`), uid: `${project}-${record.parent.uid}` },
    blockedBy: record.blockedBy.map(link => ({ ...link, ref: link.ref.replace("home#", `${project}#`), uid: `${project}-${link.uid}` })),
  }));
  // One copy links by ref alone: the project in the ref still tells the twins apart.
  const beta = twin("beta").map(record => record.parent ? { ...record, parent: { ref: record.parent.ref } } : record);
  const result = rollup([...twin("alpha"), ...beta], rules);
  assert.deepEqual(result.initiatives.map(initiative => [initiative.ref, initiative.totals]), [["alpha#r100", expected], ["beta#r100", expected]]);
  assert.deepEqual(result.needsYou, ["alpha#q107", "beta#q107"]);
});

test("unreadable work marks totals partial instead of counting it as zero", () => {
  // Card navigation's project could not be read: the root counts five children but four are known.
  const missing = rollup(records.filter(record => record.shortId !== "d105"), rules);
  assert.deepEqual(only(missing).totals, { ...expected, deliveries: 3, waiting: 0, partial: true });
  // A project that failed to read can hold any initiative's work.
  assert.deepEqual([only(rollup(records, rules, { projects: ["gamma"] })).totals.partial, rollup(records, rules, { projects: ["gamma"] }).partial], [true, true]);
  // Work whose parent cannot be read stays visible, unplaced.
  const orphan = rollup([...records, { ...records[6]!, project: "gamma", shortId: "x1", uid: "UID-GAMMA-X1", parent: { ref: "delta#p9", uid: "UID-DELTA-P9" } }], rules);
  assert.deepEqual([orphan.unplaced, orphan.partial, only(orphan).totals], [[{ ref: "gamma#x1", parent: "delta#p9" }], true, expected]);
});

test("a root's site is plan.site when it is an absolute http or https URL", () => {
  const site = (value?: string) => only(rollup(edit(root, record => ({ ...record, metadata: { ...record.metadata, ...value === undefined ? {} : { [SITE_KEY]: value } } })), rules)).site;
  assert.equal(site(" https://example.com/roadmap "), "https://example.com/roadmap");
  assert.equal(site("http://example.com"), "http://example.com");
  assert.deepEqual([undefined, "", "/roadmap", "example.com/roadmap", "ftp://example.com", "javascript:alert(1)", "https://exa mple.com", "https://"].map(site), Array(8).fill(null));
});
