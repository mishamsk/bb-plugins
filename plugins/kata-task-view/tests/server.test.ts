import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

test("the plugin loads", async () => {
  const { bb } = createFakePluginHost({ pluginId: "kata-task-view" });
  await plugin(bb);
  assert.ok(true);
});
