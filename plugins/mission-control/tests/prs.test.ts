import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { PrRow, PrStatus } from "../contract.ts";
import { GithubReads, readToken } from "../github.ts";
import { issueSchema } from "../kata.ts";
import { parseConfig } from "../settings.ts";
import { emptyPrs, groupPrs, linkedPrs, parsePr } from "../prs.ts";
import plugin from "../server.ts";

const url = "https://github.com/example/widget/pull/";
const signal = new AbortController().signal;
const now = Date.now();
const date = new Date(now).toISOString();
const pr = { state: "OPEN", title: "Improve search", isDraft: true, updatedAt: date, reviewDecision: "APPROVED",
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } };

test("merge both metadata reads before capping by most recent update", async () => {
  for (const invalid of [url + "0", url + "1/files", url + "1?x", url.replace("https", "http") + "1",
    url.replace("github.com", "github.com.example") + "1", url.replace("example", "..") + "1", null]) assert.equal(parsePr(invalid), null);
  const keys: string[] = [];
  const result = await linkedPrs({ list: async filters => {
    keys.push(filters.meta![0]);
    assert.ok(filters.all && filters.status === "all" && !filters.limit);
    const issues = Array.from({ length: keys.length === 1 ? 200 : 1 }, (_, i) => {
      const id = keys.length === 1 ? i + 1 : 201;
      return issueSchema.parse({ short_id: String(id), qualified_id: "demo#" + id, updated_at: new Date(id * 1000).toISOString(),
        metadata: keys.length === 1 ? { "work.pr_url": url + id } : { "pr.urls": [url + id] } });
    });
    return { issues, truncated: false, total: issues.length };
  } }, [], signal);
  assert.deepEqual(keys, ["work.pr_url", "pr.urls"]);
  assert.equal(result.truncated, true);
  assert.equal(result.targets.length, 200);
  assert.deepEqual(result.targets.map(t => t.number), Array.from({ length: 200 }, (_, i) => 201 - i));
});

test("reserve a slot per group, prefer Active for one slot and expire cached rows", () => {
  const row = (state: PrRow["state"], age: number, id: number): PrRow => ({
    state, at: now - age, url: url + id, label: "", issues: [], checks: "PENDING", review: null, title: "",
  });
  const rows = [row("Merged", 1, 2), row("Merged", 1, 1), row("Draft", 3, 3), row("Open", 86_400_001, 4)];
  assert.deepEqual(groupPrs(rows, 1, 1, now), { active: [rows[2]], merged: [] });
  assert.deepEqual(groupPrs(rows, 2, 1, now), { active: [rows[2]], merged: [rows[1]] });
  assert.deepEqual(groupPrs(rows, 10, 1, now + 86_400_000), { active: [], merged: [] });
});

test("prStatus shares board ancestry, reads dotenv on rotation, retains only authorized rows", async t => {
  const dir = mkdtempSync(join(tmpdir(), "mission-pr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "token.env");
  const config = parseConfig({ githubTokenEnvFile: file }).prs;
  assert.equal(await readToken({ ...config, file: dir }), null);
  assert.equal(await readToken(config), null);
  writeFileSync(file, "OTHER=fictional\n");
  assert.equal(await readToken(config), null);
  const log = join(dir, "kata.log"), down = join(dir, "down"), invalid = join(dir, "invalid");
  const { bb, harness } = createFakePluginHost({ pluginId: "mission-control", settings: {
    kataEnv: `FAKE_KATA_LOG=${log};FAKE_KATA_DOWN_FILE=${down};FAKE_PR_INVALID=${invalid}`,
    project: "acme", laneKey: "lane", laneNowValue: "now", kataServer: "https://kata.example",
    kataExecutable: fileURLToPath(new URL("./fixtures/fake-kata.mjs", import.meta.url)), githubTokenEnvFile: file,
  } });
  await plugin(bb);
  t.after(() => harness.lifecycle.dispose());
  const load = (refresh = false) => harness.behavior.callRpc("prStatus", { refresh }) as Promise<PrStatus>;
  assert.equal((await load()).setupVariable, "GITHUB_TOKEN");
  writeFileSync(file, "OTHER=ignored\nexport GITHUB_TOKEN='fictional' # test\n");
  let mode = "ok";
  const calls: RequestInit[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    calls.push(init);
    if (mode === "502" || mode === "504") return Response.json({}, { status: Number(mode) });
    if (mode === "timeout") throw new DOMException("fictional", "TimeoutError");
    if (mode === "denied") return Response.json({ message: "fictional" }, { status: 403 });
    return Response.json({ data: {
      p0: { pullRequest: pr },
      p1: { pullRequest: { ...pr, state: "MERGED", mergedAt: date, updatedAt: "2000-01-01T00:00:00Z" } },
    } });
  });
  const [first, shared] = await Promise.all([load(), load()]);
  assert.deepEqual(first, shared);
  assert.equal(first.state, "ok");
  assert.equal(first.active[0].state, "Draft");
  assert.equal(first.active[0].checks, "SUCCESS");
  assert.equal(first.active[0].review, "APPROVED");
  assert.deepEqual(first.active[0].issues.map(i => i.initiative?.ref ?? null), ["acme#alpha", null]);
  assert.equal(first.merged[0].at, now);
  await load();
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(String(calls[0].body)).variables, { o0: "example", r0: "widget", n0: 1, o1: "example", r1: "widget", n1: 2 });
  const beforeRetry = readFileSync(log, "utf8");
  mode = "timeout";
  const stale = await load(true);
  assert.equal(stale.state, "stale");
  assert.equal(stale.fetchedAt, first.fetchedAt);
  const extra = readFileSync(log, "utf8").slice(beforeRetry.length).trim().split("\n");
  assert.equal(extra.length, 2);
  assert.ok(extra.every(line => /work\.pr_url|pr\.urls/.test(line)));
  for (mode of ["502", "504", "kata"]) {
    if (mode === "kata") writeFileSync(down, "");
    const kept = await load(true);
    assert.equal(kept.state, "stale");
    assert.equal(kept.fetchedAt, first.fetchedAt);
    assert.deepEqual(kept.active, first.active);
    assert.deepEqual(kept.merged, first.merged);
  }
  rmSync(down);
  mode = "denied";
  const denied = await load(true);
  assert.equal(denied.state, "error");
  assert.deepEqual(denied.active, []);
  assert.doesNotMatch(JSON.stringify([first, stale, denied]), /fictional/);
  mode = "ok";
  writeFileSync(file, "GITHUB_TOKEN=rotated\n");
  assert.equal((await load()).state, "ok");
  assert.equal(new Headers(calls.at(-1)?.headers).get("Authorization"), "Bearer rotated");
  writeFileSync(invalid, "");
  const empty = await load(true);
  assert.equal(empty.state, "ok");
  assert.equal(empty.malformed, 1);
  assert.deepEqual(empty.active, []);
  writeFileSync(file, "");
  assert.equal((await load()).state, "setup");
});

test("serial alias batches preserve partial fields, skip closed PRs and respect backoff", async t => {
  const github = new GithubReads();
  const targets = Array.from({ length: 21 }, (_, i) => parsePr(url + (i + 1))!);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++calls === 2) return Response.json({}, { status: 429, headers: { "Retry-After": "120" } });
    const data = Object.fromEntries(targets.slice(0, 20).map((_, i) => ["p" + i, { pullRequest: { ...pr, state: "CLOSED" } }]));
    return Response.json({ data: { ...data, p0: { pullRequest: { ...pr, commits: null } }, p1: null },
      errors: [{ path: ["p0", "pullRequest", "commits"], message: "private" }, { path: ["p1"], type: "NOT_FOUND" }] });
  });
  const result = await github.read("fictional", targets, signal, null);
  assert.equal(result.rows.length, 1);
  assert.equal(result.failed, 2);
  assert.equal(result.rows[0].checks, null);
  assert.equal(result.rows[0].review, "APPROVED");
  assert.ok(result.retryAt && result.retryAt >= now + 120_000);
  await github.read("fictional", targets, signal, null);
  assert.equal(calls, 2);
});

test("one reserved row expires and the RPC fills its slot without fetching again", async t => {
  const dir = mkdtempSync(join(tmpdir(), "mission-window-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "token.env");
  writeFileSync(file, "GITHUB_TOKEN=example");
  const { bb, harness } = createFakePluginHost({ pluginId: "mission-control", settings: {
    project: "acme", laneKey: "lane", laneNowValue: "now", kataServer: "https://kata.example",
    kataExecutable: fileURLToPath(new URL("./fixtures/fake-kata.mjs", import.meta.url)), githubTokenEnvFile: file,
    prLimit: 1, prMaxAgeDays: 1,
  } });
  await plugin(bb);
  t.after(() => harness.lifecycle.dispose());
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: {
    p0: { pullRequest: { ...pr, updatedAt: new Date(now - 86_399_000).toISOString(), reviewDecision: null } },
    p1: { pullRequest: { ...pr, state: "MERGED", mergedAt: date, reviewDecision: null } },
  }, errors: [{ path: ["p0", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"] },
    { path: ["p1", "pullRequest", "reviewDecision"] }] }));
  const load = () => harness.behavior.callRpc("prStatus", null) as Promise<PrStatus>;
  const first = await load();
  assert.equal(first.state, "ok");
  assert.equal(first.failed, 0);
  assert.equal(first.active[0].checks, null);
  assert.equal(first.active[0].review, null);
  assert.equal(first.merged.length, 0);
  clock += 2000;
  const next = await load();
  assert.equal(next.active.length, 0);
  assert.equal(next.merged[0].review, "UNKNOWN");
  assert.equal(next.merged[0].checks, "SUCCESS");
  assert.equal(fetch.mock.callCount(), 1);
});

test("a late secondary limit keeps skipped rows and backs off across successful first batches", async t => {
  const github = new GithubReads();
  const targets = Array.from({ length: 41 }, (_, i) => parsePr(url + (i + 1))!);
  let clock = now, limited = false;
  t.mock.method(Date, "now", () => clock);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const first = JSON.parse(String(init.body)).variables.n0;
    if (limited && first === 21) return Response.json({}, { status: 429 });
    if (!limited && first === 41 && clock > now) {
      return Response.json({ data: { p0: null }, errors: [{ path: ["p0"], type: "NOT_FOUND" }] });
    }
    return Response.json({ data: Object.fromEntries(targets.slice(0, 20).map((_, i) => ["p" + i, { pullRequest: pr }])) });
  });
  const good = await github.read("example", targets, signal, null);
  const cached = { ...emptyPrs(7, "ok"), active: good.rows, fetchedAt: now };
  const load = () => github.read("example", targets, signal, cached);
  limited = true;
  for (const delay of [60_000, 120_000]) {
    const result = await load();
    assert.equal(result.retryAt, clock + delay);
    assert.equal(result.stale, true);
    assert.deepEqual(result.rows, good.rows);
    const count = fetch.mock.callCount();
    const skipped = await load();
    assert.deepEqual(skipped.rows, good.rows);
    assert.equal(skipped.stale, true);
    assert.equal(fetch.mock.callCount(), count);
    clock += delay;
  }
  limited = false;
  const recovered = await load();
  assert.equal(recovered.retryAt, null);
  assert.equal(recovered.failed, 1);
  assert.equal(recovered.read, 40);
  limited = true;
  assert.equal((await load()).retryAt, clock + 60_000);
});
