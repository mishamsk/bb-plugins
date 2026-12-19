import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, realpath, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { sealOperation } from "../src/shared/digest.ts";
import type { FeatureId, Item, ToolId } from "../src/shared/model.ts";
import type { HostContext, ProcessInfo } from "../src/shared/source.ts";
import { cachesSource } from "../src/sources/caches/index.ts";
import { fakeHostContext, fakeTools, fixtureRoot, type ScriptedCall } from "./fakes.ts";

const now = Date.UTC(2026, 0, 15);
const hex = (char: string) => char.repeat(64);
const logFlags = ["--logs-dir=/fake/neutral/npm-logs", "--logs-max=0", "--no-update-notifier"];

/** Fictional caches for every tool under one fixture root, and the discovery answers pointing at them. */
async function machine(root: string) {
  const at = (...parts: string[]) => join(root, ...parts);
  const goCache = at("go-build");
  await mkdir(at("npm", "_cacache"), { recursive: true });
  await mkdir(at("npm", "_npx"), { recursive: true });
  await mkdir(at("pnpm", "store", "v10"), { recursive: true });
  await mkdir(at("uv"), { recursive: true });
  await mkdir(at("brew"), { recursive: true });
  await mkdir(at("mise", "node", "20.1.0"), { recursive: true });
  await mkdir(join(goCache, "aa"), { recursive: true });
  await mkdir(join(goCache, "bb"), { recursive: true });
  await writeFile(join(goCache, "README"), "This directory holds cached build artifacts from the Go build system.\nRun \"go clean -cache\" if the directory is getting too large.\n");
  await writeFile(join(goCache, "trim.txt"), "0\n");
  const old = (now - 3 * 24 * 3600_000) / 1000;
  const entries = {
    oldFile: join(goCache, "aa", `${hex("a")}-a`),
    oldDir: join(goCache, "bb", `${hex("b")}-d`),
    recent: join(goCache, "aa", `${hex("c")}-d`),
    otherName: join(goCache, "aa", "notes-a"),
    link: join(goCache, "bb", `${hex("d")}-a`),
  };
  await writeFile(entries.oldFile, "action");
  await mkdir(entries.oldDir);
  await writeFile(join(entries.oldDir, "tool"), "binary");
  await writeFile(entries.recent, "output");
  await writeFile(entries.otherName, "other");
  await symlink(entries.oldFile, entries.link);
  for (const path of [entries.oldFile, entries.oldDir, entries.otherName]) await utimes(path, old, old);
  await utimes(entries.recent, (now - 3600_000) / 1000, (now - 3600_000) / 1000);

  const script: ScriptedCall[] = [
    { tool: "npm", args: ["config", "get", "cache", ...logFlags], result: { stdout: `${at("npm")}\n` } },
    { tool: "pnpm", args: ["store", "path"], result: { stdout: `${at("pnpm", "store", "v10")}\n` } },
    { tool: "uv", args: ["cache", "dir"], result: { stdout: `${at("uv")}\n` } },
    { tool: "ccache", args: ["--show-config"], result: { stdout: `(default) cache_dir = ${at("ccache-missing")}\n(default) max_size = 5.0 GB\n` } },
    { tool: "go", args: ["env", "-json", "GOCACHE", "GOMODCACHE", "GOROOT", "GOPATH"], result: { stdout: JSON.stringify({ GOCACHE: goCache, GOMODCACHE: at("gopath", "pkg", "mod"), GOROOT: "/fake/goroot", GOPATH: at("gopath") }) } },
    { tool: "brew", args: ["--cache"], result: { stdout: `${at("brew")}\n` } },
    { tool: "mise", args: ["ls", "--prunable", "--json"], result: { stdout: JSON.stringify({
      node: [{ version: "20.1.0", install_path: at("mise", "node", "20.1.0") }],
      python: [{ version: "3.12", install_path: at("mise", "python", "3.12"), symlinked_to: at("mise", "python", "3.12.1") }],
    }) } },
  ];
  return { at, goCache, entries, script };
}

function context(script: ScriptedCall[], options: { disabled?: FeatureId[]; missing?: ToolId[]; processes?: ProcessInfo[]; sizes?: Record<string, number> } = {}) {
  const { tools, calls } = fakeTools(script, { missing: options.missing });
  const ctx: HostContext = fakeHostContext({
    tools, now: () => now, sizes: options.sizes, processList: options.processes,
    isDisabled: feature => options.disabled?.includes(feature) ?? false,
  });
  return { ctx, calls };
}

const item = (items: Item[], key: string) => {
  const found = items.find(candidate => candidate.key === key);
  assert.ok(found, `no ${key} item`);
  return found;
};

test("inventory resolves each cache through the tool environment and hides missing, disabled and absent ones", async () => {
  const fixture = await fixtureRoot();
  try {
    const root = await realpath(fixture.root);
    const { at, goCache, script } = await machine(root);
    const { ctx, calls } = context(script, { disabled: ["brew"], missing: ["docker"], sizes: { [at("npm", "_cacache")]: 4096, [goCache]: 81920 } });
    const inventory = await cachesSource.inventory(ctx);

    assert.deepEqual(inventory.items.map(entry => entry.key), ["npm", "pnpm", "uv", "go", "mise"]);
    assert.deepEqual(Object.fromEntries(inventory.tools.map(status => [status.tool, status.state])),
      { npm: "found", pnpm: "found", uv: "found", ccache: "found", go: "found", docker: "missing", brew: "disabled", mise: "found" });
    assert.match(inventory.tools.find(status => status.tool === "ccache")!.message ?? "", /No ccache cache/);
    assert.equal(inventory.status.state, "ok");

    // Read-only discovery only, from the neutral directory; npm logs stay private and Go stays on its local toolchain.
    assert.ok(calls.every(call => call.options?.cwd === "/fake/neutral"));
    assert.ok(!calls.some(call => call.tool === "brew"));
    assert.equal(calls.find(call => call.tool === "go")!.options?.env?.GOTOOLCHAIN, "local");

    const npm = item(inventory.items, "npm");
    assert.deepEqual(npm.paths, [at("npm", "_cacache")]);
    assert.deepEqual(npm.gain, { kind: "exact", bytes: 4096 });
    assert.match(npm.provenance[0]!, /npm config get cache → .*\/npm \(bb worker environment\)/);
    const go = item(inventory.items, "go");
    assert.equal(go.allocatedBytes, 81920);
    assert.match(go.detail ?? "", /2 entries unused for 2\+ days/);
    assert.equal(go.gain.kind, "exact");
    assert.deepEqual(item(inventory.items, "mise").paths, [at("mise", "node", "20.1.0")]);
  } finally { await fixture.cleanup(); }
});

test("plans are exact, pinned to the discovered roots and unchanged at the apply recheck", async () => {
  const fixture = await fixtureRoot();
  try {
    const root = await realpath(fixture.root);
    const { at, goCache, entries, script } = await machine(root);
    const { ctx, calls } = context(script, { missing: ["docker", "ccache"] });
    const scanned = await cachesSource.inventory(ctx);

    const operations = new Map<string, ReturnType<typeof sealOperation>>();
    for (const entry of scanned.items) {
      const result = await cachesSource.plan(ctx, { item: entry, actionId: entry.actions[0]!.id });
      assert.ok(result.ok, `${entry.key}: ${result.ok ? "" : result.refusal.reason}`);
      operations.set(entry.key, sealOperation(result.operation));
    }
    const command = (key: string) => {
      const step = operations.get(key)!.steps[0]!;
      assert.equal(step.type, "command");
      return step.command;
    };
    assert.deepEqual(command("npm").argv, ["/fake/bin/npm", "cache", "clean", "--force", `--cache=${at("npm")}`, ...logFlags]);
    assert.deepEqual(command("pnpm").argv, ["/fake/bin/pnpm", "store", "prune", `--store-dir=${at("pnpm", "store")}`]);
    assert.deepEqual(command("uv").argv, ["/fake/bin/uv", "cache", "prune", "--cache-dir", at("uv"), "--no-config"]);
    assert.deepEqual(command("uv").env, { UV_LOCK_TIMEOUT: "20" });
    assert.deepEqual(command("brew").argv, ["/fake/bin/brew", "cleanup"]);
    assert.equal(command("brew").env.HOMEBREW_NO_AUTOREMOVE, "1");
    assert.deepEqual(command("mise").argv, ["/fake/bin/mise", "prune", "--tools", "--yes"]);
    assert.deepEqual(operations.get("go")!.steps, [{ type: "remove", root: goCache, paths: [entries.oldFile, entries.oldDir] }]);
    assert.equal(operations.get("go")!.gain.kind, "exact");
    assert.ok(!calls.some(call => call.args.includes("clean") || call.args.includes("prune") || call.args.includes("cleanup")), "planning ran a destructive command");

    // Apply recheck: a scoped re-read, then plan again, must give the same digest.
    for (const [key, sealed] of operations) {
      const fresh = await cachesSource.inventory(ctx, { keys: [key] });
      assert.equal(fresh.items.length, 1);
      const again = await cachesSource.plan(ctx, { item: fresh.items[0]!, actionId: sealed.actionId });
      assert.ok(again.ok);
      assert.equal(sealOperation(again.operation).digest, sealed.digest, `${key} digest drifted`);
    }
  } finally { await fixture.cleanup(); }
});

test("busy tools, moved caches and absent tools are refused", async () => {
  const fixture = await fixtureRoot();
  try {
    const root = await realpath(fixture.root);
    const { at, script } = await machine(root);
    const processes: ProcessInfo[] = [
      { pid: 11, ppid: 1, user: "dev", command: "node", args: `/fake/node /fake/lib/npm-cli.js install` },
      { pid: 12, ppid: 1, user: "dev", command: "node", args: `/fake/node /fake/lib/npx-cli.js some-server` },
      { pid: 13, ppid: 1, user: "dev", command: "uvx", args: "uvx some-tool" },
      { pid: 14, ppid: 1, user: "dev", command: "node", args: `${at("mise", "node", "20.1.0")}/bin/node server.js` },
    ];
    const { ctx } = context(script, { missing: ["docker", "ccache"], processes });
    const { items } = await cachesSource.inventory(ctx);
    for (const [key, pattern] of [["npm", /npm install \(pid 11\)/], ["uv", /uvx some-tool \(pid 13\)/], ["mise", /pid 14/]] as const) {
      const result = await cachesSource.plan(ctx, { item: item(items, key), actionId: item(items, key).actions[0]!.id });
      assert.ok(!result.ok && result.refusal.status === "busy", key);
      assert.match(result.refusal.reason, pattern);
      assert.match(item(items, key).disabledReason ?? "", pattern);
    }
    assert.equal(item(items, "pnpm").disabledReason, null);

    const moved = { ...item(items, "pnpm"), paths: [at("elsewhere", "v10")] };
    const changed = await cachesSource.plan(ctx, { item: moved, actionId: "prune" });
    assert.ok(!changed.ok && changed.refusal.status === "changed");

    const gone = await cachesSource.plan(context(script, { missing: ["docker", "ccache", "uv"] }).ctx, { item: item(items, "uv"), actionId: "prune" });
    assert.ok(!gone.ok && gone.refusal.status === "unavailable");
  } finally { await fixture.cleanup(); }
});

const dockerOnly = (calls: ScriptedCall[]) => context(calls, { missing: ["npm", "pnpm", "uv", "ccache", "go", "brew", "mise"] }).ctx;
const dockerInspect = (host: string): ScriptedCall => ({ tool: "docker", args: ["context", "inspect"], result: { stdout: JSON.stringify([{ Name: "local", Endpoints: { docker: { Host: host } } }]) } });

test("Docker is hidden for a remote endpoint or a stopped engine", async () => {
  const remote = await cachesSource.inventory(dockerOnly([dockerInspect("ssh://builder.example")]));
  assert.equal(remote.items.length, 0);
  assert.match(remote.tools.find(status => status.tool === "docker")!.message ?? "", /not a local socket/);
  const stopped = await cachesSource.inventory(dockerOnly([dockerInspect("unix:///fake/run/none.sock")]));
  assert.equal(stopped.items.length, 0);
  assert.match(stopped.tools.find(status => status.tool === "docker")!.message ?? "", /not running/);
});

test("Docker build cache of a running local engine is pruned through that endpoint's own builder", async t => {
  const fixture = await fixtureRoot("ds-");
  const socket = join(await realpath(fixture.root), "d.sock");
  const server = createServer();
  try {
    try {
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
    } catch (error) {
      // Some OS sandboxes forbid creating Unix sockets even in a temporary folder.
      if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("cannot create a Unix socket here");
      throw error;
    }
    const host = `unix://${socket}`;
    const df: ScriptedCall = { tool: "docker", args: ["--host", host, "system", "df", "--format", "{{json .}}"], result: { stdout: `${JSON.stringify({ Type: "Images", Size: "1GB" })}\n${JSON.stringify({ Type: "Build Cache", Size: "3GB", Reclaimable: "2GB" })}\n` } };
    const ctx = dockerOnly([dockerInspect(host), df]);
    const docker = item((await cachesSource.inventory(ctx)).items, "docker");
    assert.match(docker.detail ?? "", /3GB in the engine, 2GB reclaimable/);
    assert.deepEqual(docker.paths, []);
    const planned = await cachesSource.plan(ctx, { item: docker, actionId: "prune-7d" });
    assert.ok(planned.ok);
    const step = planned.operation.steps[0]!;
    assert.ok(step.type === "command");
    assert.deepEqual(step.command.argv, ["/fake/bin/docker", "--host", host, "buildx", "prune", "--builder", "default", "--filter", "until=168h", "--force"]);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await fixture.cleanup();
  }
});
