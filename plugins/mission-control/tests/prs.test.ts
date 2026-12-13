import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { PrRow, PrStatus } from "../contract.ts";
import type { ExecResult } from "../exec.ts";
import { ghCredential, GithubReads } from "../github.ts";
import { issueSchema } from "../kata.ts";
import { emptyPrs, groupPrs, linkedPrs, parsePr } from "../prs.ts";
import plugin from "../server.ts";

const url = "https://github.com/example/widget/pull/";
const signal = new AbortController().signal;
const now = Date.now();
const date = new Date(now).toISOString();
const pr = { state: "OPEN", title: "Improve search", isDraft: true, updatedAt: date, reviewDecision: "APPROVED",
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] } };
const fakeKata = fileURLToPath(new URL("./fixtures/fake-kata.mjs", import.meta.url));
const fakeGh = fileURLToPath(new URL("./fixtures/fake-gh.mjs", import.meta.url));

/**
 * A fake gh's directory: `respond` sets its reply, `login` its token (null logs out), and `calls`
 * lists each API run's arguments. It starts logged in.
 */
function fakeGhDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "mission-gh-"));
  process.env.FAKE_GH_DIR = dir;
  t.after(() => { delete process.env.FAKE_GH_DIR; rmSync(dir, { recursive: true, force: true }); });
  const log = join(dir, "calls.log"), token = join(dir, "token");
  writeFileSync(token, "gho_fictionalDefault");
  return {
    dir,
    respond: (reply: object) => writeFileSync(join(dir, "reply.json"), JSON.stringify(reply)),
    login: (value: string | null) => value === null ? rmSync(token, { force: true }) : writeFileSync(token, value),
    calls: () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]) : [],
  };
}

/** The typed GraphQL fields in gh's arguments, as "-f name=value", leaving out the query. */
const fields = (args: string[]) => args.flatMap((arg, i) => (arg === "-f" || arg === "-F") && !args[i + 1]!.startsWith("query=") ? [`${arg} ${args[i + 1]}`] : []);

/** What `gh api graphql --include` prints for a response. */
const included = (status: number, body: unknown, headers: Record<string, string> = {}): ExecResult => ({
  code: status === 200 ? 0 : 1, timedOut: false, truncated: false, stderr: "",
  stdout: `HTTP/2.0 ${status} Fake\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}\n`).join("")}\n${JSON.stringify(body)}`,
});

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

test("prStatus reads gh with typed fields, keeps rows through transient failures and drops them without gh or its login", async t => {
  const gh = fakeGhDir(t);
  const log = join(gh.dir, "kata.log"), down = join(gh.dir, "down"), invalid = join(gh.dir, "invalid");
  const { bb, harness } = createFakePluginHost({ pluginId: "mission-control", settings: {
    kataEnv: `FAKE_KATA_LOG=${log};FAKE_KATA_DOWN_FILE=${down};FAKE_PR_INVALID=${invalid}`,
    project: "acme", laneKey: "lane", laneNowValue: "now", kataServer: "https://kata.example",
    kataExecutable: fakeKata, ghExecutable: "",
  } });
  await plugin(bb);
  t.after(() => harness.lifecycle.dispose());
  const load = (refresh = false) => harness.behavior.callRpc("prStatus", { refresh }) as Promise<PrStatus>;
  assert.equal((await load()).setup, "off");
  await harness.behavior.setSettings({ ghExecutable: join(gh.dir, "missing-gh") });
  assert.equal((await load()).setup, "missing");
  await harness.behavior.setSettings({ ghExecutable: fakeGh });
  const ok = { status: 200, body: { data: {
    p0: { pullRequest: pr },
    p1: { pullRequest: { ...pr, state: "MERGED", mergedAt: date, updatedAt: "2000-01-01T00:00:00Z" } },
  } } };
  gh.respond(ok);
  const [first, shared] = await Promise.all([load(), load()]);
  assert.deepEqual(first, shared);
  assert.equal(first.state, "ok");
  assert.equal(first.active[0].state, "Draft");
  assert.equal(first.active[0].checks, "SUCCESS");
  assert.equal(first.active[0].review, "APPROVED");
  assert.deepEqual(first.active[0].issues.map(i => i.initiative?.ref ?? null), ["acme#alpha", null]);
  assert.equal(first.merged[0].at, now);
  await load();
  assert.equal(gh.calls().length, 1);
  const [args] = gh.calls();
  assert.deepEqual(args.slice(0, 5), ["api", "graphql", "--hostname", "github.com", "--include"]);
  assert.deepEqual(fields(args), ["-f o0=example", "-f r0=widget", "-F n0=1", "-f o1=example", "-f r1=widget", "-F n1=2"]);
  const beforeRetry = readFileSync(log, "utf8");
  // A network error prints no HTTP response, only a diagnostic that is never shown.
  gh.respond({ code: 1, stderr: 'Post "https://api.github.com/graphql": i/o timeout token=gho_fictional\n' });
  const stale = await load(true);
  assert.equal(stale.state, "stale");
  assert.equal(stale.fetchedAt, first.fetchedAt);
  const extra = readFileSync(log, "utf8").slice(beforeRetry.length).trim().split("\n");
  assert.equal(extra.length, 2);
  assert.ok(extra.every(line => /work\.pr_url|pr\.urls/.test(line)));
  for (const mode of ["502", "504", "kata"]) {
    if (mode === "kata") writeFileSync(down, "");
    else gh.respond({ status: Number(mode) });
    const kept = await load(true);
    assert.equal(kept.state, "stale");
    assert.equal(kept.fetchedAt, first.fetchedAt);
    assert.deepEqual(kept.active, first.active);
    assert.deepEqual(kept.merged, first.merged);
  }
  rmSync(down);
  gh.respond({ status: 403, body: { message: "fictional" }, stderr: "gh: fictional (HTTP 403)\n" });
  const denied = await load(true);
  assert.equal(denied.state, "error");
  assert.deepEqual(denied.active, []);
  assert.doesNotMatch(JSON.stringify([first, stale, denied]), /fictional/);
  gh.respond(ok);
  assert.equal((await load(true)).state, "ok");
  // Without a login (gh exits 4, or GitHub answers 401), no earlier rows are shown.
  for (const reply of [{ code: 4, stderr: "To get started with GitHub CLI, please run:  gh auth login\n" }, { status: 401, body: { message: "Bad credentials" } }]) {
    gh.respond(reply);
    const login = await load(true);
    assert.deepEqual([login.state, login.setup, login.active, login.merged], ["setup", "login", [], []]);
  }
  gh.respond(ok);
  writeFileSync(invalid, "");
  const empty = await load(true);
  assert.equal(empty.state, "ok");
  assert.equal(empty.malformed, 1);
  assert.deepEqual(empty.active, []);
});

test("a gh logout or account switch drops cached rows and backoff", async t => {
  const gh = fakeGhDir(t);
  gh.login("gho_fictionalAccountOne");
  const { bb, harness } = createFakePluginHost({ pluginId: "mission-control", settings: {
    project: "acme", laneKey: "lane", laneNowValue: "now", kataServer: "https://kata.example",
    kataExecutable: fakeKata, ghExecutable: fakeGh,
  } });
  await plugin(bb);
  t.after(() => harness.lifecycle.dispose());
  const seen: PrStatus[] = [];
  const load = async () => {
    const value = await harness.behavior.callRpc("prStatus", { refresh: true }) as PrStatus;
    seen.push(value);
    return value;
  };
  const titled = (title: string) => ({ status: 200, body: { data: { p0: { pullRequest: { ...pr, title } }, p1: { pullRequest: { ...pr, title } } } } });
  const backOff = async (title: string) => {
    gh.respond(titled(title));
    assert.equal((await load()).active[0].title, title);
    gh.respond({ status: 429, headers: { "Retry-After": "1800" }, body: {} });
    const kept = await load();
    assert.deepEqual([kept.state, kept.active[0].title], ["stale", title]);
    const calls = gh.calls().length;
    assert.equal((await load()).active[0].title, title);
    assert.equal(gh.calls().length, calls);
  };
  /** A failed read after the change shows none of the earlier rows, as gh is asked again. */
  const freshRead = async () => {
    gh.respond({ status: 502 });
    const calls = gh.calls().length;
    const fresh = await load();
    assert.equal(gh.calls().length, calls + 1);
    assert.deepEqual([fresh.state, fresh.active, fresh.merged], ["error", [], []]);
  };
  await backOff("Private plan");
  // Logged out during backoff: the login step, without the earlier rows, and gh is not asked.
  gh.login(null);
  const calls = gh.calls().length;
  const out = await load();
  assert.deepEqual([out.state, out.setup, out.active, out.merged], ["setup", "login", [], []]);
  assert.equal(gh.calls().length, calls);
  gh.login("gho_fictionalAccountOne");
  await freshRead();
  // Another account during backoff starts over too.
  await backOff("Private plan");
  gh.login("gho_fictionalAccountTwo");
  await freshRead();
  gh.respond(titled("Second account plan"));
  assert.equal((await load()).active[0].title, "Second account plan");
  assert.doesNotMatch(JSON.stringify(seen), /gho_/);
});

test("gh's token is fingerprinted and never returned, and a failing token read is no login", async () => {
  const token = "gho_fictionalSecret";
  const reply = (result: Partial<ExecResult>) => async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, truncated: false, ...result });
  const answers = await Promise.all([
    ghCredential("gh", signal, reply({ stdout: `${token}\n` })),
    ghCredential("gh", signal, reply({ code: 1, stdout: token, stderr: `bad token ${token}` })),
    ghCredential("gh", signal, reply({ stdout: token, timedOut: true })),
    ghCredential("gh", signal, reply({ stdout: "\n" })),
    ghCredential("gh", signal, async () => { throw new Error(`failed with ${token}`); }),
  ]);
  assert.match((answers[0] as { fingerprint: string }).fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(answers.slice(1), Array(4).fill({ setup: "login" }));
  assert.doesNotMatch(JSON.stringify(answers), /fictionalSecret/);
});

test("serial alias batches preserve partial fields, skip closed PRs and respect backoff", async () => {
  const targets = Array.from({ length: 21 }, (_, i) => parsePr(url + (i + 1))!);
  let calls = 0;
  const github = new GithubReads(async () => {
    if (++calls === 2) return included(429, {}, { "Retry-After": "120" });
    const data = Object.fromEntries(targets.slice(0, 20).map((_, i) => ["p" + i, { pullRequest: { ...pr, state: "CLOSED" } }]));
    return included(200, { data: { ...data, p0: { pullRequest: { ...pr, commits: null } }, p1: null },
      errors: [{ path: ["p0", "pullRequest", "commits"], message: "private" }, { path: ["p1"], type: "NOT_FOUND" }] });
  });
  const result = await github.read(targets, signal, null);
  assert.equal(result.rows.length, 1);
  assert.equal(result.failed, 2);
  assert.equal(result.rows[0].checks, null);
  assert.equal(result.rows[0].review, "APPROVED");
  assert.ok(result.retryAt && result.retryAt >= now + 120_000);
  await github.read(targets, signal, null);
  assert.equal(calls, 2);
});

test("one reserved row expires and the RPC fills its slot without fetching again", async t => {
  const gh = fakeGhDir(t);
  const { bb, harness } = createFakePluginHost({ pluginId: "mission-control", settings: {
    project: "acme", laneKey: "lane", laneNowValue: "now", kataServer: "https://kata.example",
    kataExecutable: fakeKata, ghExecutable: fakeGh, prLimit: 1, prMaxAgeDays: 1,
  } });
  await plugin(bb);
  t.after(() => harness.lifecycle.dispose());
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  gh.respond({ status: 200, body: { data: {
    p0: { pullRequest: { ...pr, updatedAt: new Date(now - 86_399_000).toISOString(), reviewDecision: null } },
    p1: { pullRequest: { ...pr, state: "MERGED", mergedAt: date, reviewDecision: null } },
  }, errors: [{ path: ["p0", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup"] },
    { path: ["p1", "pullRequest", "reviewDecision"] }] } });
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
  assert.equal(gh.calls().length, 1);
});

test("a late secondary limit keeps skipped rows and backs off across successful first batches", async t => {
  const targets = Array.from({ length: 41 }, (_, i) => parsePr(url + (i + 1))!);
  let clock = now, limited = false, calls = 0;
  t.mock.method(Date, "now", () => clock);
  const github = new GithubReads(async args => {
    calls++;
    const first = fields(args).find(field => field.startsWith("-F n0="));
    if (limited && first === "-F n0=21") return included(429, {});
    if (!limited && first === "-F n0=41" && clock > now) return included(200, { data: { p0: null }, errors: [{ path: ["p0"], type: "NOT_FOUND" }] });
    return included(200, { data: Object.fromEntries(targets.slice(0, 20).map((_, i) => ["p" + i, { pullRequest: pr }])) });
  });
  const good = await github.read(targets, signal, null);
  const cached = { ...emptyPrs(7, "ok"), active: good.rows, fetchedAt: now };
  const load = () => github.read(targets, signal, cached);
  limited = true;
  for (const delay of [60_000, 120_000]) {
    const result = await load();
    assert.equal(result.retryAt, clock + delay);
    assert.equal(result.stale, true);
    assert.deepEqual(result.rows, good.rows);
    const count = calls;
    const skipped = await load();
    assert.deepEqual(skipped.rows, good.rows);
    assert.equal(skipped.stale, true);
    assert.equal(calls, count);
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
