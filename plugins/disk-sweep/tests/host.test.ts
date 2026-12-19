import { test } from "node:test";
import assert from "node:assert/strict";
import { lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseDustJson, parseDyskVolume } from "../src/host/measure.ts";
import { removeInside } from "../src/host/remove.ts";
import { computeUncovered, outermost, parsePs } from "../src/host/reports.ts";
import { parseHelperOutput, parsePurgeable, readSnapshots, summarize } from "../src/host/snapshots.ts";
import { captureShellEnv, MachineTools, parseEnvOutput } from "../src/host/tools.ts";
import type { Runner } from "../src/shared/source.ts";
import { fixtureRoot, placeholderTool, testMachine } from "./fakes.ts";

const ok = (stdout: string) => ({ exitCode: 0, signal: null, timedOut: false, stdout, stderr: "" });

test("the login shell runs one fixed script and its environment is parsed past login noise", async () => {
  assert.deepEqual(parseEnvOutput("welcome!\n\n__DISK_SWEEP_ENV__\nPATH=/a:/b\0MULTI=one\ntwo\0SHLVL=2\0"), { PATH: "/a:/b", MULTI: "one\ntwo" });
  assert.deepEqual(parseEnvOutput("\n__DISK_SWEEP_ENV__\nPATH=/a\nMULTI=one\ntwo\n"), { PATH: "/a", MULTI: "one\ntwo" });
  const calls: string[][] = [];
  const runner: Runner = async argv => { calls.push([...argv]); return ok("\n__DISK_SWEEP_ENV__\nPATH=/shell/bin\0"); };
  const signal = new AbortController().signal;
  const login = await captureShellEnv({ ...testMachine, shell: "login" }, { runner, workerEnv: { PATH: "/worker" }, loginShell: "/bin/zsh", cwd: "/fake/neutral", signal });
  assert.deepEqual([login.env, login.info, login.captured], [{ PATH: "/shell/bin" }, { mode: "login", path: "/bin/zsh", message: null }, true]);
  assert.deepEqual(calls[0]!.slice(0, 3), ["/bin/zsh", "-l", "-c"]);
  const failing: Runner = async () => ({ ...ok("no marker"), exitCode: 1 });
  const fallback = await captureShellEnv({ ...testMachine, shell: "/opt/shells/fish" }, { runner: failing, workerEnv: { PATH: "/worker" }, loginShell: null, cwd: "/x", signal });
  assert.deepEqual([fallback.env, fallback.captured], [{ PATH: "/worker" }, false]);
  assert.match(fallback.info.message ?? "", /worker environment/);
});

test("tools resolve from launchers, the shell PATH, or not at all, and commands spell out the launcher", async t => {
  const { root, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const mise = await placeholderTool(join(root, "tools"), "mise");
  await placeholderTool(join(root, "bin"), "npm");
  const machine = { ...testMachine, binaries: { dust: [mise, "x", "--", "dust"] }, disabled: ["brew" as const] };
  const tools = new MachineTools({
    machine, shell: { env: { PATH: `relative:${join(root, "bin")}` }, info: { mode: "login", path: "/bin/sh", message: null }, captured: true },
    runner: async () => { throw new Error("not run"); }, neutralCwd: "/fake/neutral", signal: new AbortController().signal,
  });
  assert.deepEqual(await tools.resolve("dust"), { tool: "dust", version: null, state: "found", argv: [mise, "x", "--", "dust"], source: "override", message: null });
  assert.equal((await tools.resolve("npm")).argv?.[0], join(root, "bin", "npm"));
  assert.equal((await tools.resolve("brew")).state, "disabled");
  assert.equal((await tools.resolve("go")).state, "missing");
  assert.deepEqual(await tools.command("dust", ["-d", "0", "/data"]), { argv: [mise, "x", "--", "dust", "-d", "0", "/data"], cwd: "/fake/neutral", env: {}, timeoutMs: 300000 });
  assert.equal(await tools.command("go", ["env"]), null);
});

test("dust and dysk JSON in the shapes the real tools print", () => {
  const [tree] = parseDustJson('{"size":"16384B","name":"/data","children":[{"size":"8192B","name":"/data/a","children":[]},{"size":"4096B","name":"/data/c","children":[]}]}');
  assert.deepEqual(tree, { path: "/data", bytes: 16384, children: [{ path: "/data/a", bytes: 8192, children: [] }, { path: "/data/c", bytes: 4096, children: [] }] });
  assert.throws(() => parseDustJson('{"size":"16K","name":"/data","children":[]}'), /not in bytes/);
  const volume = parseDyskVolume(JSON.stringify([{ "mount-point": "/System/Volumes/Data", fs: "/dev/disk9s9", stats: { bsize: 4096, blocks: 1000, bfree: 250, bavail: 240, bused: 750, size: "4M" } }]));
  assert.deepEqual(volume, { mount: "/System/Volumes/Data", filesystem: "/dev/disk9s9", totalBytes: 4096000, usedBytes: 3072000, availableBytes: 983040 });
});

test("uncovered space subtracts inventory once and ranks the largest outside leaves", () => {
  assert.deepEqual(outermost(["/h/a/b", "/h/a", "/h/c", "/h/a"]), ["/h/a", "/h/c"]);
  const tree = { path: "/h", bytes: 900, children: [
    { path: "/h/media", bytes: 400, children: [] },
    { path: "/h/Library", bytes: 300, children: [{ path: "/h/Library/Caches", bytes: 250, children: [] }, { path: "/h/Library/Mail", bytes: 50, children: [] }] },
    { path: "/h/work", bytes: 200, children: [] },
  ] };
  const uncovered = computeUncovered({
    usedBytes: 1000, tree, limit: 2, gaps: [],
    inventoried: [{ path: "/h/Library/Caches", bytes: 250 }, { path: "/h/work/.cache", bytes: 120 }],
  });
  assert.deepEqual(uncovered, {
    usedBytes: 1000, inventoriedBytes: 370, uncoveredBytes: 630,
    largest: [{ path: "/h/media", bytes: 400 }, { path: "/h/work", bytes: 80 }],
    remainderBytes: 150, gaps: [],
  });
  assert.equal(computeUncovered({ usedBytes: 100, tree: null, limit: 5, gaps: [], inventoried: [{ path: "/x", bytes: 200 }] }).uncoveredBytes, null);
});

test("removal stays strictly inside its root and never follows links", async t => {
  const { root: raw, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const root = await realpath(raw);
  const cache = join(root, "cache");
  const outside = join(root, "outside");
  await mkdir(join(cache, "old/deep"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(cache, "old/deep/file"), "x");
  await writeFile(join(outside, "keep"), "x");
  await symlink(outside, join(cache, "link-to-outside"));
  await symlink(outside, join(cache, "escape"));
  const results = await removeInside(cache, [join(cache, "old"), join(cache, "link-to-outside"), join(cache, "escape/keep"), outside, cache, join(cache, "gone")]);
  assert.deepEqual(results.map(result => result.status), ["removed", "removed", "refused", "refused", "refused", "missing"]);
  assert.equal(await readFile(join(outside, "keep"), "utf8"), "x");
  await assert.rejects(lstat(join(cache, "old")));
  assert.deepEqual((await removeInside("relative/root", [join(cache, "x")]))[0]!.status, "refused");
});

test("processes parse from ps output", () => {
  assert.deepEqual(parsePs("  42     1 someone /usr/local/bin/node /tmp/x.js --flag\n"), [{ pid: 42, ppid: 1, user: "someone", command: "node", args: "/usr/local/bin/node /tmp/x.js --flag" }]);
});

const plist = (entries: { name: string; purgeable: boolean }[]) => `<?xml version="1.0"?><plist version="1.0"><dict><key>Snapshots</key><array>${entries.map(entry =>
  `<dict><key>Purgeable</key><${entry.purgeable}/><key>SnapshotName</key><string>${entry.name}</string><key>SnapshotXID</key><integer>7</integer></dict>`).join("")}</array></dict></plist>`;

test("snapshot totals cover only purgeable local Time Machine snapshots and stay unknown when unverified", async t => {
  const tm = (stamp: string) => `com.apple.TimeMachine.${stamp}.local`;
  const eligible = parsePurgeable(plist([{ name: tm("2026-01-01-010101"), purgeable: true }, { name: tm("2026-01-02-010101"), purgeable: false }, { name: "com.example.backup", purgeable: true }]));
  assert.deepEqual([...eligible!], [tm("2026-01-01-010101")]);
  assert.equal(parsePurgeable("not a plist"), null);
  assert.deepEqual(summarize(eligible!, parseHelperOutput(`${tm("2026-01-01-010101")}\t4096\n${tm("2026-01-02-010101")}\t999\n`)).privateBytes, 4096);
  assert.equal(summarize(eligible!, parseHelperOutput(`${tm("2026-01-01-010101")}\t-\n`)).privateBytes, null);

  const { root, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const devTools = await realpath(root);
  const base = { platform: "darwin" as const, mount: "/System/Volumes/Data", dataDir: join(root, "data"), cwd: root, env: {}, signal: new AbortController().signal };
  const calls: string[][] = [];
  const answers = (list: string | null, compiles: boolean): Runner => async argv => {
    calls.push([...argv]);
    if (argv[0] === "/usr/sbin/diskutil") return list === null ? { ...ok(""), exitCode: 1 } : ok(list);
    if (argv[0] === "/usr/bin/xcode-select") return compiles ? ok(`${devTools}\n`) : { ...ok(""), exitCode: 2 };
    if (argv[0] === "/usr/bin/cc") { await writeFile(argv[3]!, "compiled"); return ok(""); }
    if (argv[0]!.includes("snapshot-sizes-")) return ok(`${tm("2026-01-01-010101")}\t8192\n`);
    throw new Error(`Unexpected ${argv.join(" ")}`);
  };
  assert.deepEqual(await readSnapshots(answers(null, true), base), { state: "error", count: null, privateBytes: null, message: "Could not list snapshots macOS can purge (diskutil apfs listSnapshots)" });
  assert.deepEqual(await readSnapshots(answers(plist([]), true), base), { state: "read", count: 0, privateBytes: 0, message: null });
  const noTools = await readSnapshots(answers(plist([{ name: tm("2026-01-01-010101"), purgeable: true }]), false), base);
  assert.deepEqual([noTools.state, noTools.count, noTools.privateBytes], ["unsupported", 1, null]);
  const read = await readSnapshots(answers(plist([{ name: tm("2026-01-01-010101"), purgeable: true }]), true), base);
  assert.deepEqual([read.state, read.count, read.privateBytes], ["read", 1, 8192]);
  assert.ok(calls.some(argv => argv[0] === "/usr/bin/cc"));
  assert.deepEqual(await readSnapshots(answers(null, true), { ...base, platform: "linux" }), { state: "not-applicable", count: null, privateBytes: null, message: null });
});
