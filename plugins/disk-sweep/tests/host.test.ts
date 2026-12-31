import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { parseCapacity, readExtraCapacity } from "../src/host/capacity.ts";
import { dustChildren, dustSize, parseDustJson, parseDyskVolume } from "../src/host/measure.ts";
import { readWorktreeBranch } from "../src/host/service.ts";
import { lockedFolders, removeInside } from "../src/host/remove.ts";
import { computeUncovered, parseLsof, parseOpenPaths, parsePs } from "../src/host/reports.ts";
import { outermost } from "../src/shared/overlap.ts";
import { helperSource, parseHelperOutput, parsePurgeable, readSnapshots, summarize } from "../src/host/snapshots.ts";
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
  const volume = parseDyskVolume(JSON.stringify([{ "mount-point": "/System/Volumes/Data", fs: "/dev/disk9s9", "fs-type": "APFS", stats: { bsize: 4096, blocks: 1000, bfree: 250, bavail: 240, bused: 750, size: "4M" } }]));
  assert.deepEqual(volume, { mount: "/System/Volumes/Data", filesystem: "APFS", totalBytes: 4096000, usedBytes: 3072000, availableBytes: 983040 });
});

test("lsof program files are read per process", () => {
  assert.deepEqual([...parseLsof("p42\nftxt\nn/apps/1.0 beta/bin/tool\nftxt\nn/usr/lib/dyld\np7\nftxt\nntype=unknown\n")], [[42, ["/apps/1.0 beta/bin/tool", "/usr/lib/dyld"]]]);
});

test("open files and working folders are read per process, without other names", () => {
  assert.deepEqual(parseOpenPaths("p42\nfcwd\nn/work/shop\nf3\nn/tmp/a b\nf4\nn127.0.0.1:80\np7\nf1\nntype=unknown\n"),
    [{ pid: 42, path: "/work/shop", cwd: true }, { pid: 42, path: "/tmp/a b", cwd: false }]);
});

test("read-only folders inside a target are found without following links", async t => {
  const fixture = await fixtureRoot();
  const locked = join(fixture.root, "target/mod/pkg@v1");
  t.after(async () => { await chmod(locked, 0o700); await fixture.cleanup(); });
  await mkdir(locked, { recursive: true });
  await symlink("/", join(fixture.root, "target/link"));
  await chmod(locked, 0o555);
  assert.deepEqual(await lockedFolders(join(fixture.root, "target")), [{ path: locked, mode: 0o555 }]);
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

test("extra capacity is a positive difference of one paired reading, else unavailable", async () => {
  assert.deepEqual(parseCapacity("[1000,200,280]\n"), { state: "read", bytes: 80, message: null });
  for (const output of ["[1000,200,200]", "[1000,200,0]", "[1000,200,1200]", "[1000,200,null]", "[null,null,null]", ""]) {
    assert.deepEqual([parseCapacity(output).state, parseCapacity(output).bytes], ["unavailable", null], output);
  }
  const calls: string[][] = [];
  const options = { platform: "darwin" as const, home: "/fake/home", cwd: "/fake/neutral", env: {}, signal: new AbortController().signal };
  const read = await readExtraCapacity(async argv => { calls.push([...argv]); return ok("[1000,200,280]\n"); }, options);
  assert.deepEqual([read.bytes, calls.length, calls[0]![0], calls[0]!.at(-1)], [80, 1, "/usr/bin/osascript", "/fake/home"]);
  assert.equal((await readExtraCapacity(async () => { throw new Error("no program"); }, options)).state, "unavailable");
  assert.equal((await readExtraCapacity(async () => { throw new Error("not run"); }, { ...options, platform: "linux" })).state, "not-applicable");
});

/** One packed fs_snapshot_list record: length, returned attributes, [error], name reference, [private size], name. */
function snapshotRecord(name: string, options: { error?: number; size?: bigint }) {
  const text = Buffer.from(`${name}\0`);
  const padded = Math.ceil(text.length / 4) * 4;
  const fixed = 4 + 20 + (options.error === undefined ? 0 : 4) + 8 + (options.size === undefined ? 0 : 8);
  const buffer = Buffer.alloc(fixed + padded);
  let at = 0;
  buffer.writeUInt32LE(buffer.length, at); at += 4;
  buffer.writeUInt32LE((0x80000000 | 0x1 | (options.error === undefined ? 0 : 0x20000000)) >>> 0, at); at += 16;
  buffer.writeUInt32LE(options.size === undefined ? 0 : 0x8, at); at += 4;
  if (options.error !== undefined) { buffer.writeUInt32LE(options.error, at); at += 4; }
  buffer.writeInt32LE(fixed - at, at); buffer.writeUInt32LE(text.length, at + 4); at += 8;
  if (options.size !== undefined) buffer.writeBigInt64LE(options.size, at);
  text.copy(buffer, fixed);
  return buffer;
}

test("the snapshot helper reads error before name, and errors or missing sizes stay unknown", async t => {
  if (process.platform !== "darwin") return t.skip("macOS only");
  const { root, cleanup } = await fixtureRoot();
  t.after(cleanup);
  await writeFile(join(root, "helper.c"), helperSource);
  const run = (argv: string[]) => new Promise<{ code: number | null; stdout: string }>(resolve => {
    execFile(argv[0]!, argv.slice(1), (error, stdout) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout }));
  });
  const compiled = await run(["/usr/bin/cc", "-Wall", "-Wextra", "-O2", "-o", join(root, "helper"), join(root, "helper.c")]);
  if (compiled.code !== 0) return t.skip("no C compiler with the macOS SDK here");
  const count = Buffer.alloc(4);
  count.writeUInt32LE(3);
  const records = [
    snapshotRecord("com.apple.TimeMachine.2026-01-01-010101.local", { error: 0, size: 4096n }),
    snapshotRecord("com.apple.TimeMachine.2026-01-02-010101.local", { error: 5, size: 8192n }),
    snapshotRecord("com.apple.TimeMachine.2026-01-03-010101.local", {}),
  ];
  await writeFile(join(root, "records"), Buffer.concat([count, ...records]));
  const parsed = await run([join(root, "helper"), "--parse", join(root, "records")]);
  assert.deepEqual([parsed.code, parseHelperOutput(parsed.stdout)], [0, [
    { name: "com.apple.TimeMachine.2026-01-01-010101.local", privateBytes: 4096 },
    { name: "com.apple.TimeMachine.2026-01-02-010101.local", privateBytes: null },
    { name: "com.apple.TimeMachine.2026-01-03-010101.local", privateBytes: null },
  ]]);
  // A record claiming more bytes than the buffer holds stops parsing instead of reading past it.
  const broken = snapshotRecord("com.apple.TimeMachine.2026-01-04-010101.local", { error: 0, size: 1n });
  broken.writeUInt32LE(broken.length + 64, 0);
  count.writeUInt32LE(1);
  await writeFile(join(root, "broken"), Buffer.concat([count, broken]));
  assert.equal((await run([join(root, "helper"), "--parse", join(root, "broken")])).code, 3);
});

test("worktree branches are read from files, and sizes tell missing from unreadable", async t => {
  const { root: raw, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const root = await realpath(raw);
  const repo = join(root, "repo");
  const tree = join(root, "trees/topic");
  await mkdir(join(repo, ".git/worktrees/topic"), { recursive: true });
  await writeFile(join(repo, ".git/HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(repo, ".git/worktrees/topic/HEAD"), "ref: refs/heads/feature/topic\n");
  await mkdir(tree, { recursive: true });
  await writeFile(join(tree, ".git"), `gitdir: ${join(repo, ".git/worktrees/topic")}\n`);
  assert.deepEqual(await readWorktreeBranch(tree), { branch: "feature/topic", error: null });
  assert.deepEqual(await readWorktreeBranch(repo), { branch: "main", error: null });
  await writeFile(join(repo, ".git/worktrees/topic/HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
  assert.deepEqual(await readWorktreeBranch(tree), { branch: null, error: null });
  assert.match((await readWorktreeBranch(join(root, "nowhere"))).error ?? "", /ENOENT/);
  assert.match((await readWorktreeBranch("relative/path")).error ?? "", /absolute/);

  const dust = await placeholderTool(join(root, "tools"), "dust");
  const runner: Runner = async argv => ok(argv.at(-1) === join(root, "partial") ? JSON.stringify({ size: "8192B", name: argv.at(-1), children: [] }) : JSON.stringify({ size: "4096B", name: argv.at(-1), children: [] }));
  const tools = new MachineTools({
    machine: { ...testMachine, binaries: { dust: [dust] } }, shell: { env: { PATH: "" }, info: { mode: "none", path: null, message: null }, captured: false },
    runner: async (argv, options) => argv.at(-1) === join(root, "partial") ? { ...await runner(argv, options), stderr: "Permission denied" } : runner(argv, options),
    neutralCwd: root, signal: new AbortController().signal,
  });
  await mkdir(join(root, "whole"));
  await mkdir(join(root, "partial"));
  assert.deepEqual(await dustSize(tools, join(root, "whole"), 1000), { id: join(root, "whole"), bytes: 4096, error: null });
  assert.deepEqual(await dustSize(tools, join(root, "gone"), 1000), { id: join(root, "gone"), bytes: 0, error: null, missing: true });
  assert.deepEqual(await dustSize(tools, join(root, "partial"), 1000), { id: join(root, "partial"), bytes: null, error: "Some folders could not be read" });
  // A failed run that still printed JSON, and a breakdown with read errors, give no sizes.
  const failing = new MachineTools({
    machine: { ...testMachine, binaries: { dust: [dust] } }, shell: { env: { PATH: "" }, info: { mode: "none", path: null, message: null }, captured: false },
    runner: async argv => ({ ...ok(JSON.stringify({ size: "4096B", name: argv.at(-1), children: [{ size: "4096B", name: join(root, "whole/x"), children: [] }] })), exitCode: argv.includes("0") ? 1 : 0, stderr: "Permission denied" }),
    neutralCwd: root, signal: new AbortController().signal,
  });
  assert.deepEqual(await dustSize(failing, join(root, "whole"), 1000), { id: join(root, "whole"), bytes: null, error: "dust failed (exit 1)" });
  await writeFile(join(root, "whole/x"), "x");
  const children = await dustChildren(failing, join(root, "whole"), 1000);
  assert.deepEqual([children.error, children.children.map(child => child.bytes)], ["Some folders could not be read", [null]]);
});
