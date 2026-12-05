import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { KataClient, KataConnections, KataError } from "../kata.ts";
import { parseConfig } from "../settings.ts";

const fakeKata = fileURLToPath(new URL("./fixtures/fake-kata.mjs", import.meta.url));

test("kata diagnostics never keep any part of an inherited token", async () => {
  const token = "inherited-token-0123456789";
  process.env.KATA_AUTH_TOKEN = token;
  try {
    const config = parseConfig({ kataExecutable: fakeKata, kataServer: "https://kata.example", kataEnv: "FAKE_KATA_LEAK=1" });
    const error = await new KataClient(config, new KataConnections()).list({ project: "acme" }).catch((caught: unknown) => caught);
    assert.ok(error instanceof KataError);
    assert.ok(!error.message.includes(token.slice(0, 6)), error.message);
  } finally {
    delete process.env.KATA_AUTH_TOKEN;
  }
});
