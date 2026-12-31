import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { digestOperation, sealOperation } from "../src/shared/digest.ts";
import { operationSchema, type DraftOperation } from "../src/shared/model.ts";
import { resolveMachine } from "../src/shared/settings.ts";
import { totals } from "../src/shared/overlap.ts";
import { hostSources } from "../src/host/registry.ts";
import { serverSources } from "../src/server/registry.ts";
import { fakeTools } from "./fakes.ts";

test("machine settings merge defaults, name and id, and accept a fixed launcher argv", () => {
  const text = JSON.stringify({
    "*": { shell: "login", disabled: ["brew"] },
    "nas": { binaries: { dust: ["/opt/tools/mise", "x", "--", "dust"] } },
    "host-1": { shell: "/bin/zsh", binaries: { dysk: "/opt/tools/dysk" }, disabled: ["docker"] },
  });
  assert.deepEqual(resolveMachine(text, { id: "host-1", name: "nas" }), {
    machineId: "host-1", shell: "/bin/zsh",
    binaries: { dust: ["/opt/tools/mise", "x", "--", "dust"], dysk: ["/opt/tools/dysk"] },
    disabled: ["brew", "docker"],
  });
  assert.throws(() => resolveMachine(JSON.stringify({ "*": { binaries: { dust: "mise x -- dust" } } }), { id: "a", name: "a" }));
  assert.throws(() => resolveMachine(JSON.stringify({ "*": { disabled: ["dust"] } }), { id: "a", name: "a" }));
});

test("operation digests ignore key order and change with any reviewed field", () => {
  const draft: DraftOperation = {
    id: "caches:npm#clean", itemId: "caches:npm", source: "caches", actionId: "clean", title: "Clean npm cache",
    effects: "Removes _cacache only.", gain: { kind: "about", bytes: 10 }, measurePaths: ["/fake/home/.npm/_cacache"],
    extraConfirm: null, fingerprint: "root=/fake/home/.npm",
    steps: [{ type: "command", command: { argv: ["/fake/bin/npm", "cache", "clean", "--force"], cwd: "/fake/neutral", env: { B: "2", A: "1" }, timeoutMs: 1000 } }],
  };
  const sealed = sealOperation(draft);
  assert.equal(operationSchema.parse(sealed).digest, digestOperation({ ...draft, steps: [{ type: "command", command: { timeoutMs: 1000, env: { A: "1", B: "2" }, cwd: "/fake/neutral", argv: ["/fake/bin/npm", "cache", "clean", "--force"] } }] }));
  assert.notEqual(sealed.digest, digestOperation({ ...draft, fingerprint: "root=/elsewhere" }));
});

test("fake tools refuse unscripted calls", async () => {
  const { tools, calls } = fakeTools([{ tool: "npm", args: ["config", "get", "cache"], result: { stdout: "/fake/home/.npm\n" } }]);
  assert.equal((await tools.run("npm", ["config", "get", "cache"])).stdout, "/fake/home/.npm\n");
  await assert.rejects(tools.run("npm", ["cache", "clean", "--force"]), /Unscripted/);
  assert.equal(calls.length, 2);
});

test("every source has one owner module and the server registers its surfaces", async () => {
  assert.deepEqual([...hostSources.map(source => source.id), ...serverSources.map(source => source.id)], ["caches", "versions", "docker-images", "artifacts", "agent-temp", "worktrees", "thread-storage"]);
  const { bb, harness } = createFakePluginHost({ pluginId: "disk-sweep", experimental_hostEntry: true });
  try {
    plugin(bb);
    assert.ok(harness.registrations.cli);
  } finally { await harness.lifecycle.dispose(); }
});

test("dry-run totals count nested paths once and overlapping ones as unknown", () => {
  assert.deepEqual(totals([
    { id: "storage", paths: ["/fixture/storage/thr-a"], gain: { kind: "exact", bytes: 1000 } },
    { id: "tree", paths: ["/fixture/storage/thr-a/worktree"], gain: { kind: "about", bytes: 900 } },
    { id: "mixed", paths: ["/fixture/storage/thr-a/other", "/fixture/elsewhere"], gain: { kind: "exact", bytes: 50 } },
    { id: "branch", paths: [], gain: { kind: "exact", bytes: 0 } },
    { id: "prune", paths: ["/fixture/cache"], gain: { kind: "upTo", bytes: 300 } },
  ]), { operations: 5, exactBytes: 1000, aboutBytes: 0, upToBytes: 300, unknownCount: 1 });
});
