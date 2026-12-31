import assert from "node:assert/strict";
import { link, mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sealOperation } from "../src/shared/digest.ts";
import { itemSchema, operationSchema, type Item } from "../src/shared/model.ts";
import type { ProcessInfo } from "../src/shared/source.ts";
import { versionsSource } from "../src/sources/versions/index.ts";
import { selectAll, toggleItem } from "../ui/logic.ts";
import { fakeHostContext, fixtureRoot } from "./fakes.ts";

async function fixture(t: TestContext) {
  const { root, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const home = await realpath(root);
  const processList: ProcessInfo[] = [];
  const ctx = fakeHostContext({ home, processList });
  const scan = async () => (await versionsSource.inventory(ctx)).items.map(item => itemSchema.parse(item));
  const plan = (item: Item, actionId = "remove") => versionsSource.plan(ctx, { item, actionId });
  async function review(item: Item) {
    const result = await plan(item);
    assert.ok(result.ok);
    return operationSchema.parse(sealOperation(result.operation));
  }
  async function busy(item: Item, command: string) {
    processList.push({ command, args: "", pid: 42, ppid: 1, user: "example" });
    const result = await plan(item);
    assert.ok(!result.ok && result.refusal.status === "busy");
    processList.pop();
  }
  return { ctx, home, scan, plan, review, busy };
}

const binary = (path: string) => writeFile(path, "fixture", { mode: 0o755 });

test("Codex compares numeric versions per target and rechecks current and process use", async t => {
  const { home, scan, busy, review, plan } = await fixture(t);
  const root = join(home, ".codex/packages/standalone/releases");
  const target = "aarch64-apple-darwin";
  const names = ["0.9.0", "0.10.0", "0.8.0"].map(version => version + "-" + target);
  for (const name of names) {
    const path = join(root, name);
    await mkdir(join(path, "bin"), { recursive: true });
    await binary(join(path, "bin/codex"));
    await writeFile(join(path, "codex-package.json"), JSON.stringify({
      version: name.split("-")[0], target, entrypoint: "bin/codex",
    }));
  }
  const link = join(root, "../current");
  await symlink("releases/" + names[2], link);
  const rows = await scan();
  const candidates = rows.filter(row => row.actions.length);
  assert.equal(candidates.length, 1);
  const [item] = candidates;
  const path = join(root, names[0]);
  assert.deepEqual((await review(item)).steps, [{ type: "remove", root, paths: [path] }]);
  assert.deepEqual(rows.map(row => row.disabledReason?.split(":")[0] ?? null).sort(), ["Current release", "Newest known version in this channel", null].sort());
  await busy(item, join(path, "bin/codex"));
  await rename(link, link + ".previous");
  await symlink("releases/" + names[0], link);
  const changed = await plan(item);
  assert.ok(!changed.ok && changed.refusal.status === "changed");
});

test("only real use blocks an older Codex, and Force is an individual, separately confirmed choice", async t => {
  const { home, ctx, scan, plan } = await fixture(t);
  const root = join(home, ".codex/packages/standalone/releases");
  const target = "aarch64-apple-darwin";
  for (const version of ["1.0.0", "1.1.0"]) {
    const path = join(root, `${version}-${target}`);
    await mkdir(join(path, "bin"), { recursive: true });
    await binary(join(path, "bin/codex"));
    await writeFile(join(path, "codex-package.json"), JSON.stringify({ version, target, entrypoint: "bin/codex" }));
  }
  await symlink(`releases/1.1.0-${target}`, join(root, "../current"));
  const old = async () => (await scan()).find(row => row.label.endsWith("1.0.0"))!;
  const program = (path: string) => join(root, `${path}-${target}`, "bin/codex");
  const codex: ProcessInfo = { command: "codex", args: "codex exec", pid: 42, ppid: 1, user: "example" };

  // A prompt that names Codex and its version, and a Codex that runs the current release.
  ctx.processes = async () => [{ ...codex, command: "node", args: `node agent.js "why is codex 1.0.0-${target} still installed"`, pid: 7 }, codex];
  ctx.executables = async () => new Map([[42, [program("1.1.0")]]]);
  const free = await old();
  assert.deepEqual(free.actions.map(offer => [offer.id, offer.disabledReason]), [["remove", null]]);
  assert.ok(!(await plan(free, "force-remove")).ok, "nothing to force");

  for (const [files, reason] of [[new Map([[42, [program("1.0.0")]]]), /process 42 runs from this release/], [new Map(), /could not read which release/]] as const) {
    ctx.executables = async () => files;
    const item = await old();
    const [remove, force] = item.actions;
    assert.equal(item.disabledReason, null);
    assert.match(remove!.disabledReason!, reason);
    assert.equal(force!.id, "force-remove");
    assert.match(force!.extraConfirm!, /[Rr]emoving it can break that program/);
    assert.doesNotMatch(force!.extraConfirm!, /42/, "the confirmation holds no process details");
    assert.equal(selectAll(new Map(), [item]).size + toggleItem(new Map(), item, true).size, 0);
    const refused = await plan(item);
    assert.ok(!refused.ok && refused.refusal.status === "busy");
    const forced = await plan(item, "force-remove");
    assert.ok(forced.ok);
    assert.equal(forced.operation.extraConfirm, force!.extraConfirm);
    assert.deepEqual(forced.operation.steps, [{ type: "remove", root, paths: [join(root, `1.0.0-${target}`)] }]);
  }
  // Current and unrecognized releases are never forced, whatever runs.
  const blocked = await old();
  const current = (await scan()).find(row => row.label.endsWith("1.1.0"))!;
  assert.deepEqual(current.actions, []);
  assert.ok(!(await plan(current, "force-remove")).ok);
  await writeFile(join(root, `1.0.0-${target}`, "codex-package.json"), "{}");
  const broken = await plan(blocked, "force-remove");
  assert.ok(!broken.ok && broken.refusal.status === "changed");
  assert.match((await scan()).find(row => row.paths[0]!.includes("1.0.0"))!.disabledReason!, /^Not recognized as a complete release\. ./);
});

test("VS Code pairs only matching commits and protects the LRU head independently of version", async t => {
  const { home, scan, review, busy, plan } = await fixture(t);
  const root = join(home, ".vscode-server");
  const servers = join(root, "cli/servers");
  const commits = ["c", "a", "b"].map(value => value.repeat(40));
  const builds = commits.map(commit => "Stable-" + commit);
  for (const [i, commit] of commits.entries()) {
    const path = join(servers, builds[i], "server");
    await mkdir(path, { recursive: true });
    await binary(join(path, "node"));
    await writeFile(join(path, "product.json"), JSON.stringify({ commit, quality: "stable" }));
    await writeFile(join(path, "package.json"), JSON.stringify({ version: "1." + i + ".0" }));
  }
  const cli = join(root, "code-" + commits[1]);
  await binary(cli);
  await binary(join(root, "code-" + "d".repeat(40)));
  const lru = join(servers, "lru.json");
  await writeFile(lru, JSON.stringify(builds));
  assert.ok((await scan()).every(row => row.disabledReason || row.actions[0].id === "remove-unverified"));
  await binary(join(root, "code-" + commits[2]));
  const rows = await scan();
  assert.equal(rows.length, 4);
  const candidates = rows.filter(row => row.actions[0]?.id === "remove");
  assert.equal(candidates.length, 1);
  const [item] = candidates;
  assert.deepEqual((await review(item)).steps, [{ type: "remove", root, paths: [join(servers, builds[1]), cli] }]);
  assert.ok(!(await plan(item, "remove-unverified")).ok);
  await busy(item, cli);
  await writeFile(lru, JSON.stringify(builds.slice(1)));
  const changed = await plan(item);
  assert.ok(!changed.ok && changed.refusal.status === "changed");
});

test("Zed isolates channels, skips unknowns and detects a replaced binary on scoped review", async t => {
  const { home, ctx, scan, review, busy } = await fixture(t);
  assert.deepEqual(await scan(), []);
  const root = join(home, ".zed_server");
  await mkdir(root);
  const path = join(root, "zed-remote-server-stable-1.0.0");
  await binary(path);
  for (const suffix of ["stable-2.0.0", "preview-0.9.0", "stable-unknown"]) {
    await binary(join(root, "zed-remote-server-" + suffix));
  }
  const rows = await scan();
  assert.equal(rows.length, 4);
  const candidates = rows.filter(row => row.actions.length);
  assert.equal(candidates.length, 1);
  const [item] = candidates;
  const operation = await review(item);
  assert.deepEqual(operation.steps, [{ type: "remove", root, paths: [path] }]);
  assert.equal(await readFile(path, "utf8"), "fixture");
  await busy(item, path);
  await rename(path, path + ".previous");
  await binary(path);
  const scoped = await versionsSource.inventory(ctx, { keys: [item.key] });
  assert.equal(scoped.items.length, 1);
  assert.notEqual((await review(scoped.items[0])).digest, operation.digest);
  await symlink(path, join(root, "current"));
  assert.ok((await scan()).every(row => row.disabledReason));
  ctx.isDisabled = id => id === "zed";
  assert.deepEqual(await scan(), []);
});

test("standalone VS Code CLIs require explicit risk confirmation and fresh identity", async t => {
  const { home, ctx, scan, plan } = await fixture(t);
  const root = join(home, ".vscode-server");
  const servers = join(root, "cli/servers");
  await mkdir(servers, { recursive: true });
  const commits = ["a", "b", "c"].map(value => value.repeat(40));
  const paths = commits.map(commit => join(root, "code-" + commit));
  for (const path of paths) await binary(path);
  await binary(join(root, "code-short"));
  assert.deepEqual((await scan()).map(row => row.actions.map(action => action.id)),
    commits.map(() => ["remove-unverified"]));
  await symlink(paths[2], join(root, "current"));
  await link(paths[1], join(root, "copy"));
  const candidates = (await scan()).filter(row => row.actions.length);
  assert.equal(candidates.length, 1);
  const [item] = candidates;
  const [offer] = item.actions;
  assert.equal(offer.id, "remove-unverified");
  assert.equal(offer.label, "Remove unverified release");
  assert.ok(offer.extraConfirm);
  assert.ok(!(await plan(item)).ok);
  const result = await plan(item, offer.id);
  assert.ok(result.ok);
  const operation = operationSchema.parse(sealOperation(result.operation));
  assert.equal(operation.extraConfirm, offer.extraConfirm);
  assert.deepEqual(operation.steps, [{ type: "remove", root, paths: [paths[0]] }]);
  assert.ok(operation.effects.includes(paths[0]));
  const lru = join(servers, "lru.json");
  await writeFile(lru, JSON.stringify(["Stable-" + commits[0]]));
  assert.ok(!(await plan(item, offer.id)).ok);
  await writeFile(lru, "[]");
  await rename(paths[0], paths[0] + ".old");
  await binary(paths[0]);
  assert.ok(!(await plan(item, offer.id)).ok);
  assert.deepEqual((await versionsSource.inventory(ctx, { keys: [item.key] })).items, []);
});

test("unknown VS Code servers require matching product identity and idle processes", async t => {
  const { home, ctx, scan, plan } = await fixture(t);
  const root = join(home, ".vscode-server");
  const servers = join(root, "cli/servers");
  const commit = "a".repeat(40);
  const build = join(servers, "Stable-" + commit);
  const cli = join(root, "code-" + commit);
  for (const name of [commit, "b".repeat(40), "short"]) {
    const server = join(servers, "Stable-" + name, "server");
    await mkdir(server, { recursive: true });
    await binary(join(server, "node"));
    await writeFile(join(server, "product.json"), JSON.stringify({ commit }));
  }
  await binary(cli);
  const candidates = (await scan()).filter(row => row.actions.length);
  assert.equal(candidates.length, 1);
  const [item] = candidates;
  const action = "remove-unverified";
  const result = await plan(item, action);
  assert.ok(result.ok);
  assert.deepEqual(result.operation.steps, [{ type: "remove", root, paths: [build, cli] }]);
  ctx.processes = async () => [{ command: cli, args: "", pid: 42, ppid: 1, user: "example" }];
  const busy = await plan(item, action);
  assert.ok(!busy.ok && busy.refusal.status === "busy");
  ctx.processes = async () => { throw new Error("unavailable"); };
  const unavailable = await plan(item, action);
  assert.ok(!unavailable.ok && unavailable.refusal.status === "unavailable");
  ctx.processes = async () => [];
  await writeFile(join(servers, "lru.json"), JSON.stringify(["Stable-" + commit]));
  assert.ok(!(await plan(item, action)).ok);
  await writeFile(join(servers, "lru.json"), "[]");
  await symlink("product.json", join(build, "server/package.json"));
  assert.ok((await scan()).every(row => row.disabledReason));
});
