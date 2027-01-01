import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { getSingularPatch } from "@pierre/diffs";
import { lineNote } from "bb-annotation";
import hostEntry from "./host.ts";
import { resolved, splitPatches, Unmerged, type Endpoint, type RefFile } from "./refs.ts";
import plugin from "./server.ts";

type Diff = { from: string; to: string; files: RefFile[]; hostId: string; machine: string };

// The selected checkout is on "desk". The project also has a checkout on "laptop".
function fixture(t: TestContext, online = { desk: true, laptop: true }) {
  const path = mkdtempSync(join(tmpdir(), "annotate-refs-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgSign", "false");
  git("config", "diff.noprefix", "true");
  git("config", "diff.submodule", "log");
  const host = experimental_createHostEntryHarness(hostEntry);
  const hosts = Object.entries(online).map(([id, connected]) => ({ id, name: id[0].toUpperCase() + id.slice(1),
    status: connected ? "connected" : "disconnected" }));
  const { bb, harness } = createFakePluginHost({
    sdk: {
      environments: { get: async () => ({ hostId: "desk", path }) as never },
      projects: { get: async () => ({ sources: [{ hostId: "laptop", path }, { hostId: "desk", path }] }) as never },
      hosts: { list: async () => hosts as never, get: async ({ hostId }) => hosts.find(item => item.id === hostId) as never },
    },
    experimental_callHostRpc: ({ method, input }) => host.experimental_call(method as never, input as never),
  });
  plugin(bb);
  t.after(async () => {
    await harness.lifecycle.dispose();
    await host.experimental_dispose();
    rmSync(path, { recursive: true });
  });
  const checkout = { projectId: "demo", environmentId: "env" };
  const side = (ref: string): Endpoint => ref === "worktree" ? { worktree: true } : { ref };
  const diff = (from: string, to: string) => harness.callRpc("diffRefs", { checkout, from: side(from), to: side(to) }) as Promise<Diff>;
  const patch = async ({ from, to, hostId }: Diff, { path, previousPath }: RefFile) => (await harness.callRpc("refPatch",
    { checkout, hostId, from: resolved(from), to: resolved(to), path, previousPath }) as { patch: string | null }).patch;
  const suggest = () => harness.callRpc("refSuggestions", { checkout }) as Promise<{ branches: string[]; commits: { sha: string }[] }>;
  const machines = () => harness.experimental_hostRpcCalls.map(call => call.hostId);
  return { path, git, diff, patch, suggest, machines };
}

test("two refs become one patch per file, including renames, submodules and type changes", async t => {
  const { path, git, diff, patch } = fixture(t);
  const write = (name: string, text: string) => writeFileSync(join(path, name), text);
  const submodule = (digit: string) => git("update-index", "--add", "--cacheinfo", `160000,${digit.repeat(40)},sub`);
  const commit = (message: string) => { git("commit", "-qm", message); return git("rev-parse", "HEAD"); };
  write("old name.txt", "same\n");
  write("link", "file\n");
  git("add", "-A");
  submodule("1");
  const from = commit("one");
  git("mv", "old name.txt", "new \"name\".txt");
  unlinkSync(join(path, "link"));
  symlinkSync("target", join(path, "link"));
  write("text.txt", "diff --git a/x b/x\ncarriage\rdiff --git a/y b/y\n");
  git("add", "-A");
  submodule("2");
  const to = commit("two");

  const result = await diff(from.slice(0, 8), "HEAD");
  assert.deepEqual([result.from, result.to], [from, to]);
  assert.deepEqual(result.files.map(file => [file.path, file.changeKind]),
    [["link", "type_changed"], ["new \"name\".txt", "renamed"], ["sub", "modified"], ["text.txt", "added"]]);
  const patches = await Promise.all(result.files.map(file => patch(result, file)));
  // The review shows and annotates both sides of a type change.
  const link = getSingularPatch(patches[0]!);
  assert.deepEqual([link.deletionLines, link.additionLines], [["file\n"], ["target"]]);
  for (const [side, mark] of [["deletions", "-"], ["additions", "+"]] as const) {
    assert.deepEqual(lineNote({ start: 1, end: 1, side }, link), { start: 1, end: 1, mark, comment: "" });
  }
  assert.match(patches[1]!, /\nrename from old name\.txt\n/);
  assert.match(patches[3]!, /\n\+diff --git a\/x b\/x\n\+carriage\rdiff --git a\/y b\/y\n$/);
  assert.deepEqual((await diff("HEAD", to)).files, []);

  for (const ref of ["--output=leak", "missing", `${from}..${to}`]) {
    await assert.rejects(diff(ref, "HEAD"), /is not a commit in this checkout/);
  }
  assert.throws(() => splitPatches("M\0a\0", ""), /Could not read/);
  assert.throws(() => splitPatches(":100644 100644 1234567 0000000 U\0a\0", ""), Unmerged);
});

test("a ref only on the remote is fetched and compared, and the worktree side includes untracked files", async t => {
  const { path, git, diff, patch, suggest, machines } = fixture(t);
  const remote = mkdtempSync(join(tmpdir(), "annotate-remote-"));
  t.after(() => rmSync(remote, { recursive: true }));
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git("remote", "add", "origin", remote);
  writeFileSync(join(path, "a.txt"), "one\n");
  git("add", "-A");
  git("commit", "-qm", "one");
  git("checkout", "-qb", "topic");
  writeFileSync(join(path, "a.txt"), "two\n");
  git("commit", "-qam", "two");
  const topic = git("rev-parse", "HEAD");
  git("push", "-q", "origin", "topic");
  git("checkout", "-q", "-");
  git("branch", "-qD", "topic");
  git("update-ref", "-d", "refs/remotes/origin/topic");
  // Even a refmap into local branches must not move one.
  git("config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
  const refs = git("for-each-ref");

  const fetched = await diff("HEAD", "origin/topic");
  assert.equal(fetched.to, topic);
  assert.deepEqual(fetched.files.map(file => [file.path, file.changeKind]), [["a.txt", "modified"]]);
  // The fetch leaves no ref behind, its private one included, and no FETCH_HEAD.
  assert.equal(git("for-each-ref"), refs);
  assert.throws(() => git("rev-parse", "--verify", "--quiet", "FETCH_HEAD"));
  await assert.rejects(diff("HEAD", "gone"), /“gone” is not a commit in this checkout or on origin/);

  writeFileSync(join(path, "a.txt"), "edited\n");
  writeFileSync(join(path, "new.txt"), "fresh\n");
  // An untracked nested repository without commits is left out.
  execFileSync("git", ["init", "-q", join(path, "nested")]);
  const status = git("status", "--porcelain");
  const worktree = await diff("HEAD", "worktree");
  assert.equal(worktree.to, "worktree");
  assert.deepEqual(worktree.files.map(file => [file.path, file.changeKind]), [["a.txt", "modified"], ["new.txt", "added"]]);
  assert.match((await patch(worktree, worktree.files[1]))!, /\n\+fresh\n$/);
  writeFileSync(join(path, "a.txt"), "one\n");
  await assert.rejects(patch(worktree, worktree.files[0]), /no longer differs/);
  writeFileSync(join(path, "a.txt"), "edited\n");
  assert.deepEqual((await diff("worktree", "HEAD")).files.map(file => file.changeKind), ["modified", "deleted"]);
  // The checkout's own index is untouched.
  assert.equal(git("status", "--porcelain"), status);

  const { branches, commits } = await suggest();
  assert.ok(branches.length > 0 && !branches.includes("topic"));
  assert.equal(commits[0].sha, git("rev-parse", "HEAD"));
  assert.deepEqual(new Set(machines()), new Set(["desk"]));
});

test("a list larger than one reply arrives whole, and only a patch has a size limit", async t => {
  const { path, git, diff, patch, machines } = fixture(t);
  git("commit", "-q", "--allow-empty", "-m", "one");
  // Long paths, so that 10,001 files need more than 8 MB.
  const folder = Array.from({ length: 4 }, () => "d".repeat(225)).join("/");
  writeFileSync(join(path, "big.txt"), "x".repeat(9 * 1024 * 1024));
  const blob = (file: string) => git("hash-object", "-w", file);
  const big = blob("big.txt");
  writeFileSync(join(path, "small.txt"), "small\n");
  const small = blob("small.txt");
  const input = Array.from({ length: 10_001 }, (_, i) => `100644 ${small}\t${folder}/${i}.txt\n`).join("")
    + `100644 ${big}\tz-big.txt\n`;
  execFileSync("git", ["update-index", "--add", "--index-info"], { cwd: path, input });
  git("commit", "-qm", "two");

  const result = await diff("HEAD^", "HEAD");
  assert.ok(machines().length > 1);
  assert.equal(new Set(result.files.map(file => file.path)).size, 10_002);
  assert.match((await patch(result, result.files[10_000]))!, /\n\+small\n$/);
  assert.equal(await patch(result, result.files[10_001]), null);
});

test("a file's patch leaves out a folder that replaced it", async t => {
  const { path, git, diff, patch } = fixture(t);
  const write = (name: string, text: string) => writeFileSync(join(path, name), text);
  write("vendor", "old\n");
  write("[a]*", "old\n");
  write("lib", "moved\n");
  git("add", "-A");
  git("commit", "-qm", "one");
  for (const name of ["vendor", "[a]*", "lib"]) {
    unlinkSync(join(path, name));
    mkdirSync(join(path, name));
    write(`${name}/big.txt`, "x".repeat(9 * 1024 * 1024));
  }
  write("lib/index.txt", "moved\n");
  const check = async (from: string, to: string) => {
    const result = await diff(from, to);
    const open = (name: string) => patch(result, result.files.find(file => file.path === name)!);
    assert.match((await open("vendor"))!, /\n-old\n$/);
    assert.match((await open("[a]*"))!, /\n-old\n$/);
    assert.match((await open("lib/index.txt"))!, /\nrename from lib\nrename to lib\/index\.txt\n$/);
    assert.equal(await open("vendor/big.txt"), null);
  };
  await check("HEAD", "worktree");
  git("add", "-A");
  git("commit", "-qm", "two");
  await check("HEAD^", "HEAD");
});

test("commits are compared on another machine when the checkout's is offline, the worktree is not", async t => {
  const { git, diff, machines } = fixture(t, { desk: false, laptop: true });
  git("commit", "-q", "--allow-empty", "-m", "one");
  const result = await diff("HEAD", "HEAD");
  assert.deepEqual([result.hostId, result.machine, machines()], ["laptop", "Laptop", ["laptop"]]);
  await assert.rejects(diff("HEAD", "worktree"), /Desk is offline\. Comparing with the current worktree needs this checkout’s machine/);
  await assert.rejects(fixture(t, { desk: false, laptop: false }).diff("HEAD", "HEAD"),
    /Every machine with this project is offline \(Desk, Laptop\)/);
});
