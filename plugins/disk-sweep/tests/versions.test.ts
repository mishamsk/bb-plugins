import assert from "node:assert/strict";
import { mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sealOperation } from "../src/shared/digest.ts";
import { itemSchema, operationSchema, type Item } from "../src/shared/model.ts";
import type { ProcessInfo } from "../src/shared/source.ts";
import { versionsSource } from "../src/sources/versions/index.ts";
import { fakeHostContext, fixtureRoot } from "./fakes.ts";

async function fixture(t: TestContext) {
  const { root, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const home = await realpath(root);
  const processList: ProcessInfo[] = [];
  const ctx = fakeHostContext({ home, processList });
  const scan = async () => (await versionsSource.inventory(ctx)).items.map(item => itemSchema.parse(item));
  const plan = (item: Item) => versionsSource.plan(ctx, { item, actionId: "remove" });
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
  await busy(item, join(path, "bin/codex"));
  await rename(link, link + ".previous");
  await symlink("releases/" + names[0], link);
  const changed = await plan(item);
  assert.ok(!changed.ok && changed.refusal.status === "changed");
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
  assert.ok((await scan()).every(row => row.disabledReason));
  await binary(join(root, "code-" + commits[2]));
  const rows = await scan();
  assert.equal(rows.length, 4);
  const candidates = rows.filter(row => row.actions.length);
  assert.equal(candidates.length, 1);
  const [item] = candidates;
  assert.deepEqual((await review(item)).steps, [{ type: "remove", root, paths: [join(servers, builds[1]), cli] }]);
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
