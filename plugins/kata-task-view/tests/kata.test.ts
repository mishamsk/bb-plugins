import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { certainlyNotWritten, KataClient, KataConnections, KataError, writeArgs, type KataSettings } from "../kata.ts";

const fakeKata = fileURLToPath(new URL("./fixtures/fake-kata.mjs", import.meta.url));
const settings = (env: Record<string, string> = {}): KataSettings => ({
  kata: { executable: fakeKata, server: "https://kata.example", authToken: null, env, timeoutMs: 20_000 },
  writeActor: "tester", attentionKey: "attention", attentionMessageKey: "attention_msg",
});

test("only the allowed kata commands run, and writes only as the write actor", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "kata-task-view-")), "kata.log");
  const client = new KataClient(settings({ FAKE_KATA_LOG: log }), new KataConnections());
  const refused = [
    ["close", "acme#a1", "--done", "--json"],
    ["meta", "set", "acme#a1", "attention", "ok", "--as", "tester", "--json"],
    ["meta", "unset", "acme#a1", "lane", "--if-match", "7", "--as", "tester", "--json"],
    ["meta", "unset", "acme#a1", "attention", "--as", "tester", "--json"],
    ["meta", "unset", "acme#a1", "attention", "--if-match", "7", "--as", "tester", "--json"],
    ["comment", "acme#a1", "--body=hi", "--idempotency-key", "bb-ktv-12345678", "--json"],
    ["comment", "acme#a1", "--body=hi", "--as", "someone", "--idempotency-key", "bb-ktv-12345678", "--json"],
    ["comment", "acme#a1", "--body", "hi", "--as", "tester", "--idempotency-key", "bb-ktv-12345678", "--json"],
    ["comment", "--project=x", "--body=hi", "--as", "tester", "--idempotency-key", "bb-ktv-12345678", "--json"],
    ["show", "acme#a1", "--json", "--as", "tester"],
    ["list", "--all", "--json", "--workspace", "/tmp"],
  ];
  for (const args of refused) {
    const error = await client.run(args).catch((caught: unknown) => caught);
    assert.ok(error instanceof KataError && error.kind === "refused", `${args.join(" ")} ran`);
  }
  // Without a write actor, no write is allowed at all.
  const readOnly = new KataClient({ ...settings({ FAKE_KATA_LOG: log }), writeActor: "" }, new KataConnections());
  const write = await readOnly.run(writeArgs.comment("acme#a1", "hi", "", "12345678")).catch((caught: unknown) => caught);
  assert.ok(write instanceof KataError && write.kind === "refused");
  assert.equal(existsSync(log), false, "a refused command started kata");

  // The builders' commands pass.
  await client.run(["show", "acme#a1", "--json"]);
  assert.equal(await client.comment("acme#a1", "--looks like a flag", "12345678"), null);
  const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).args);
  assert.deepEqual(calls.at(-1), ["comment", "acme#a1", "--body=--looks like a flag", "--as", "tester", "--idempotency-key", "bb-ktv-12345678", "--json"]);
});

test("a failed write counts as not written only when it certainly never reached Kata", () => {
  const notSent = [
    new KataError("refused", "not allowed"),
    new KataError("conflict", "revision mismatch", 5),
    new KataError("failed", "invalid flag", 2),
    new KataError("daemon_unavailable", "kata timed out while connecting to the daemon", 7),
    new KataError("daemon_unavailable", "selected daemon refused the connection", 7),
  ];
  const mayHaveLanded = [
    new KataError("daemon_unavailable", "timed out awaiting response headers", 7),
    new KataError("daemon_unavailable", "kata did not answer within 20s"),
    new KataError("failed", "internal error", 1),
    new KataError("failed", "kata comment printed output that is not JSON"),
    new Error("socket hang up"),
  ];
  assert.deepEqual(notSent.map(certainlyNotWritten), notSent.map(() => true));
  assert.deepEqual(mayHaveLanded.map(certainlyNotWritten), mayHaveLanded.map(() => false));
});

test("kata diagnostics from a write never keep any part of an inherited token", async () => {
  const token = "inherited-token-0123456789";
  process.env.KATA_AUTH_TOKEN = token;
  try {
    const client = new KataClient(settings({ FAKE_KATA_LEAK: "1" }), new KataConnections());
    const error = await client.comment("acme#a1", "Friday", "12345678").catch((caught: unknown) => caught);
    assert.ok(error instanceof KataError && error.kind === "failed");
    assert.ok(!error.message.includes(token.slice(0, 6)), error.message);
    // A secret too short to redact drops the diagnostic; the kind and the command stay.
    process.env.KATA_AUTH_TOKEN = "q7z";
    const short = await client.comment("acme#a1", "Friday", "12345678").catch((caught: unknown) => caught);
    assert.ok(short instanceof KataError && short.kind === "failed" && short.exitCode === 1);
    assert.equal(short.message, "kata comment failed; its diagnostic was withheld because it may contain a credential too short to redact");
  } finally {
    delete process.env.KATA_AUTH_TOKEN;
  }
});
