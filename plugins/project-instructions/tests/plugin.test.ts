import assert from "node:assert/strict";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

test("instructions reach only the project they were saved for, until cleared", async t => {
  const projects = [{ id: "proj_a", name: "Alpha" }, { id: "proj_b", name: "Beta" }];
  const { bb, harness } = createFakePluginHost({
    pluginId: "project-instructions",
    sdk: { projects: {
      list: async () => projects,
      get: async ({ projectId }: { projectId: string }) => {
        const project = projects.find(({ id }) => id === projectId);
        if (!project) throw new Error("Project not found");
        return project;
      },
    } },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const contributed = (projectId: string) => harness.registrations.instructionProvider!({ threadId: "thr_one", projectId });
  assert.equal(contributed("proj_a"), null);

  // From the CLI, with the text kept exactly.
  const text = "- Use tabs.\n- Ask before pushing.\n";
  assert.equal((await harness.behavior.runCli(["set", "--project", "proj_a", "--", text])).exitCode, 0);
  assert.equal(contributed("proj_a"), text);
  assert.equal(contributed("proj_b"), null);
  assert.equal((await harness.behavior.runCli(["show", "--project", "proj_a"])).stdout, text);
  assert.equal((await harness.behavior.runCli(["set", "--project", "proj_typo", "text"])).exitCode, 1);
  assert.equal((await harness.behavior.runCli(["clear", "--project", "proj_a"])).exitCode, 0);
  assert.equal(contributed("proj_a"), null);

  // From the settings page, where blank text clears.
  await harness.behavior.callRpc("save", { projectId: "proj_b", instructions: "Beta only" });
  assert.deepEqual(await harness.behavior.callRpc("list", null), [
    { id: "proj_a", name: "Alpha", instructions: "" }, { id: "proj_b", name: "Beta", instructions: "Beta only" }]);
  assert.equal(contributed("proj_b"), "Beta only");
  await harness.behavior.callRpc("save", { projectId: "proj_b", instructions: "  \n" });
  assert.equal(contributed("proj_b"), null);
});
