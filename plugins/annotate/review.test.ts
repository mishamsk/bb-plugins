import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { getSingularPatch } from "@pierre/diffs";
import { lineNote, type Note } from "./annotations.ts";
import { changesContext, comparison, matchingPaths, patchKey, type ChangedFile, type Target } from "./git.ts";
import { collectReview, reviewDraft } from "./review.ts";

const base = { mergeBaseBranch: "trunk", baseRef: "abc123", commits: [] };
const all = comparison(base, "all");
const a: ChangedFile = {
  path: "a.ts", revision: "r1", binary: false, additions: 1, deletions: 1, previousPath: null,
  origin: "tracked", loadMode: "auto", changeKind: "modified",
};
const b = { ...a, path: "b.ts" };
const note = (comment: string): Note => ({ start: 0, end: 0, mark: " ", comment });

function fixture(t: TestContext, write = async () => {}) {
  const metadata: Record<string, unknown> = { unrelated: true };
  const { bb, harness } = createFakePluginHost({ pluginId: "annotate", sdk: { threads: {
    getPluginMetadata: () => metadata,
    updatePluginMetadata: async ({ set, remove }) => {
      await write();
      Object.assign(metadata, set);
      for (const key of remove ?? []) delete metadata[key];
      return metadata;
    },
  } } });
  t.after(() => harness.lifecycle.dispose());
  return {
    metadata,
    async open(target: Target = all, environment = "env") {
      const draft = reviewDraft(bb.sdk.threads, "thread", environment, target, assert.fail);
      const close = draft.subscribe(() => {});
      await tick();
      return { draft, close, entries: () => draft.snapshot().entries! };
    },
  };
}

test("review exports matching revisions in path order, including hidden Viewed files", async t => {
  const { open, metadata } = fixture(t);
  assert.deepEqual(all, { type: "all", mergeBaseBranch: "trunk" });
  assert.deepEqual(comparison(null, "all"), { type: "uncommitted" });
  assert.deepEqual(JSON.parse(patchKey("env", all, a)), ["env", all, false, "a.ts", "r1"]);
  const diff = getSingularPatch("diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n");
  const addition = lineNote({ side: "additions", start: 1, end: 1 }, diff)!;
  const first = await open();
  first.draft.edit(b, () => [note("Check this.")]);
  first.draft.edit(a, () => [{ ...addition, comment: "Explain." }, note("  ")]);
  first.close();
  await tick();
  assert.doesNotMatch(JSON.stringify(metadata), /diff --git/);
  const next = await open();
  const files = [b, a];
  assert.deepEqual([...matchingPaths(files, [b, { ...a, revision: "old" }])], ["b.ts"]);
  assert.equal(collectReview(next.entries(), files).output,
    "## a.ts:1 (+)\n**#1** Explain.\n\n## b.ts (file-level)\n**#2** Check this.\n");
  const changed = collectReview(next.entries(), [{ ...a, revision: "r2" }]);
  assert.equal(changed.output, "");
  assert.equal(changed.older.length, 2);
  for (const other of [await open(comparison(base, "branch_committed")), await open(all, "elsewhere")]) {
    assert.deepEqual(other.entries(), []);
    other.close();
  }
  next.draft.clear();
  next.close();
  await tick();
  assert.deepEqual(metadata, { unrelated: true });
});

test("Changes describes the selected comparison without guessing missing or extra repo endpoints", () => {
  const main = { label: "", source: "main", error: null } as const;
  const extra = { label: "../other", source: "folder", error: null } as const;
  const data = { repos: [main], mergeBaseRef: null };
  assert.equal(changesContext({ type: "uncommitted" }, data, "abc123"),
    "Changes · Uncommitted changes · Main repo: HEAD abc123 → working tree");
  assert.match(changesContext({ type: "uncommitted" }, data), /HEAD unavailable → working tree/);
  assert.match(changesContext({ type: "commit", sha: "beef" }, data, "abc123"),
    /git show beef \(if single-parent: beef\^ → beef\)$/);
  assert.equal(changesContext(all, { repos: [extra], mergeBaseRef: null }, "abc123"),
    "Changes · All changes · Extra repos: working tree, base revisions unavailable");
});

test("close and reopen during a write preserves edits and orders a subsequent clear last", async t => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const { open, metadata } = fixture(t, () => pending);
  const first = await open();
  first.draft.edit(a, () => [note("Keep me")]);
  first.close();
  const reopened = await open();
  assert.equal(reopened.entries()[0].notes[0].comment, "Keep me");
  reopened.draft.edit(b, () => [note("Next")]);
  reopened.draft.clear();
  reopened.close();
  finish();
  await tick();
  assert.deepEqual(metadata, { unrelated: true });
});

test("unsaved notes survive a failed or oversized write and can be shortened and retried", async t => {
  let offline = true;
  const { open } = fixture(t, async () => { if (offline) throw new Error("Offline"); });
  const first = await open();
  first.draft.edit(a, () => [note("é".repeat(132000))]);
  first.draft.retry();
  assert.match(first.draft.snapshot().error!, /256 KiB/);
  first.draft.edit(a, () => [note("Shorter")]);
  first.draft.retry();
  await tick();
  assert.match(first.draft.snapshot().error!, /Could not save/);
  first.close();
  offline = false;
  const next = await open();
  assert.equal(next.entries()[0].notes[0].comment, "Shorter");
  next.draft.retry();
  await tick();
  assert.equal(next.draft.snapshot().error, null);
  next.close();
});
