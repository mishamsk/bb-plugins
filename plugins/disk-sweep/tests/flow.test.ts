/**
 * Scan → dry run → apply through the real server and host services, over a synthetic home folder.
 * The host RPC is answered in-process; dust, dysk and ps are answered by the fixture runner.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { hostSources } from "../src/host/registry.ts";
import { HostService } from "../src/host/service.ts";
import { hostContract } from "../src/shared/contract.ts";
import { sealOperation } from "../src/shared/digest.ts";
import { itemId, operationId, type Item } from "../src/shared/model.ts";
import type { HostSource, ServerSource } from "../src/shared/source.ts";
import { createHostClient, ServerService } from "../src/server/service.ts";
import { fixtureRoot, fixtureRunner, placeholderTool } from "./fakes.ts";

const minute = 60 * 1000;

/** Like the versions source: no size at inventory, exact gain from the filled size in plan, a remove step. */
function releasesSource(root: string): HostSource {
  async function rows() {
    let names: string[] = [];
    try { names = (await readdir(root)).sort(); } catch { return []; }
    return Promise.all(names.slice(0, -1).map(async name => ({ name, path: join(root, name), ino: String((await lstat(join(root, name))).ino) })));
  }
  return {
    id: "versions",
    async inventory(_ctx, scope) {
      const items = (await rows()).filter(row => !scope || scope.keys.includes(row.name)).map((row): Item => ({
        id: itemId("versions", row.name), source: "versions", key: row.name, group: "example-tool", label: `Example tool ${row.name}`, detail: null,
        paths: [row.path], allocatedBytes: null, gain: { kind: "exact", bytes: null }, provenance: ["fixture"], disabledReason: null, threads: [], notes: [],
        actions: [{ id: "remove", label: "Remove", mode: "apply", extraConfirm: null, disabledReason: null }],
      }));
      return { items, tools: [], status: { source: "versions", state: "ok", message: null, durationMs: 0 } };
    },
    async plan(_ctx, { item, actionId }) {
      const row = (await rows()).find(candidate => candidate.name === item.key);
      if (!row) return { ok: false, refusal: { itemId: item.id, actionId, status: "changed", reason: "gone" } };
      return { ok: true, operation: {
        id: operationId(item.id, actionId), itemId: item.id, source: "versions", actionId, title: `Remove ${row.name}`, effects: "Removes one older release.",
        steps: [{ type: "remove", root, paths: [row.path] }], measurePaths: [row.path], extraConfirm: null,
        gain: item.allocatedBytes === null ? item.gain : { kind: "exact", bytes: item.allocatedBytes }, fingerprint: `ino=${row.ino}`,
      } };
    },
  };
}

/** Like a cache tool: a fixed command through the resolved tool. */
const cacheSource: HostSource = {
  id: "caches",
  async inventory(ctx) {
    const npm = await ctx.tools.resolve("npm");
    const items: Item[] = npm.state !== "found" ? [] : [{
      id: itemId("caches", "npm"), source: "caches", key: "npm", group: "npm", label: "npm cache", detail: null, paths: [join(ctx.home, ".npm/_cacache")],
      allocatedBytes: null, gain: { kind: "about", bytes: null }, provenance: ["npm config get cache"], disabledReason: null, threads: [], notes: [],
      actions: [{ id: "clean", label: "Clean", mode: "apply", extraConfirm: null, disabledReason: null }],
    }];
    return { items, tools: [npm], status: { source: "caches", state: "ok", message: null, durationMs: 0 } };
  },
  async plan(ctx, { item, actionId }) {
    const command = await ctx.tools.command("npm", ["cache", "clean", "--force"], { env: { NPM_CONFIG_LOGS_DIR: join(ctx.neutralCwd, "npm-logs") } });
    if (!command) return { ok: false, refusal: { itemId: item.id, actionId, status: "unavailable", reason: "npm missing" } };
    return { ok: true, operation: {
      id: operationId(item.id, actionId), itemId: item.id, source: "caches", actionId, title: "Clean npm cache", effects: "Removes _cacache.",
      steps: [{ type: "command", command }], measurePaths: item.paths, extraConfirm: null, gain: item.gain, fingerprint: "npm",
    } };
  },
};

/** Like thread storage: already sized on the server, a server step then a host removal with an extra confirmation. */
function storageSource(root: string, executed: string[]): ServerSource {
  return {
    id: "thread-storage",
    async inventory(_ctx, scope) {
      let names: string[] = [];
      try { names = (await readdir(root)).sort(); } catch { /* none */ }
      const items = names.filter(name => !scope || scope.keys.includes(name)).map((name): Item => ({
        id: itemId("thread-storage", name), source: "thread-storage", key: name, group: "thread-storage", label: `Storage of ${name}`, detail: null,
        paths: [join(root, name)], allocatedBytes: 777, gain: { kind: "exact", bytes: null }, provenance: ["fixture"], disabledReason: null,
        threads: [{ threadId: name, title: null, relation: "storage", archived: true, archivedAt: 1, status: null }], notes: [],
        actions: [{ id: "remove", label: "Remove", mode: "apply", extraConfirm: "Saved files may be the only copy.", disabledReason: null }],
      }));
      return { items, tools: [], status: { source: "thread-storage", state: "ok", message: null, durationMs: 0 } };
    },
    async plan(_ctx, { item, actionId }) {
      return { ok: true, operation: {
        id: operationId(item.id, actionId), itemId: item.id, source: "thread-storage", actionId, title: `Remove storage of ${item.key}`, effects: "Removes saved files.",
        steps: [{ type: "server", action: "note", target: { threadId: item.key }, description: "Record the removal" }, { type: "remove", root, paths: item.paths }],
        measurePaths: item.paths, extraConfirm: "Saved files may be the only copy.", gain: item.gain, fingerprint: item.key,
      } };
    },
    async execute(_ctx, operation) { executed.push(operation.id); return { status: "done", reason: null, output: "noted" }; },
  };
}

async function setup(t: TestContext) {
  const { root: raw, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const root = await realpath(raw);
  const home = join(root, "home");
  const releases = join(home, ".example-tool/releases");
  const storage = join(home, ".bb-storage");
  for (const name of ["1.0.0", "1.1.0", "2.0.0"]) {
    await mkdir(join(releases, name), { recursive: true });
    await writeFile(join(releases, name, "binary"), "x".repeat(1000));
  }
  await mkdir(join(home, ".npm/_cacache"), { recursive: true });
  await writeFile(join(home, ".npm/_cacache/blob"), "y".repeat(500));
  await mkdir(join(storage, "thr_one"), { recursive: true });
  await writeFile(join(storage, "thr_one/notes.md"), "z".repeat(300));
  await mkdir(join(home, "media"), { recursive: true });
  await writeFile(join(home, "media/video"), "m".repeat(5000));
  const tools = join(root, "tools");
  const binaries = { dust: [await placeholderTool(tools, "dust")], dysk: [await placeholderTool(tools, "dysk")], npm: [await placeholderTool(tools, "npm")] };
  const fixture = fixtureRunner({ volume: { mount: "/fixture", totalBytes: 100_000, freeBytes: 40_000 }, other: argv => argv[0] === binaries.npm[0] ? { stdout: "cleaned" } : undefined });
  const hostDeps = {
    runner: fixture.runner, sources: [releasesSource(releases), cacheSource], dataDir: join(root, "plugin-data"), home, platform: "linux" as const,
    workerEnv: { PATH: "" }, loginShell: null, now: () => clock.now,
  };
  const clock = { now: Date.UTC(2026, 0, 15) };
  const hosts = { current: new HostService(hostDeps) };
  const machines = JSON.stringify({ "*": { shell: "none", binaries } });
  const callHost = async ({ method, input, signal }: { method: string; input: unknown; signal?: AbortSignal }) => {
    const spec = hostContract[method as keyof typeof hostContract];
    const parsed = spec.input.parse(input) as never;
    const live = signal ?? new AbortController().signal;
    const service = hosts.current as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const call = method === "probe" || method === "volume" ? service[method]!((parsed as { machine: unknown }).machine, live)
      : method === "scan" ? service.scan!(parsed, live, () => {}) : service[method]!(parsed, live);
    return spec.output.parse(await call);
  };
  const host = { id: "host-fixture", name: "fixture-box", status: "connected", lifecycle: { phase: "active" }, os: { family: "linux" } };
  const fake = createFakePluginHost({
    pluginId: "disk-sweep", experimental_hostEntry: true, settings: { machines, scanTimeoutMinutes: 5 },
    sdk: { hosts: { list: async () => [host] } } as never, experimental_callHostRpc: callHost,
  });
  t.after(() => fake.harness.lifecycle.dispose());
  const executed: string[] = [];
  const service = new ServerService({
    host: createHostClient(fake.bb), sources: [storageSource(storage, executed)], sdk: fake.bb.sdk,
    settings: async () => ({ machines, scanTimeoutMinutes: 5 }), storeDir: () => join(root, "store"),
    publish: () => {}, log: () => {}, now: () => clock.now,
  });
  return { root, home, releases, storage, binaries, fixture, hostDeps, hosts, clock, service, executed, fake };
}

test("scan, dry run and apply run only re-derived operations, once", async t => {
  const { home, releases, storage, binaries, fixture, hostDeps, hosts, clock, service, executed } = await setup(t);
  const report = await service.scanNow("fixture-box");
  const release = report.items.find(item => item.id === "versions:1.0.0")!;
  assert.deepEqual([release.allocatedBytes, release.gain], [1000, { kind: "exact", bytes: 1000 }]);
  assert.equal(report.items.find(item => item.id === "versions:2.0.0"), undefined);
  assert.deepEqual(report.items.find(item => item.source === "thread-storage")?.allocatedBytes, 777);
  // Already sized on the server: the host never ran dust on that folder.
  assert.ok(!fixture.calls.some(argv => argv.at(-1) === join(storage, "thr_one")));
  assert.deepEqual(report.volume, { mount: "/fixture", filesystem: "fixture", totalBytes: 100_000, usedBytes: 60_000, availableBytes: 40_000 });
  assert.equal(report.uncovered?.largest[0]?.path, join(home, "media/video"));

  const plan = await service.dryRun("host-fixture", report.scanId, [
    { itemId: "versions:1.0.0", actionId: "remove" }, { itemId: "caches:npm", actionId: "clean" },
    { itemId: "thread-storage:thr_one", actionId: "remove" }, { itemId: "versions:9.9.9", actionId: "remove" },
  ]);
  assert.deepEqual(plan.operations.map(operation => operation.id), ["thread-storage:thr_one#remove", "versions:1.0.0#remove", "caches:npm#clean"]);
  assert.deepEqual(plan.refused.map(refusal => refusal.itemId), ["versions:9.9.9"]);
  assert.deepEqual(plan.totals, { operations: 3, exactBytes: 1777, aboutBytes: 500, upToBytes: 0, unknownCount: 0 });

  // The host rejects a tampered operation even with a matching digest: it re-derives and compares.
  const npmOperation = plan.operations.find(operation => operation.source === "caches")!;
  const step = npmOperation.steps[0]!;
  assert.equal(step.type, "command");
  const tampered = sealOperation({ ...npmOperation, steps: [{ type: "command", command: { ...(step.type === "command" ? step.command : null)!, argv: [binaries.npm[0]!, "--tampered"] } }] });
  const refused = await hosts.current.apply({ machine: { machineId: "host-fixture", shell: "none", binaries, disabled: [] }, operation: tampered }, new AbortController().signal);
  assert.equal(refused.status, "skipped");
  assert.ok(!fixture.calls.some(argv => argv.includes("--tampered")));

  // Sizes drift after review and the worker restarts: neither changes what was approved.
  await writeFile(join(releases, "1.0.0/extra"), "grown");
  hosts.current = new HostService(hostDeps);

  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 2, acknowledged: [] }), /Confirm all 3/);
  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 3, acknowledged: [] }), /Confirm the warning/);
  const { done } = await service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 3, acknowledged: ["thread-storage:thr_one#remove"] });
  const run = await done;
  assert.deepEqual(run.outcomes.map(outcome => [outcome.operationId, outcome.status]), [
    ["thread-storage:thr_one#remove", "done"], ["versions:1.0.0#remove", "done"], ["caches:npm#clean", "done"],
  ]);
  assert.deepEqual(executed, ["thread-storage:thr_one#remove"]);
  assert.deepEqual((await readdir(releases)).sort(), ["1.1.0", "2.0.0"]);
  assert.deepEqual(await readdir(storage), []);
  const npmCall = fixture.calls.find(argv => argv[0] === binaries.npm[0])!;
  assert.deepEqual(npmCall, [binaries.npm[0], "cache", "clean", "--force"]);
  assert.deepEqual([run.freeBefore, run.state], [40_000, "done"]);

  // Single use, and a cleanup needs a fresh scan before the next review.
  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 3, acknowledged: ["thread-storage:thr_one#remove"] }), /no longer valid/);
  await assert.rejects(service.dryRun("host-fixture", report.scanId, [{ itemId: "versions:1.1.0", actionId: "remove" }]), /Scan again/);

  // A review expires, and a target replaced after review is skipped.
  const second = await service.scanNow("host-fixture");
  const stale = await service.dryRun("host-fixture", second.scanId, [{ itemId: "versions:1.1.0", actionId: "remove" }]);
  clock.now += 6 * minute;
  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: stale.token, confirmCount: 1, acknowledged: [] }), /expired/);
  const third = await service.scanNow("host-fixture");
  const review = await service.dryRun("host-fixture", third.scanId, [{ itemId: "versions:1.1.0", actionId: "remove" }]);
  await rename(join(releases, "1.1.0"), join(releases, "moved"));
  await mkdir(join(releases, "1.1.0"));
  await rm(join(releases, "moved"), { recursive: true });
  const replaced = await (await service.beginApply({ machineId: "host-fixture", token: review.token, confirmCount: 1, acknowledged: [] })).done;
  assert.deepEqual(replaced.outcomes.map(outcome => outcome.status), ["skipped"]);
  assert.ok((await lstat(join(releases, "1.1.0"))).isDirectory());
});

test("the command line only scans, and prints a bounded report", async t => {
  const { fake } = await setup(t);
  plugin(fake.bb);
  const cli = fake.harness.registrations.cli;
  assert.ok(cli);
  const scanned = await fake.harness.runCli(["scan", "--machine", "fixture-box"]);
  assert.equal(scanned.exitCode, 0);
  assert.match(scanned.stdout ?? "", /Disk Sweep report for fixture-box[\s\S]*Cleanup is available only from the Disk Sweep page/);
  const json = JSON.parse((await fake.harness.runCli(["scan", "--machine", "host-fixture", "--json"])).stdout ?? "{}");
  assert.equal(json.machineId, "host-fixture");
  const unknown = await fake.harness.runCli(["clean"]);
  assert.notEqual(unknown.exitCode, 0);
  assert.deepEqual(await fake.harness.callRpc("machines", null), { machines: [{ id: "host-fixture", name: "fixture-box", connected: true, platform: "linux" }] });
});

test("the real cache and version sources go from scan to apply on a synthetic home", async t => {
  const { root: raw, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const root = await realpath(raw);
  const home = join(root, "home");
  // Codex releases: 0.8.0 is current, 0.10.0 newest, 0.9.0 removable.
  const releases = join(home, ".codex/packages/standalone/releases");
  const target = "aarch64-apple-darwin";
  for (const version of ["0.8.0", "0.9.0", "0.10.0"]) {
    const path = join(releases, `${version}-${target}`);
    await mkdir(join(path, "bin"), { recursive: true });
    await writeFile(join(path, "bin/codex"), "x".repeat(2000), { mode: 0o755 });
    await writeFile(join(path, "codex-package.json"), JSON.stringify({ version, target, entrypoint: "bin/codex" }));
  }
  await symlink(`releases/0.8.0-${target}`, join(releases, "../current"));
  const npmRoot = join(home, ".npm");
  await mkdir(join(npmRoot, "_cacache"), { recursive: true });
  await writeFile(join(npmRoot, "_cacache/blob"), "y".repeat(700));
  const tools = join(root, "tools");
  const binaries = { dust: [await placeholderTool(tools, "dust")], dysk: [await placeholderTool(tools, "dysk")], npm: [await placeholderTool(tools, "npm")] };
  const fixture = fixtureRunner({ other: argv => {
    if (argv[0] !== binaries.npm[0]) return undefined;
    if (argv.slice(1, 4).join(" ") === "config get cache") return { stdout: `${npmRoot}\n` };
    if (argv.slice(1, 3).join(" ") === "cache clean") return { stdout: "" };
    return undefined;
  } });
  const dataDir = join(root, "plugin-data");
  const hostDeps = { runner: fixture.runner, sources: hostSources, dataDir, home, platform: "darwin" as const, workerEnv: { PATH: "" }, loginShell: null, now: () => Date.now() };
  const hosts = { current: new HostService(hostDeps) };
  const machines = JSON.stringify({ "*": { shell: "none", binaries } });
  const fake = createFakePluginHost({
    pluginId: "disk-sweep", experimental_hostEntry: true, settings: { machines, scanTimeoutMinutes: 5 },
    sdk: { hosts: { list: async () => [{ id: "host-fixture", name: "fixture-mac", status: "connected", lifecycle: { phase: "active" }, os: { family: "macos" } }] } } as never,
    experimental_callHostRpc: async ({ method, input, signal }) => {
      const spec = hostContract[method as keyof typeof hostContract];
      const parsed = spec.input.parse(input) as never;
      const live = signal ?? new AbortController().signal;
      const service = hosts.current as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const result = method === "volume" ? service.volume!((parsed as { machine: unknown }).machine, live)
        : method === "scan" ? service.scan!(parsed, live, () => {}) : service[method]!(parsed, live);
      return spec.output.parse(await result);
    },
  });
  t.after(() => fake.harness.lifecycle.dispose());
  const service = new ServerService({
    host: createHostClient(fake.bb), sources: [], sdk: fake.bb.sdk, settings: async () => ({ machines, scanTimeoutMinutes: 5 }),
    storeDir: () => join(root, "store"), publish: () => {}, log: () => {}, now: () => Date.now(),
  });

  const report = await service.scanNow("fixture-mac");
  const release = report.items.find(item => item.source === "versions" && item.actions.length > 0)!;
  assert.deepEqual([release.paths, release.gain.kind, release.gain.bytes !== null && release.gain.bytes > 0], [[join(releases, `0.9.0-${target}`)], "exact", true]);
  const npm = report.items.find(item => item.id === "caches:npm")!;
  assert.deepEqual([npm.allocatedBytes, npm.gain], [700, { kind: "exact", bytes: 700 }]);
  // No other cache tool is on this machine, so none is shown; snapshots were not readable here.
  assert.deepEqual(report.items.filter(item => item.source === "caches").map(item => item.key), ["npm"]);
  assert.equal(report.snapshots.state, "error");

  const plan = await service.dryRun("host-fixture", report.scanId, [{ itemId: release.id, actionId: "remove" }, { itemId: npm.id, actionId: "clean" }]);
  assert.deepEqual(plan.refused, []);
  assert.deepEqual(plan.operations.map(operation => operation.gain.bytes !== null), [true, true]);
  const clean = plan.operations.find(operation => operation.source === "caches")!.steps[0]!;
  assert.ok(clean.type === "command" && clean.command.cwd === join(dataDir, "neutral"));

  hosts.current = new HostService(hostDeps);
  const run = await (await service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 2, acknowledged: [] })).done;
  assert.deepEqual(run.outcomes.map(outcome => outcome.status), ["done", "done"]);
  assert.deepEqual((await readdir(releases)).sort(), [`0.10.0-${target}`, `0.8.0-${target}`]);
  assert.ok(fixture.calls.some(argv => argv[0] === binaries.npm[0] && argv[1] === "cache" && argv[2] === "clean"));
});
