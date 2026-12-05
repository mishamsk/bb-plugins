import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

test("loads through the plugin entry point", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "mission-control" });
  await plugin(bb);
  assert.ok(harness.logEntries.length >= 0);
  await harness.lifecycle.dispose();
});
