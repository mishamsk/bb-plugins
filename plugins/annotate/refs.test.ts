import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { getSingularPatch } from "@pierre/diffs";
import { lineNote } from "./annotations.ts";
import { splitPatches, type RefFile } from "./refs.ts";
import plugin from "./server.ts";

function fixture(t: TestContext, hostId = "server") {
  const path = mkdtempSync(join(tmpdir(), "annotate-refs-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgSign", "false");
  git("config", "diff.noprefix", "true");
  git("config", "diff.submodule", "log");
  const { bb, harness } = createFakePluginHost({ sdk: {
    environments: { get: async () => ({ hostId, path }) as never },
    system: { config: async () => ({ primaryHostId: "server" }) as never },
  } });
  plugin(bb);
  t.after(async () => {
    await harness.lifecycle.dispose();
    rmSync(path, { recursive: true });
  });
  const diff = (from: string, to: string) => harness.callRpc("diffRefs",
    { checkout: { projectId: "demo", environmentId: "env" }, from, to }) as Promise<{ from: string; to: string; files: RefFile[] }>;
  return { path, git, diff };
}

test("two refs become one patch per file, including renames, submodules and type changes", async t => {
  const { path, git, diff } = fixture(t);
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
  // The review shows and annotates both sides of a type change.
  const link = getSingularPatch(result.files[0].patch);
  assert.deepEqual([link.deletionLines, link.additionLines], [["file\n"], ["target"]]);
  for (const [side, mark] of [["deletions", "-"], ["additions", "+"]] as const) {
    assert.deepEqual(lineNote({ start: 1, end: 1, side }, link), { start: 1, end: 1, mark, comment: "" });
  }
  assert.match(result.files[3].patch, /\n\+diff --git a\/x b\/x\n\+carriage\rdiff --git a\/y b\/y\n$/);
  assert.deepEqual((await diff("HEAD", to)).files, []);

  for (const ref of ["--output=leak", "missing", `${from}..${to}`]) {
    await assert.rejects(diff(ref, "HEAD"), /is not a commit in this checkout/);
  }
  assert.throws(() => splitPatches("M\0a\0", ""), /Could not read/);
});

test("a checkout on another machine is refused", async t => {
  await assert.rejects(fixture(t, "laptop").diff("HEAD", "HEAD"), /on another machine/);
});
