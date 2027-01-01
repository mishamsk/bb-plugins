/**
 * Scan → dry run → apply through the real server and host services, over a synthetic home folder.
 * The host RPC is answered in-process; dust, dysk and ps are answered by the fixture runner.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, readdir, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { cachesSource } from "../src/sources/caches/index.ts";
import { hostSources } from "../src/host/registry.ts";
import { HostService, readWorktreeBranch } from "../src/host/service.ts";
import { threadStorageSource, worktreesSource } from "../src/sources/bb/index.ts";
import { hostContract } from "../src/shared/contract.ts";
import { sealOperation } from "../src/shared/digest.ts";
import { itemId, operationId, type Item, type MachineFreeSpace, type MachineState, type ReviewedPlan } from "../src/shared/model.ts";
import type { HostSource, ServerSource } from "../src/shared/source.ts";
import { sections, selectAll, toggleItem } from "../ui/logic.ts";
import { formatReport, reportJson } from "../src/server/format.ts";
import { createHostClient, ServerService, userCaller } from "../src/server/service.ts";
import { fixtureRoot, fixtureRunner, placeholderTool } from "./fakes.ts";

const day = 24 * 60 * 60 * 1000;
const me = userCaller("user-fixture");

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
    const candidates = (await readdir(item.paths[0]!)).map(name => join(item.paths[0]!, name));
    return { ok: true, operation: {
      id: operationId(item.id, actionId), itemId: item.id, source: "caches", actionId, title: "Clean npm cache", effects: `Preview: ${candidates.join(", ")}`,
      steps: [{ type: "command", command }], measurePaths: candidates, extraConfirm: null, gain: item.gain, fingerprint: `preview=${JSON.stringify(candidates)}`,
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

type SetupOptions = { mise?: (args: string) => string; beforeDust?: (path: string) => void | Promise<void>; deny?: string[]; withoutDust?: boolean; beforePlan?: () => Promise<void> };

async function setup(t: TestContext, options: SetupOptions = {}) {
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
  const mise = options.mise ? await placeholderTool(tools, "mise") : null;
  const fixture = fixtureRunner({
    volume: { mount: "/fixture", totalBytes: 100_000, freeBytes: 40_000 }, beforeDust: path => options.beforeDust?.(path), deny: options.deny,
    other: argv => argv[0] === mise ? { stdout: options.mise!(argv.slice(1).join(" ")) } : argv[0] === binaries.npm[0] ? { stdout: "cleaned" } : undefined,
  });
  const hostDeps = {
    runner: fixture.runner, sources: [releasesSource(releases), mise ? cachesSource : cacheSource], dataDir: join(root, "plugin-data"), home, platform: "linux" as const,
    workerEnv: { PATH: "" }, loginShell: null, now: () => clock.now,
  };
  const clock = { now: Date.UTC(2026, 0, 15) };
  const hosts = { current: new HostService(hostDeps) };
  const machines = JSON.stringify({ "*": { shell: "none", binaries: mise ? { dust: binaries.dust, dysk: binaries.dysk, mise: [mise] } : options.withoutDust ? { dysk: binaries.dysk, npm: binaries.npm } : binaries } });
  const callHost = async ({ method, input, signal }: { method: string; input: unknown; signal?: AbortSignal }) => {
    if (method === "plan") await options.beforePlan?.();
    const spec = hostContract[method as keyof typeof hostContract];
    const parsed = spec.input.parse(input) as never;
    const live = signal ?? new AbortController().signal;
    const service = hosts.current as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const call = method === "probe" || method === "volume" ? service[method]!((parsed as { machine: unknown }).machine, live)
      : method === "scan" ? service.scan!(parsed, live, () => {}) : service[method]!(parsed, live);
    return spec.output.parse(await call);
  };
  const host = { id: "host-fixture", name: "fixture-box", status: "connected", type: "persistent", lifecycle: { phase: "active" }, os: { family: "linux" } };
  const fake = createFakePluginHost({
    pluginId: "disk-sweep", experimental_hostEntry: true, settings: { machines, scanTimeoutMinutes: 5 },
    sdk: { hosts: { list: async () => [host] } } as never, experimental_callHostRpc: callHost,
  });
  t.after(() => fake.harness.lifecycle.dispose());
  const executed: string[] = [];
  const restart = () => new ServerService({
    host: createHostClient(fake.bb), sources: [storageSource(storage, executed)], sdk: fake.bb.sdk,
    settings: async () => ({ machines, scanTimeoutMinutes: 5 }), storeDir: () => join(root, "store"),
    publish: () => {}, log: () => {}, now: () => clock.now,
  });
  return { root, home, releases, storage, binaries, fixture, hostDeps, hosts, clock, service: restart(), restart, executed, fake };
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
  ], me);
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

  // The candidate preview, sizes and worker can all change while a review is open.
  clock.now += 4 * day;
  assert.equal((await service.state("host-fixture", me)).plan?.token, plan.token);
  await writeFile(join(home, ".npm/_cacache/new"), "new candidate");
  await writeFile(join(releases, "1.0.0/extra"), "grown");
  hosts.current = new HostService(hostDeps);

  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 2, acknowledged: [] }, me), /Confirm all 3/);
  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 3, acknowledged: [] }, me), /Confirm the warning/);
  const { done } = await service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 3, acknowledged: ["thread-storage:thr_one#remove"] }, me);
  const run = await done;
  assert.deepEqual(run.outcomes.map(outcome => [outcome.operationId, outcome.status]), [
    ["thread-storage:thr_one#remove", "done"], ["versions:1.0.0#remove", "done"], ["caches:npm#clean", "done"],
  ]);
  assert.deepEqual(executed, ["thread-storage:thr_one#remove"]);
  // A removed folder measures 0 afterwards, not "not measured".
  assert.deepEqual(run.outcomes.find(outcome => outcome.operationId === "versions:1.0.0#remove")?.afterBytes, 0);
  assert.deepEqual((await readdir(releases)).sort(), ["1.1.0", "2.0.0"]);
  assert.deepEqual(await readdir(storage), []);
  const npmCall = fixture.calls.find(argv => argv[0] === binaries.npm[0])!;
  assert.deepEqual(npmCall, [binaries.npm[0], "cache", "clean", "--force"]);
  assert.deepEqual([run.freeBefore, run.state], [40_000, "done"]);

  // Single use, and a cleanup needs a fresh scan before the next review.
  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 3, acknowledged: ["thread-storage:thr_one#remove"] }, me), /no longer valid/);
  await assert.rejects(service.dryRun("host-fixture", report.scanId, [{ itemId: "versions:1.1.0", actionId: "remove" }], me), /Scan again/);

  // A review has no time limit, but a new scan replaces it; a target replaced after review is skipped.
  const second = await service.scanNow("host-fixture");
  const held = await service.dryRun("host-fixture", second.scanId, [{ itemId: "versions:1.1.0", actionId: "remove" }], me);
  clock.now += 3 * day;
  assert.equal((await service.state("host-fixture", me)).plan?.token, held.token);
  const third = await service.scanNow("host-fixture");
  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: held.token, confirmCount: 1, acknowledged: [] }, me), /no longer valid/);
  const review = await service.dryRun("host-fixture", third.scanId, [{ itemId: "versions:1.1.0", actionId: "remove" }], me);
  await rename(join(releases, "1.1.0"), join(releases, "moved"));
  await mkdir(join(releases, "1.1.0"));
  await rm(join(releases, "moved"), { recursive: true });
  const replaced = await (await service.beginApply({ machineId: "host-fixture", token: review.token, confirmCount: 1, acknowledged: [] }, me)).done;
  assert.deepEqual(replaced.outcomes.map(outcome => outcome.status), ["skipped"]);
  assert.ok((await lstat(join(releases, "1.1.0"))).isDirectory());
});

test("free space comes from dysk without a scan, and the badge counts machines below their own threshold", async t => {
  const fixture = await fixtureRoot();
  t.after(fixture.cleanup);
  const dysk = await placeholderTool(join(fixture.root, "tools"), "dysk");
  const free: Record<string, number> = { "host-alpha": 20e9, "host-beta": 80e9, "host-gamma": 5e9 };
  const listed = (id: string, name: string) => ({ id, name, status: "connected", type: "persistent", lifecycle: { phase: "active" }, os: { family: "linux" } });
  // A threshold by machine name and one by id; the third machine has none and is never counted.
  const thresholds = (beta: number) => JSON.stringify({ "*": { shell: "none", binaries: { dysk: [dysk] } }, "alpha-box": { lowSpaceGB: 25 }, "host-beta": { lowSpaceGB: beta } });
  const methods: string[] = [];
  const fake = createFakePluginHost({
    pluginId: "disk-sweep", experimental_hostEntry: true, settings: { machines: thresholds(75), refreshSeconds: 1800 },
    sdk: { hosts: { list: async () => [listed("host-gamma", "gamma-box"), listed("host-alpha", "alpha-box"), listed("host-beta", "beta-box")] } } as never,
    experimental_callHostRpc: async ({ method, input, hostId, signal }) => {
      methods.push(method);
      const { runner } = fixtureRunner({ volume: { mount: "/fixture", totalBytes: 500e9, freeBytes: free[hostId]! } });
      const host = new HostService({ runner, sources: [], dataDir: join(fixture.root, hostId), home: fixture.root, platform: "linux", workerEnv: { PATH: "" }, loginShell: null, now: () => Date.now() });
      const { machine } = hostContract.volume.input.parse(input);
      return hostContract.volume.output.parse(await host.volume(machine, signal ?? new AbortController().signal));
    },
  });
  t.after(() => fake.harness.lifecycle.dispose());
  plugin(fake.bb);
  assert.deepEqual(await fake.harness.callRpc("badge", null), { count: 0 });

  // The background refresh reads every machine while no page is open, then refreshes the badge.
  const refreshed = new Promise<void>(resolve => fake.harness.experimental_onRpcInvalidation(resolve));
  const service = fake.harness.runService("free-space");
  await refreshed;
  assert.deepEqual(await fake.harness.callRpc("badge", null), { count: 1 });
  const { machines } = await fake.harness.callRpc("freeSpace", {}) as { machines: MachineFreeSpace[] };
  assert.deepEqual(machines.map(row => [row.machineId, row.volume?.totalBytes, row.volume?.availableBytes, row.lowSpaceBytes, row.low]), [
    ["host-alpha", 500e9, 20e9, 25e9, true], ["host-beta", 500e9, 80e9, 75e9, false], ["host-gamma", 500e9, 5e9, null, false],
  ]);
  // Only the read-only dysk call ran: no scan, cleanup or prune.
  assert.deepEqual([...new Set(methods)], ["volume"]);

  // A changed Machines setting updates the badge at once and reads every machine again.
  const read = methods.length;
  const reread = new Promise<void>(resolve => {
    const stop = fake.harness.experimental_onRpcInvalidation(() => { if (methods.length === read + 3) { stop(); resolve(); } });
  });
  await fake.harness.setSettings({ machines: thresholds(100) });
  assert.deepEqual(await fake.harness.callRpc("badge", null), { count: 2 });
  await reread;
  assert.deepEqual([...new Set(methods)], ["volume"]);
  service.controller.abort();
  await service.done;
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

test("page RPCs expose a held plan only to its owner and Back discards only the displayed token", async t => {
  const { fake } = await setup(t);
  plugin(fake.bb);
  const { harness } = fake;
  const machineId = "host-fixture";
  const other = { experimental_user: { id: "other-user" } };
  const state = async (options = {}) => await harness.callRpc("state", { machineId }, options) as MachineState;
  await harness.runCli(["scan", "--machine", machineId]);
  const scanId = (await state()).report!.scanId;
  const review = async () => await harness.callRpc("dryRun", {
    machineId, scanId, selections: [{ itemId: "versions:1.0.0", actionId: "remove" }],
  }) as ReviewedPlan;
  const previous = await review();
  const plan = await review();
  const back = { machineId, token: plan.token };
  assert.equal((await state(other)).plan, null);
  assert.equal((await state(other)).report?.scanId, scanId);
  assert.equal((await state({ experimental_caller: { kind: "plugin", pluginId: "other-plugin" } })).plan, null);
  await assert.rejects(harness.callRpc("discardPlan", back, other), /another user/);
  await assert.rejects(harness.callRpc("discardPlan", { machineId, token: previous.token }), /no longer current/);
  assert.deepEqual((await state()).plan, plan);
  await harness.callRpc("discardPlan", back);
  assert.equal((await state()).plan, null);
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
  let npmRoot = join(home, ".npm");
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
    sdk: { hosts: { list: async () => [{ id: "host-fixture", name: "fixture-mac", status: "connected", type: "persistent", lifecycle: { phase: "active" }, os: { family: "macos" } }] } } as never,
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

  const plan = await service.dryRun("host-fixture", report.scanId, [{ itemId: release.id, actionId: "remove" }, { itemId: npm.id, actionId: "clean" }], me);
  assert.deepEqual(plan.refused, []);
  assert.deepEqual(plan.operations.map(operation => operation.gain.bytes !== null), [true, true]);
  const clean = plan.operations.find(operation => operation.source === "caches")!.steps[0]!;
  assert.ok(clean.type === "command" && clean.command.cwd === join(dataDir, "neutral"));

  hosts.current = new HostService(hostDeps);
  const run = await (await service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 2, acknowledged: [] }, me)).done;
  assert.deepEqual(run.outcomes.map(outcome => outcome.status), ["done", "done"]);
  assert.deepEqual((await readdir(releases)).sort(), [`0.10.0-${target}`, `0.8.0-${target}`]);
  assert.ok(fixture.calls.some(argv => argv[0] === binaries.npm[0] && argv[1] === "cache" && argv[2] === "clean"));

  const next = await service.scanNow("fixture-mac");
  const review = await service.dryRun("host-fixture", next.scanId, [{ itemId: npm.id, actionId: "clean" }], me);
  npmRoot = join(home, "other-npm");
  await mkdir(join(npmRoot, "_cacache"), { recursive: true });
  const moved = await (await service.beginApply({ machineId: "host-fixture", token: review.token, confirmCount: 1, acknowledged: [] }, me)).done;
  assert.equal(moved.outcomes[0]?.status, "skipped");
  assert.match(moved.outcomes[0]?.reason ?? "", /command or its target changed/);
  assert.equal(fixture.calls.filter(argv => argv[1] === "cache" && argv[2] === "clean").length, 1);
});

test("one confirmation runs once, a slower review never replaces newer state, and only its user applies it", async t => {
  const gate: { armed: boolean; release: (() => void) | null } = { armed: false, release: null };
  const { service } = await setup(t, { beforePlan: () => gate.armed ? new Promise<void>(resolve => { gate.release = resolve; }) : Promise.resolve() });
  const report = await service.scanNow("host-fixture");
  const selection = [{ itemId: "versions:1.0.0", actionId: "remove" }];
  const previous = await service.dryRun("host-fixture", report.scanId, selection, me);
  const plan = await service.dryRun("host-fixture", report.scanId, selection, me);
  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: previous.token, confirmCount: 1, acknowledged: [] }, me), /no longer valid/);
  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 1, acknowledged: [] }, userCaller("someone-else")), /another user/);
  await assert.rejects(service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 1, acknowledged: [] }, { pluginId: "other-plugin", userId: "user-fixture" }), /Another plugin/);
  await assert.rejects(service.dryRun("host-fixture", report.scanId, selection, { pluginId: "other-plugin", userId: null }), /Another plugin/);
  await assert.rejects(service.startScan("host-fixture", { pluginId: "other-plugin", userId: null }), /Another plugin/);

  // A double click: both confirmations arrive together; exactly one runs.
  const both = await Promise.allSettled([
    service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 1, acknowledged: [] }, me),
    service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 1, acknowledged: [] }, me),
  ]);
  assert.deepEqual(both.map(result => result.status).sort(), ["fulfilled", "rejected"]);
  const winner = both.find(result => result.status === "fulfilled") as PromiseFulfilledResult<{ done: Promise<{ outcomes: { status: string }[] }> }>;
  assert.deepEqual((await winner.value.done).outcomes.map(outcome => outcome.status), ["done"]);

  // A dry run still running when the review is discarded never publishes its plan.
  const next = await service.scanNow("host-fixture");
  const held = await service.dryRun("host-fixture", next.scanId, [{ itemId: "versions:1.1.0", actionId: "remove" }], me);
  gate.armed = true;
  const slow = service.dryRun("host-fixture", next.scanId, [{ itemId: "versions:1.1.0", actionId: "remove" }], me);
  while (!gate.release) await new Promise(resolve => setTimeout(resolve, 1));
  await service.discardPlan("host-fixture", held.token, me);
  gate.release();
  await assert.rejects(slow, /changed during the dry run/);
  assert.equal((await service.state("host-fixture", me)).plan, null);
});

test("a target that changes while it is being measured is skipped", async t => {
  const armed = { path: "" };
  const { service, releases } = await setup(t, { beforeDust: async path => {
    if (path !== armed.path) return;
    armed.path = "";
    // Replaced by another copy between the first check and the change: a new folder identity.
    await rm(path, { recursive: true });
    await mkdir(path);
  } });
  const report = await service.scanNow("host-fixture");
  const plan = await service.dryRun("host-fixture", report.scanId, [{ itemId: "versions:1.0.0", actionId: "remove" }], me);
  armed.path = join(releases, "1.0.0");
  const run = await (await service.beginApply({ machineId: "host-fixture", token: plan.token, confirmCount: 1, acknowledged: [] }, me)).done;
  assert.equal(run.outcomes[0]?.status, "skipped");
  assert.match(run.outcomes[0]?.reason ?? "", /changed while it was being measured/);
  assert.ok((await lstat(join(releases, "1.0.0"))).isDirectory());
});

test("without dust no row can be cleaned, and partly readable folders have no estimate", async t => {
  const missing = await setup(t, { withoutDust: true });
  const blocked = await missing.service.scanNow("host-fixture");
  assert.ok(blocked.items.every(item => item.actions.every(action => action.disabledReason)));
  assert.match(blocked.errors.join(" "), /dust is required/);
  const storage = blocked.items.find(item => item.source === "thread-storage")!;
  await assert.rejects(missing.service.dryRun("host-fixture", blocked.scanId, [{ itemId: storage.id, actionId: "remove" }], me), /dust is required/);

  const deny: string[] = [];
  const partial = await setup(t, { deny });
  deny.push(join(partial.releases, "1.0.0"));
  const report = await partial.service.scanNow("host-fixture");
  const release = report.items.find(item => item.id === "versions:1.0.0")!;
  assert.deepEqual([release.allocatedBytes, release.gain], [null, { kind: "unknown", bytes: null }]);
  assert.match(release.notes.join(" "), /Not fully measured/);
});

test("bb worktrees and thread storage go through the server per machine, and a link added after review stops removal", async t => {
  const { root: raw, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const root = await realpath(raw);
  const home = join(root, "home");
  const storageRoot = join(home, "bb/thread-storage");
  await mkdir(join(storageRoot, "thr-a"), { recursive: true });
  await writeFile(join(storageRoot, "thr-a/notes.md"), "n".repeat(400));
  await mkdir(join(home, "trees/env-b"), { recursive: true });
  await writeFile(join(home, "trees/env-b/file"), "w".repeat(600));
  const thread = (id: string, fields: Record<string, unknown> = {}) => ({
    id, title: `Thread ${id}`, titleFallback: null, archivedAt: 1000, deletedAt: null, environmentId: null, workEnvironmentIds: [] as string[],
    status: "idle", queuedWork: "none", visibility: "visible", pinnedAt: null, ...fields,
  });
  const environment = (id: string, hostId: string, path: string) => ({
    id, hostId, path, additionalPaths: [], name: null, branchName: `feature-${id}`, isWorktree: true, workspaceProvisionType: "managed-worktree",
    managed: true, heldBy: null, environmentProviderId: "git-worktree", lifecycle: { phase: "active", retireAt: null, teardown: null }, hostLifecycle: "active", status: "ready",
  });
  const threads = [thread("thr-a", { environmentId: "env-a" }), thread("thr-b", { environmentId: "env-b" })];
  // A worktree gt Worktrees kept for a decision; its checkout's branch is read on the machine.
  const gtPath = join(home, "trees/gt-kept");
  const gitDir = join(home, "repo/.git/worktrees/gt-kept");
  await mkdir(gitDir, { recursive: true });
  await mkdir(gtPath, { recursive: true });
  await writeFile(join(gtPath, ".git"), `gitdir: ${gitDir}\n`);
  await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/feature-gt\n");
  const gtPending = {
    id: "pend-1", kind: "uncommitted-worktree", threadId: "thr-b", threadTitle: null, projectId: null, environmentId: "env-gone", hostId: "host-a",
    repoPath: join(home, "repo"), branch: "feature-gt", worktreePath: gtPath, branchOid: "abc123", createdBranch: true, branchOrigin: "created",
    pullRequest: null, reason: "It has 2 modified files.", createdAt: Date.now() - 1000, expiresAt: Date.now() + 86_400_000, actions: ["keep", "delete", "force-delete", "dismiss"],
  };
  const environments = [environment("env-a", "host-a", join(home, "trees/env-a")), environment("env-b", "host-a", join(home, "trees/env-b"))];
  const calls: string[] = [];
  const machine = (id: string) => ({ id, name: id, status: "connected", type: "persistent", lifecycle: { phase: "active" }, os: { family: "linux" } });
  const sdk = {
    hosts: {
      list: async () => [machine("host-a"), machine("host-b")],
      get: async ({ hostId }: { hostId: string }) => ({ threadStorageRootPath: hostId === "host-a" ? storageRoot : null }),
    },
    threads: {
      list: async ({ archived, limit, offset }: { archived: boolean; limit: number; offset: number }) => threads.filter(row => (row.archivedAt !== null) === archived).slice(offset, offset + limit),
      get: async ({ threadId }: { threadId: string }) => threads.find(row => row.id === threadId),
      storageLocation: async ({ threadId }: { threadId: string }) => ({ hostId: "host-a", storageRootPath: join(storageRoot, threadId) }),
    },
    environments: {
      list: async ({ hostId, limit, offset }: { hostId: string; limit: number; offset: number }) => environments.filter(row => row.hostId === hostId).slice(offset, offset + limit),
      delete: async ({ environmentId }: { environmentId: string }) => { calls.push(`delete ${environmentId}`); return { ok: true }; },
    },
    plugins: {
      callRpc: async ({ pluginId, method, input }: { pluginId: string; method: string; input: unknown }) => {
        if (pluginId === "gt-worktrees" && method === "pendingItems") return { items: [gtPending,
          { ...gtPending, id: "pend-2", kind: "unpublished-branch", branch: "topic", actions: ["keep", "delete"] },
        ] };
        if (pluginId === "bb--git" && method === "workspaceStatus") return { outcome: "available", workspace: {
          // Each checkout is on the branch bb lists for it.
          workingTree: { fileCount: 0, hasUncommittedChanges: false, state: "clean" }, checkout: { kind: "branch", branchName: `feature-${(input as { environmentId: string }).environmentId}` },
        } };
        if (pluginId === "bb--git" && method === "status") {
          return Object.fromEntries((input as { keys: string[] }).keys.map(key => [key, { outcome: "available", workspace: {
            workingTree: { fileCount: 0, hasUncommittedChanges: false, state: "clean" }, checkout: { kind: "branch", branchName: `feature-${key}` },
          } }]));
        }
        if (pluginId === "bb--storage-retention" && method === "clearThread") {
          const { threadId } = input as { threadId: string };
          calls.push(`clear ${threadId}`);
          await rm(join(storageRoot, threadId), { recursive: true });
          return { ok: true };
        }
        throw new Error(`Unexpected RPC ${pluginId}.${method}`);
      },
    },
  };
  const tools = join(root, "tools");
  const binaries = { dust: [await placeholderTool(tools, "dust")], dysk: [await placeholderTool(tools, "dysk")] };
  const fixture = fixtureRunner();
  const hostService = new HostService({ runner: fixture.runner, sources: [], dataDir: join(root, "plugin-data"), home, platform: "linux", workerEnv: { PATH: "" }, loginShell: null, now: () => Date.now() });
  const machines = JSON.stringify({ "*": { shell: "none", binaries } });
  const fake = createFakePluginHost({
    pluginId: "disk-sweep", experimental_hostEntry: true, settings: { machines, scanTimeoutMinutes: 5 }, sdk: sdk as never,
    experimental_callHostRpc: async ({ method, input, signal }) => {
      const spec = hostContract[method as keyof typeof hostContract];
      const parsed = spec.input.parse(input) as never;
      const service = hostService as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const live = signal ?? new AbortController().signal;
      const result = method === "volume" ? service.volume!((parsed as { machine: unknown }).machine, live)
        : method === "scan" ? service.scan!(parsed, live, () => {}) : method === "worktreeBranch" ? readWorktreeBranch((parsed as { path: string }).path)
        : service[method]!(parsed, live);
      return spec.output.parse(await result);
    },
  });
  t.after(() => fake.harness.lifecycle.dispose());
  const restart = () => new ServerService({
    host: createHostClient(fake.bb), sources: [worktreesSource, threadStorageSource], sdk: fake.bb.sdk,
    settings: async () => ({ machines, scanTimeoutMinutes: 5 }), storeDir: () => join(root, "store"), publish: () => {}, log: () => {}, now: () => Date.now(),
  });

  const service = restart();
  const report = await service.scanNow("host-a");
  const reports = join(root, "store", "reports");
  const [file] = await readdir(reports);
  // Right after, the other machine sees none of host-a's worktrees or storage.
  const other = await service.scanNow("host-b");
  assert.deepEqual(other.items.filter(item => item.source === "worktrees" || item.source === "thread-storage"), []);
  const storage = report.items.find(item => item.id === "thread-storage:thr-a")!;
  const tree = report.items.find(item => item.id === "worktrees:env-b")!;
  assert.ok(storage && tree, "both rows are listed");
  assert.equal(storage.allocatedBytes, 400);
  const decision = (items: typeof report.items) => items.find(item => item.key === "gt:pend-1")!;
  const branch = report.items.find(item => item.key === "gt:pend-2")!;
  assert.deepEqual([branch.paths, branch.allocatedBytes], [[], null]);
  const legacy = { ...branch, allocatedBytes: 0 };
  const empty = { ...decision(report.items), allocatedBytes: 0 };
  const saved = { ...report, items: [legacy, empty] };
  assert.deepEqual(sections(saved).flatMap(section => section.items), [legacy]);
  assert.equal(selectAll(new Map(), saved.items).size, 0);
  assert.equal(toggleItem(new Map(), legacy, true).get(branch.id), "keep");
  assert.match(formatReport(saved, "fixture"), /Branch +Unpublished branch: topic/);
  assert.deepEqual(JSON.parse(reportJson(saved, 100_000)).items, [branch]);
  await writeFile(join(reports, file!), JSON.stringify(saved));
  const restored = restart();
  await assert.rejects(restored.dryRun("host-a", saved.scanId, [{ itemId: empty.id, actionId: "keep" }], me), /empty item/);
  const review = await restored.dryRun("host-a", saved.scanId, [{ itemId: branch.id, actionId: "keep" }], me);
  assert.deepEqual(review.operations.map(op => op.itemId), [branch.id]);
  const forceDelete = (items: typeof report.items) => decision(items).actions.find(action => action.id === "force-delete")!;
  assert.equal(forceDelete(report.items).disabledReason, null, "the checkout is still on the recorded branch");
  await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/someone-else\n");
  const moved = await service.scanNow("host-a");
  assert.ok(forceDelete(moved.items).disabledReason, "a checkout now on another branch cannot be deleted");
  await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/feature-gt\n");
  const current = await service.scanNow("host-a");

  const plan = await service.dryRun("host-a", current.scanId, [{ itemId: storage.id, actionId: "clear" }, { itemId: tree.id, actionId: "remove" }], me);
  assert.deepEqual(plan.refused, []);
  const warned = plan.operations.filter(operation => operation.extraConfirm).map(operation => operation.id);
  await assert.rejects(service.beginApply({ machineId: "host-a", token: plan.token, confirmCount: plan.operations.length, acknowledged: [] }, me), /Confirm the warning/);

  // After review a live thread links the worktree: its removal must not run.
  threads.push(thread("thr-live", { archivedAt: null, workEnvironmentIds: ["env-b"] }));
  const run = await (await service.beginApply({ machineId: "host-a", token: plan.token, confirmCount: plan.operations.length, acknowledged: warned }, me)).done;
  const outcome = (id: string) => run.outcomes.find(entry => entry.operationId === id)!;
  assert.equal(outcome("thread-storage:thr-a#clear").status, "done");
  assert.equal(outcome("thread-storage:thr-a#clear").afterBytes, 0);
  assert.equal(outcome("worktrees:env-b#remove").status, "skipped");
  assert.deepEqual(calls, ["clear thr-a"]);
});

test("an empty release in a saved report cannot be reviewed or listed by the CLI", async t => {
  const { service, restart, releases } = await setup(t);
  await writeFile(join(releases, "1.0.0", "binary"), "");
  await service.scanNow("fixture-box");
  const restored = restart();
  const report = (await restored.state("host-fixture", me)).report!;
  const empty = report.items.find(item => item.id === "versions:1.0.0")!;
  assert.equal(empty.allocatedBytes, 0);
  assert.ok(!formatReport(report, "fixture").includes(empty.label));
  assert.ok(!JSON.parse(reportJson(report, 100_000)).items.some((row: Item) => row.id === empty.id));
  await assert.rejects(restored.dryRun("host-fixture", report.scanId, [{ itemId: empty.id, actionId: "remove" }], me), /empty item/);
  assert.equal((await restored.state("host-fixture", me)).plan, null);
});

test("a held mise review runs native prune once even when linked tools, sizes and preview change", async t => {
  let listing = {};
  let preview = "mise node@18 [dryrun] uninstall\r\n  stale /fixture/two  spaces\r\n";
  const { home, clock, service, fixture, hostDeps, hosts } = await setup(t, { mise: args => {
    switch (args) {
      case "--version": return "2026.1.0";
      case "ls --prunable --json": return JSON.stringify(listing);
      case "prune --dry-run": return preview;
      case "prune --yes": return "pruned";
      default: throw new Error("Unexpected mise arguments " + args);
    }
  } });
  const install = join(home, "node");
  const link = join(home, "linked");
  await mkdir(install);
  await writeFile(join(install, "binary"), "old");
  await symlink(install, link);
  listing = { node: [{ version: "18", install_path: install }] };
  const report = await service.scanNow("fixture-box");
  const item = report.items.find(row => row.id === "caches:mise")!;
  assert.equal(item.allocatedBytes, 3);
  const plan = await service.dryRun(report.machineId, report.scanId, [{ itemId: item.id, actionId: "prune" }], me);
  assert.deepEqual(plan.refused, []);
  assert.ok(plan.operations[0]!.effects.includes("  stale /fixture/two  spaces\nmise node@18 [dryrun] uninstall"));
  assert.ok(!plan.operations[0]!.fingerprint.includes(home));
  clock.now += 7 * day;
  // An equivalent explicit data root and unrelated environment changes are harmless.
  hosts.current = new HostService({ ...hostDeps, workerEnv: { PATH: "", MISE_DATA_DIR: join(home, ".local/share/mise"), LANG: "C" } });
  await writeFile(join(install, "binary"), "different size");
  listing = { node: [{ version: "22", install_path: link, symlinked_to: install }] };
  preview = "mise node@22 [dryrun] uninstall";
  const held = (await service.state(report.machineId, me)).plan!;
  assert.deepEqual(held, plan);
  const run = await (await service.beginApply({ machineId: report.machineId, token: held.token, confirmCount: 1, acknowledged: [] }, me)).done;
  assert.deepEqual(run.outcomes.map(result => result.status), ["done"]);
  assert.deepEqual(fixture.calls.filter(argv => argv.includes("--yes")).map(argv => argv.slice(1)), [["prune", "--yes"]]);
});

test("the same mise command cannot prune a different installation after an environment refresh", async t => {
  const { home, hosts, hostDeps, service, fixture } = await setup(t, { mise: args =>
    args === "--version" ? "2026.1.0" : args === "ls --prunable --json" ? "{}" : "mise node@18 [dryrun] uninstall" });
  for (const key of ["MISE_DATA_DIR", "XDG_DATA_HOME", "HOME", "MISE_CONFIG_DIR", "XDG_STATE_HOME"]) {
    hosts.current = new HostService(hostDeps);
    const report = await service.scanNow("fixture-box");
    const plan = await service.dryRun(report.machineId, report.scanId, [{ itemId: "caches:mise", actionId: "prune" }], me);
    hosts.current = new HostService({ ...hostDeps, workerEnv: { PATH: "", [key]: join(home, "other") } });
    const run = await (await service.beginApply({ machineId: report.machineId, token: plan.token, confirmCount: 1, acknowledged: [] }, me)).done;
    assert.equal(run.outcomes[0]?.status, "skipped", key);
    assert.match(run.outcomes[0]?.reason ?? "", /command or its target changed/);
  }
  assert.ok(!fixture.calls.some(argv => argv.includes("--yes")));
});

test("brew cleanup allows candidate drift without comparing different measurement paths", async t => {
  const { root, home, hostDeps, binaries } = await setup(t);
  const brew = await placeholderTool(join(root, "tools"), "brew");
  const machine = { machineId: "host-fixture", shell: "none" as const, binaries: { dust: binaries.dust, brew: [brew] }, disabled: [] };
  const cache = join(home, "brew");
  await mkdir(join(cache, "api"), { recursive: true });
  await writeFile(join(cache, "api/packages.json"), "{}");
  const a = join(cache, "a"), b = join(cache, "b");
  await writeFile(a, "aaa");
  await writeFile(b, "b");
  let prefix = home;
  const previews: string[][] = [];
  const fixture = fixtureRunner({
    other: argv => {
      if (argv[0] !== brew) return undefined;
      switch (argv.slice(1).join(" ")) {
        case "--version": return { stdout: "Homebrew 4.9.1" };
        case "--prefix": return { stdout: prefix };
        case "--cache": return { stdout: cache };
        case "cleanup --dry-run": {
          const candidates = previews.shift() ?? [a, b];
          return { stdout: candidates.map(path => "Would remove: " + path).join("\n") };
        }
        case "cleanup": return { stdout: "" };
      }
    },
  });
  const host = new HostService({ ...hostDeps, runner: fixture.runner, sources: [cachesSource] });
  const signal = new AbortController().signal;
  const { ctx } = await host.session(machine, signal);
  const { items } = await cachesSource.inventory(ctx, { keys: ["brew"] });
  const plan = await host.plan({ machine, selections: [{ item: items[0]!, actionId: "cleanup" }] }, signal);
  assert.deepEqual(plan.refused, []);
  const input = { machine, operation: plan.operations[0]! };
  prefix = root;
  assert.equal((await host.apply(input, signal)).status, "skipped");
  prefix = home;
  // Each recheck reads inventory and then plans. The measured scope shrinks from A+B to B.
  previews.push([a], [a, b], [a, b], [b]);
  const outcome = await host.apply(input, signal);
  assert.equal(outcome.status, "done");
  assert.deepEqual(previews, []);
  assert.equal(outcome.beforeBytes, null);
  assert.ok(outcome.afterBytes !== null);
  assert.equal(fixture.calls.filter(argv => argv[1] === "cleanup" && argv.length === 2).length, 1);
});

test("delayed Go trim removes only unchanged reviewed entries, even after reused entries age again", async t => {
  const { root, home, hostDeps, clock, binaries } = await setup(t);
  const cache = join(home, "go-build");
  const shard = join(cache, "aa");
  await mkdir(shard, { recursive: true });
  await writeFile(join(cache, "README"), "This directory holds cached build artifacts from the Go build system.");
  const entry = (hex: string) => join(shard, hex.repeat(64) + "-a");
  const old = new Date(clock.now - 5 * day);
  for (const hex of "abcde") {
    await writeFile(entry(hex), hex);
    const time = hex === "e" ? new Date(clock.now) : old;
    await utimes(entry(hex), time, time);
  }
  const go = await placeholderTool(join(root, "tools"), "go");
  const machine = { machineId: "host-fixture", shell: "none" as const, binaries: { dust: binaries.dust, go: [go] }, disabled: [] };
  const { runner } = fixtureRunner({ other: argv => argv[0] === go && argv[1] === "env" ? { stdout: JSON.stringify({ GOCACHE: cache }) } : undefined });
  const host = new HostService({ ...hostDeps, runner, sources: [cachesSource] });
  const signal = new AbortController().signal;
  const { ctx } = await host.session(machine, signal);
  const { items } = await cachesSource.inventory(ctx, { keys: ["go"] });
  const plan = await host.plan({ machine, selections: [{ item: items[0]!, actionId: "trim-2d" }] }, signal);
  assert.deepEqual(plan.refused, []);
  await rm(entry("b"));
  await rename(entry("c"), join(cache, "original"));
  await writeFile(entry("c"), "replacement");
  await utimes(entry("c"), old, old);
  await utimes(entry("d"), new Date(clock.now), new Date(clock.now));
  clock.now += 7 * day;
  const result = await host.apply({ machine, operation: plan.operations[0]! }, signal);
  assert.equal(result.status, "done");
  assert.deepEqual((await readdir(shard)).sort(), [..."cde"].map(hex => hex.repeat(64) + "-a"));
});
