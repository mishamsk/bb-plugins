import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, realpath, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { sealOperation } from "../src/shared/digest.ts";
import { inInventory, type FeatureId, type Item, type ToolId } from "../src/shared/model.ts";
import type { HostContext, ProcessInfo } from "../src/shared/source.ts";
import { cachesSource } from "../src/sources/caches/index.ts";
import { fakeHostContext, fakeTools, fixtureRoot, type ScriptedCall } from "./fakes.ts";

const now = Date.UTC(2026, 0, 15);
const hex = (char: string) => char.repeat(64);
const logFlags = ["--logs-dir=/fake/neutral/npm-logs", "--logs-max=0", "--no-update-notifier"];
const out = (stdout: string) => ({ stdout });

/** Fictional caches for every tool under one fixture root, and the discovery answers pointing at them. */
async function machine(root: string) {
  const at = (...parts: string[]) => join(root, ...parts);
  const goCache = at("go-build");
  const brewPrefix = at("brew-prefix");
  for (const dir of [at("npm", "_cacache"), at("npm", "_npx"), at("pnpm", "store", "v11"), at("uv"), at("brew", "api"),
    join(brewPrefix, "Cellar", "fake-formula", "1.0"), at("mise", "node", "20.1.0"), join(goCache, "aa"), join(goCache, "bb")]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(at("brew", "api", "packages.json"), "{}");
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

  const brewPreview = [
    join(brewPrefix, "Cellar", "fake-formula", "1.0"),
    at("brew", "downloads", "0123--fake-formula-1.0.tar.gz"),
    join(brewPrefix, "share", "empty"),
  ];
  const script: ScriptedCall[] = [
    { tool: "npm", args: ["--version", ...logFlags], result: out("11.2.0\n") },
    { tool: "npm", args: ["config", "get", "cache", ...logFlags], result: out(`${at("npm")}\n`) },
    { tool: "pnpm", args: ["--version"], result: out("11.1.0\n") },
    { tool: "pnpm", args: ["store", "path"], result: out(`${at("pnpm", "store", "v11")}\n`) },
    { tool: "uv", args: ["--version"], result: out("uv 0.9.8 (abc123 2026-01-01)\n") },
    { tool: "uv", args: ["cache", "dir"], result: out(`${at("uv")}\n`) },
    { tool: "ccache", args: ["--version"], result: out("ccache version 4.10.2\nFeatures: file-storage\n") },
    { tool: "ccache", args: ["--show-config"], result: out(`(default) cache_dir = ${at("ccache-missing")}\n(default) max_size = 5.0 GB\n`) },
    { tool: "go", args: ["env", "-json", "GOVERSION", "GOCACHE", "GOMODCACHE", "GOROOT", "GOPATH"], result: out(JSON.stringify({ GOVERSION: "go1.26.0", GOCACHE: goCache, GOMODCACHE: at("gopath", "pkg", "mod"), GOROOT: "/fake/goroot", GOPATH: at("gopath") })) },
    { tool: "brew", args: ["--version"], result: out("Homebrew 4.9.1\n") },
    { tool: "brew", args: ["--prefix"], result: out(`${brewPrefix}\n`) },
    { tool: "brew", args: ["--cache"], result: out(`${at("brew")}\n`) },
    { tool: "brew", args: ["cleanup", "--dry-run"], result: out([
      `Would remove: ${brewPreview[0]} (3 files, 12KB)`, `Would remove: ${brewPreview[1]} (1MB)`, `Would remove (empty directory): ${brewPreview[2]}`,
      "==> This operation would free approximately 1MB of disk space.",
    ].join("\n")) },
    { tool: "mise", args: ["--version"], result: out("2026.1.2 macos-arm64 (2026-01-10)\n") },
    { tool: "mise", args: ["prune", "--dry-run"], result: { stdout: "mise node@20.1.0 [dryrun] uninstall\n", stderr: "\x1b[1mmise\x1b[0m pruned configuration links /fake/stale/mise.toml\n" } },
    { tool: "mise", args: ["ls", "--prunable", "--json"], result: out(JSON.stringify({ node: [{ version: "20.1.0", install_path: at("mise", "node", "20.1.0") }] })) },
  ];
  return { at, goCache, brewPrefix, brewPreview, entries, script };
}

/** The script with some calls answered differently (fakeTools takes the first exact match). */
const answer = (script: ScriptedCall[], ...first: ScriptedCall[]) => [...first, ...script];

function context(script: ScriptedCall[], options: { disabled?: FeatureId[]; missing?: ToolId[]; processes?: ProcessInfo[]; sizes?: Record<string, number> } = {}) {
  const { tools, calls } = fakeTools(script, { missing: ["pip", ...options.missing ?? []] });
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
    const { ctx, calls } = context(script, { disabled: ["brew"], missing: ["docker"], sizes: { [at("npm", "_cacache")]: 4096, [goCache]: 81920, [at("mise", "node", "20.1.0")]: 8192 } });
    const inventory = await cachesSource.inventory(ctx);

    assert.deepEqual(inventory.items.map(entry => entry.key), ["npm", "pnpm", "uv", "go", "mise"]);
    assert.deepEqual(Object.fromEntries(inventory.tools.map(status => [status.tool, status.state])),
      { npm: "found", pnpm: "found", uv: "found", ccache: "found", go: "found", docker: "missing", brew: "disabled", mise: "found", pip: "missing" });
    assert.match(inventory.tools.find(status => status.tool === "ccache")!.message ?? "", /No ccache cache/);
    assert.equal(inventory.status.state, "ok");

    // Read-only discovery only, from the neutral directory; npm logs stay private and Go stays on its local toolchain.
    assert.ok(calls.every(call => call.options?.cwd === "/fake/neutral"));
    assert.ok(!calls.some(call => call.tool === "brew"));
    assert.equal(calls.find(call => call.tool === "go")!.options?.env?.GOTOOLCHAIN, "local");

    const npm = item(inventory.items, "npm");
    assert.deepEqual(npm.paths, [at("npm", "_cacache")]);
    assert.deepEqual(npm.gain, { kind: "exact", bytes: 4096 });
    assert.match(npm.provenance[0]!, /^npm 11\.2\.0 · npm config get cache → .*\/npm \(bb worker environment\)$/);
    assert.deepEqual(item(inventory.items, "pnpm").paths, [at("pnpm", "store", "v11")]);
    const go = item(inventory.items, "go");
    assert.equal(go.allocatedBytes, 81920);
    assert.match(go.detail ?? "", /2 entries unused for 2\+ days/);
    assert.equal(go.gain.kind, "exact");
    const mise = item(inventory.items, "mise");
    assert.deepEqual(mise.paths, [at("mise", "node", "20.1.0")]);
    assert.deepEqual(mise.gain, { kind: "about", bytes: 8192 });
    assert.equal(mise.actions[0]!.disabledReason, null);
    assert.doesNotMatch(JSON.stringify(inventory), /dryrun|configuration links|stale/, "the saved report keeps no preview text");
  } finally { await fixture.cleanup(); }
});

test("plans are exact, pinned to the discovered roots and versions, and unchanged at the apply recheck", async () => {
  const fixture = await fixtureRoot();
  try {
    const root = await realpath(fixture.root);
    const { at, goCache, brewPreview, entries, script } = await machine(root);
    const { ctx, calls } = context(script, { missing: ["docker", "ccache"] });
    const scanned = await cachesSource.inventory(ctx);
    assert.deepEqual(item(scanned.items, "brew").paths, [...brewPreview].sort());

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
    // pnpm: --store-dir is the parent of the versioned store pnpm printed; the row and measurement use the versioned store.
    assert.deepEqual(command("pnpm").argv, ["/fake/bin/pnpm", "store", "prune", `--store-dir=${at("pnpm", "store")}`]);
    assert.deepEqual(operations.get("pnpm")!.measurePaths, [at("pnpm", "store", "v11")]);
    assert.deepEqual(command("uv").argv, ["/fake/bin/uv", "cache", "prune", "--cache-dir", at("uv"), "--no-config"]);
    assert.deepEqual(command("uv").env, { UV_LOCK_TIMEOUT: "20" });
    assert.deepEqual(command("brew").argv, ["/fake/bin/brew", "cleanup"]);
    assert.equal(command("brew").env.HOMEBREW_NO_AUTOREMOVE, "1");
    assert.equal(command("brew").env.HOMEBREW_CLEANUP_MAX_AGE_DAYS, "120");
    assert.deepEqual(calls.find(call => call.args.join(" ") === "cleanup --dry-run")!.options?.env, command("brew").env, "preview and cleanup use the same settings");
    assert.deepEqual(operations.get("brew")!.measurePaths, [...brewPreview].sort());
    assert.deepEqual(command("mise").argv, ["/fake/bin/mise", "prune", "--yes"]);
    assert.match(operations.get("mise")!.effects, /mise prune --dry-run preview\nmise node@20\.1\.0 \[dryrun\] uninstall\nmise pruned configuration links \/fake\/stale\/mise\.toml$/);
    assert.deepEqual(operations.get("mise")!.measurePaths, []);
    assert.deepEqual(operations.get("go")!.steps, [{ type: "remove", root: goCache, paths: [entries.oldFile, entries.oldDir] }]);
    assert.match(operations.get("npm")!.fingerprint, /version=11\.2\.0/);
    assert.ok(!calls.some(call => ["clean", "prune", "cleanup"].includes(call.args[0] ?? "") && !call.args.includes("--dry-run")), "planning ran a destructive command");
    assert.ok(!calls.some(call => call.tool === "mise" && call.args.includes("--yes")), "planning ran mise prune");

    // Apply recheck: a scoped re-read, then plan again, must give the same digest.
    for (const [key, sealed] of operations) {
      const fresh = await cachesSource.inventory(ctx, { keys: [key] });
      assert.equal(fresh.items.length, 1);
      const again = await cachesSource.plan(ctx, { item: fresh.items[0]!, actionId: sealed.actionId });
      assert.ok(again.ok);
      assert.equal(sealOperation(again.operation).digest, sealed.digest, `${key} digest drifted`);
    }

    // A tool upgraded in place changes the fingerprint, so the reviewed operation no longer matches.
    const upgraded = context(answer(script, { tool: "npm", args: ["--version", ...logFlags], result: out("11.3.0\n") }), { missing: ["docker", "ccache"] }).ctx;
    const replanned = await cachesSource.plan(upgraded, { item: item(scanned.items, "npm"), actionId: "clean" });
    assert.ok(replanned.ok);
    assert.notEqual(sealOperation(replanned.operation).digest, operations.get("npm")!.digest);
  } finally { await fixture.cleanup(); }
});

test("whole and separate caches show their native command, pinned to the folder that was found", async () => {
  const fixture = await fixtureRoot();
  try {
    const root = await realpath(fixture.root);
    const { at, goCache, script } = await machine(root);
    const [separateGo, separateUv] = [at("temp", "probe-cache"), at("temp", "agent", "uv")];
    for (const dir of [join(separateGo, "00"), join(separateGo, "ff"), join(separateUv, "archive-v0")]) await mkdir(dir, { recursive: true });
    await writeFile(join(separateGo, "README"), "This directory holds cached build artifacts from the Go build system.\n");
    await writeFile(join(separateUv, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
    const { ctx, calls } = context(script, { missing: ["docker", "ccache", "brew", "mise"] });
    ctx.tempRoots = [at("temp")];
    const { items } = await cachesSource.inventory(ctx);
    const go = item(items, "go");
    assert.deepEqual(go.actions.map(action => [action.id, action.command ?? null, action.individual ?? false]),
      [["trim-2d", null, false], ["clean-all", `GOCACHE=${goCache} go clean -cache`, true]]);

    for (const [key, path, actionId, argv, variable] of [
      [`go-build@${separateGo}`, separateGo, "clean-all", ["/fake/bin/go", "clean", "-cache"], separateGo],
      [`uv-cache@${separateUv}`, separateUv, "clean-all", ["/fake/bin/uv", "cache", "clean", "--cache-dir", separateUv, "--no-config"], undefined],
    ] as const) {
      const row = item(items, key);
      assert.deepEqual(row.paths, [path]);
      assert.ok(row.actions.every(action => action.individual && action.extraConfirm && action.command));
      const planned = await cachesSource.plan(ctx, { item: row, actionId });
      assert.ok(planned.ok, planned.ok ? "" : planned.refusal.reason);
      const step = planned.operation.steps[0]!;
      assert.ok(step.type === "command");
      assert.deepEqual(step.command.argv, argv);
      assert.equal(step.command.env.GOCACHE, variable);
      assert.deepEqual(planned.operation.measurePaths, [path]);
    }
    // A folder that lost its markers is not a cache any more.
    const gone = { ...item(items, `go-build@${separateGo}`), key: `go-build@${at("npm")}`, id: `caches:go-build@${at("npm")}` };
    assert.ok(!(await cachesSource.plan(ctx, { item: gone, actionId: "clean-all" })).ok);
    assert.ok(!calls.some(call => ["clean", "prune"].some(word => call.args.includes(word))), "planning ran a cleanup command");
  } finally { await fixture.cleanup(); }
});

test("busy tools, moved caches, unsupported versions and unlisted targets are refused without leaking arguments", async () => {
  const fixture = await fixtureRoot();
  try {
    const root = await realpath(fixture.root);
    const { at, brewPrefix, script } = await machine(root);
    const processes: ProcessInfo[] = [
      { pid: 11, ppid: 1, user: "dev", command: "node", args: "/fake/node /fake/lib/npm-cli.js --prefix /private/app install" },
      { pid: 12, ppid: 1, user: "dev", command: "node", args: "/fake/node /fake/lib/npx-cli.js some-server" },
      { pid: 13, ppid: 1, user: "dev", command: "uv", args: "uv --directory /private/project sync --token=secret" },
      { pid: 14, ppid: 1, user: "dev", command: "node", args: `${at("mise", "node", "20.1.0")}/bin/node server.js` },
      { pid: 15, ppid: 1, user: "dev", command: "tool", args: `${join(brewPrefix, "Cellar", "fake-formula", "1.0")}/bin/tool --serve` },
    ];
    const { ctx } = context(script, { missing: ["docker", "ccache"], processes });
    const { items } = await cachesSource.inventory(ctx);
    const expected = { npm: "npm is in use: npm install (pid 11)", uv: "uv is in use: uv (pid 13)", brew: "Homebrew is in use: a program from an old Homebrew version (pid 15)" };
    for (const [key, reason] of Object.entries(expected)) {
      const result = await cachesSource.plan(ctx, { item: item(items, key), actionId: item(items, key).actions[0]!.id });
      assert.ok(!result.ok && result.refusal.status === "busy", key);
      assert.equal(result.refusal.reason, reason);
      assert.equal(item(items, key).disabledReason, reason);
    }
    assert.equal(item(items, "pnpm").disabledReason, null);
    assert.equal(item(items, "mise").disabledReason, null, "mise keeps versions in use by its own rules");

    const moved = { ...item(items, "pnpm"), paths: [at("elsewhere", "v11")] };
    const changed = await cachesSource.plan(ctx, { item: moved, actionId: "prune" });
    assert.ok(!changed.ok && changed.refusal.status === "changed");

    // A failing query keeps its output out of the saved report.
    const failing = await cachesSource.inventory(context(answer(script, { tool: "uv", args: ["cache", "dir"], result: { exitCode: 2, stderr: "token=secret at /private/x" } }), { missing: ["docker", "ccache"] }).ctx);
    assert.equal(failing.tools.find(status => status.tool === "uv")!.message, "uv cache dir failed (exit 2)");

    await mkdir(at("ccache"));
    const oldCcache = context(answer(script,
      { tool: "ccache", args: ["--version"], result: out("ccache version 4.2.1\n") },
      { tool: "ccache", args: ["--show-config"], result: out(`(environment) cache_dir = ${at("ccache")}\n`) }), { missing: ["docker"] }).ctx;
    assert.match(item((await cachesSource.inventory(oldCcache)).items, "ccache").actions[0]!.disabledReason ?? "", /Needs ccache 4\.4/);
  } finally { await fixture.cleanup(); }
});

const dockerOnly = (calls: ScriptedCall[]) => context(calls, { missing: ["npm", "pnpm", "uv", "ccache", "go", "brew", "mise"] }).ctx;
const dockerInspect = (host: string): ScriptedCall => ({ tool: "docker", args: ["context", "inspect"], result: out(JSON.stringify([{ Name: "local", Endpoints: { docker: { Host: host } } }])) });

test("Docker is hidden for a remote endpoint or a stopped engine", async () => {
  const remote = await cachesSource.inventory(dockerOnly([dockerInspect("ssh://someone@builder.example")]));
  assert.equal(remote.items.length, 0);
  const message = remote.tools.find(status => status.tool === "docker")!.message ?? "";
  assert.match(message, /not a local socket/);
  assert.doesNotMatch(message, /builder\.example/);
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
    const ctx = dockerOnly([
      dockerInspect(host),
      { tool: "docker", args: ["--version"], result: out("Docker version 28.1.1, build abc\n") },
      { tool: "docker", args: ["buildx", "version"], result: out("github.com/docker/buildx v0.23.0 abc\n") },
      { tool: "docker", args: ["--host", host, "system", "df", "--format", "{{json .}}"], result: out(`${JSON.stringify({ Type: "Images", Size: "1GB" })}\n${JSON.stringify({ Type: "Build Cache", Size: "3GB", Reclaimable: "2GB" })}\n`) },
    ]);
    const docker = item((await cachesSource.inventory(ctx)).items, "docker");
    assert.match(docker.detail ?? "", /3GB in the engine, 2GB reclaimable/);
    assert.deepEqual(docker.paths, []);
    const planned = await cachesSource.plan(ctx, { item: docker, actionId: "prune-7d" });
    assert.ok(planned.ok);
    const step = planned.operation.steps[0]!;
    assert.ok(step.type === "command");
    assert.deepEqual(step.command.argv, ["/fake/bin/docker", "--host", host, "buildx", "prune", "--builder", "default", "--filter", "until=168h", "--force"]);
    assert.match(planned.operation.fingerprint, /28\.1\.1 buildx 0\.23\.0/);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await fixture.cleanup();
  }
});

test("brew's pruned folders are reviewed, unlisted downloads are disclosed, and paths with spaces keep tools busy", async () => {
  const fixture = await fixtureRoot();
  try {
    const root = join(await realpath(fixture.root), "Dev Tools");
    await mkdir(root);
    const { at, brewPreview, script } = await machine(root);
    const pruned = at("brew", "content-cache");
    const withPrune = answer(script, { tool: "brew", args: ["cleanup", "--dry-run"], result: out([
      `Would remove: ${brewPreview[0]} (3 files, 12KB)`, `Would prune 12 files from: ${pruned}`,
    ].join("\n")) });
    const { ctx } = context(withPrune, { missing: ["docker", "ccache"] });
    const { items } = await cachesSource.inventory(ctx);
    const brew = item(items, "brew");
    assert.deepEqual(brew.paths, [brewPreview[0], pruned].sort());
    const planned = await cachesSource.plan(ctx, { item: brew, actionId: "cleanup" });
    assert.ok(planned.ok);
    assert.match(planned.operation.effects, /old files inside .*content-cache/);
    assert.match(planned.operation.effects, /downloads in .*downloads that no cached file refers to/);
    assert.equal(planned.operation.gain.kind, "upTo");
    const plain = await cachesSource.plan(context(script, { missing: ["docker", "ccache"] }).ctx, { item: item((await cachesSource.inventory(context(script, { missing: ["docker", "ccache"] }).ctx)).items, "brew"), actionId: "cleanup" });
    assert.ok(plain.ok && plain.operation.fingerprint !== planned.operation.fingerprint, "a pruned folder changes what was reviewed");
    // A program from an old keg whose path has a space still keeps Homebrew busy.
    const processes: ProcessInfo[] = [{ pid: 21, ppid: 1, user: "dev", command: "tool", args: `${brewPreview[0]}/bin/tool --serve` }];
    const busy = item((await cachesSource.inventory(context(withPrune, { missing: ["docker", "ccache"], processes }).ctx)).items, "brew");
    assert.equal(busy.disabledReason, "Homebrew is in use: a program from an old Homebrew version (pid 21)");
  } finally { await fixture.cleanup(); }
});

const miseOnly = (calls: ScriptedCall[], sizes?: Record<string, number>) => context(calls, { missing: ["npm", "pnpm", "uv", "ccache", "go", "docker", "brew"], sizes });
const miseCalls = (dryRun: ScriptedCall["result"], prunable?: ScriptedCall["result"]): ScriptedCall[] => [
  { tool: "mise", args: ["--version"], result: out("2026.1.2 macos-arm64 (2026-01-10)\n") },
  { tool: "mise", args: ["prune", "--dry-run"], result: dryRun },
  ...(prunable ? [{ tool: "mise" as const, args: ["ls", "--prunable", "--json"], result: prunable }] : []),
];

test("mise prune is offered whenever mise previews something, sized only from ordinary install folders", async () => {
  const fixture = await fixtureRoot();
  try {
    const root = await realpath(fixture.root);
    const versions = Array.from({ length: 20 }, (_, index) => `22.${index}.0`);
    for (const version of versions.slice(1)) await mkdir(join(root, "node", version), { recursive: true });
    await mkdir(join(root, "node", "22.0.0-target"));
    await symlink(join(root, "node", "22.0.0-target"), join(root, "node", "22.0.0"));
    const listing = out(JSON.stringify({ node: versions.map((version, index) => ({
      version, install_path: join(root, "node", version), ...(index === 0 ? { symlinked_to: join(root, "node", "22.0.0-target") } : {}),
    })) }));
    const preview = { stdout: "mise node@22.1.0 [dryrun] uninstall\nmise node@22.0.0 [dryrun] uninstall\n", stderr: "\r⠋\r\x1b[2Kmise pruned configuration links /fake/stale\n\n" };
    const reordered = { stdout: "mise node@22.0.0 [dryrun] uninstall\n", stderr: "mise pruned configuration links /fake/stale\nmise node@22.1.0 [dryrun] uninstall\n" };

    // 1 linked version of 20: still offered; the 19 ordinary folders size the row, the link and its target are not measured.
    const { ctx, calls } = miseOnly(miseCalls(preview, listing), Object.fromEntries(versions.map(version => [join(root, "node", version), 4096])));
    const [mise] = (await cachesSource.inventory(ctx)).items;
    assert.ok(mise);
    assert.equal(mise.paths.length, 19);
    assert.deepEqual(mise.gain, { kind: "about", bytes: 19 * 4096 });
    assert.ok(!mise.paths.some(path => path.endsWith("22.0.0") || path.endsWith("-target")));
    assert.equal(mise.actions[0]!.disabledReason, null);
    assert.match(mise.notes.join(" "), /forgets tracked, trusted and ignored config records/);
    const planned = await cachesSource.plan(ctx, { item: mise, actionId: "prune" });
    assert.ok(planned.ok);
    const sealed = sealOperation(planned.operation);
    assert.match(sealed.effects, /preview\nmise node@22\.0\.0 \[dryrun\] uninstall\nmise node@22\.1\.0 \[dryrun\] uninstall\nmise pruned configuration links \/fake\/stale$/);
    assert.ok(calls.every(call => call.args.join(" ") !== "prune --yes"), "no prune ran");

    // The recheck sees the same preview in another order, and no listing at all: same digest, nothing blocks.
    const recheck = miseOnly(miseCalls(reordered, { exitCode: 1, stderr: "boom" })).ctx;
    const fresh = (await cachesSource.inventory(recheck, { keys: ["mise"] })).items[0]!;
    assert.deepEqual(fresh.paths, []);
    assert.equal(fresh.gain.kind, "unknown");
    const again = await cachesSource.plan(recheck, { item: fresh, actionId: "prune" });
    assert.ok(again.ok);
    assert.equal(sealOperation(again.operation).digest, sealed.digest);

    // No ordinary install folders (linked, missing or zero-size): offered with no estimate, or a zero one.
    const linkedOnly = out(JSON.stringify({ node: [{ version: "22.0.0", install_path: join(root, "node", "22.0.0"), symlinked_to: join(root, "node", "22.0.0-target") }, { version: "9", install_path: join(root, "gone") }] }));
    const noPlain = (await cachesSource.inventory(miseOnly(miseCalls(preview, linkedOnly)).ctx)).items[0]!;
    assert.deepEqual(noPlain.paths, []);
    assert.equal(noPlain.actions[0]!.disabledReason, null);
    const zero = (await cachesSource.inventory(miseOnly(miseCalls(preview, listing), Object.fromEntries(versions.map(version => [join(root, "node", version), 0]))).ctx)).items[0]!;
    assert.ok(inInventory(zero), "a zero-byte estimate does not hide the row");
    assert.deepEqual([zero.paths, zero.allocatedBytes, zero.gain.kind], [[], null, "unknown"]);
    assert.equal(zero.actions[0]!.disabledReason, null);
  } finally { await fixture.cleanup(); }
});

test("mise is hidden when it previews nothing, and a failing preview keeps its output out of the report", async () => {
  const empty = await cachesSource.inventory(miseOnly(miseCalls({ stdout: "", stderr: "\n" }, out("{}"))).ctx);
  assert.equal(empty.items.length, 0);
  assert.match(empty.tools.find(status => status.tool === "mise")!.message ?? "", /lists nothing to prune/);

  const failing = miseOnly(miseCalls({ exitCode: 1, stderr: "token=secret at /private/x" }));
  const report = await cachesSource.inventory(failing.ctx);
  assert.equal(report.items.length, 0);
  assert.equal(report.tools.find(status => status.tool === "mise")!.message, "mise prune --dry-run failed (exit 1)");
  assert.doesNotMatch(JSON.stringify(report), /secret|private/);
  const item: Item = { id: "caches:mise", source: "caches", key: "mise", group: "mise", label: "mise prune", detail: null, paths: [], allocatedBytes: null,
    gain: { kind: "unknown", bytes: null }, provenance: [], actions: [], disabledReason: null, threads: [], notes: [] };
  const refused = await cachesSource.plan(failing.ctx, { item, actionId: "prune" });
  assert.ok(!refused.ok && refused.refusal.status === "unavailable");
  assert.doesNotMatch(refused.refusal.reason, /secret/);

  const timedOut = await cachesSource.inventory(miseOnly(miseCalls({ timedOut: true, exitCode: null, signal: "SIGTERM" })).ctx);
  assert.equal(timedOut.tools.find(status => status.tool === "mise")!.message, "mise prune --dry-run timed out");
});
