import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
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

test("two refs become one patch per file, including renames and type changes", async t => {
  const { path, git, diff } = fixture(t);
  const write = (name: string, text: string) => writeFileSync(join(path, name), text);
  const commit = (message: string) => { git("add", "-A"); git("commit", "-qm", message); return git("rev-parse", "HEAD"); };
  write("old name.txt", "same\n");
  write("link", "file\n");
  const from = commit("one");
  git("mv", "old name.txt", "new \"name\".txt");
  unlinkSync(join(path, "link"));
  symlinkSync("target", join(path, "link"));
  write("text.txt", "diff --git a/x b/x\ncarriage\rdiff --git a/y b/y\n");
  const to = commit("two");

  const result = await diff(from.slice(0, 8), "HEAD");
  assert.deepEqual([result.from, result.to], [from, to]);
  assert.deepEqual(result.files.map(file => [file.path, file.changeKind]),
    [["link", "type_changed"], ["new \"name\".txt", "renamed"], ["text.txt", "added"]]);
  assert.equal(result.files[0].patch.match(/^diff --git a\/link b\/link$/gm)?.length, 2);
  assert.match(result.files[2].patch, /\n\+diff --git a\/x b\/x\n\+carriage\rdiff --git a\/y b\/y\n$/);
  assert.deepEqual((await diff("HEAD", to)).files, []);

  for (const ref of ["--output=leak", "missing", `${from}..${to}`]) {
    await assert.rejects(diff(ref, "HEAD"), /is not a commit in this checkout/);
  }
  assert.throws(() => splitPatches("M\0a\0", ""), /Could not read/);
});

test("a checkout on another machine is refused", async t => {
  await assert.rejects(fixture(t, "laptop").diff("HEAD", "HEAD"), /on another machine/);
});
