import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { kataFailure, KataClient, KataConnections, KataError, RetryAlone } from "../kata.ts";
import { parseConfig } from "../settings.ts";

const fakeKata = fileURLToPath(new URL("./fixtures/fake-kata.mjs", import.meta.url));
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("kata diagnostics never keep any part of an inherited token", async () => {
  assert.equal(kataFailure(1, "Authorization: Bearer fictional").message, "kata command failed (credential withheld)");
  assert.equal(kataFailure(1, "invalid bearer token").message, "invalid bearer token");
  assert.equal(kataFailure(7, "timed out while connecting\nAuthorization: Bearer fictional").message,
    "kata command failed (timed out while connecting) (credential withheld)");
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

test("a diagnostic holding a secret too short to redact is dropped, keeping kata's connect phrase", async () => {
  process.env.KATA_AUTH_TOKEN = "q7z";
  try {
    const leak = parseConfig({ kataExecutable: fakeKata, kataServer: "https://kata.example", kataEnv: "FAKE_KATA_LEAK=1" });
    const error = await new KataClient(leak, new KataConnections()).list({ project: "acme" }).catch((caught: unknown) => caught);
    assert.ok(error instanceof KataError && error.kind === "failed");
    assert.equal(error.message, "kata list failed; its diagnostic was withheld because it may contain a credential too short to redact");

    // The withheld connect timeout still triggers the DNS retry, which succeeds.
    const log = join(mkdtempSync(join(tmpdir(), "mission-control-")), "kata.log");
    const dns = parseConfig({ kataExecutable: fakeKata, kataServer: "https://kata.example", kataEnv: `FAKE_KATA_DNS=leak; FAKE_KATA_LOG=${log}` });
    const list = await new KataClient(dns, new KataConnections()).list({ project: "acme", meta: ["lane=next"] });
    assert.ok(list.issues.length > 0);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).godebug), [null, "netdns=go"]);

    // Regression: kata's own error decides the retry, not a preamble line: a response timeout gets one try.
    const once = join(mkdtempSync(join(tmpdir(), "mission-control-")), "kata.log");
    const preamble = parseConfig({ kataExecutable: fakeKata, kataServer: "https://kata.example", kataEnv: `FAKE_KATA_PREAMBLE=1; FAKE_KATA_LOG=${once}` });
    const timeout = await new KataClient(preamble, new KataConnections()).list({ project: "acme" }).catch((caught: unknown) => caught);
    assert.ok(timeout instanceof KataError && timeout.kind === "daemon_unavailable" && !timeout.connectTimeout);
    assert.equal(timeout.message, "timed out awaiting response headers");
    assert.equal(readFileSync(once, "utf8").trim().split("\n").length, 1);
  } finally {
    delete process.env.KATA_AUTH_TOKEN;
  }
});

test("the plugin's own errors are never withheld, but every configured secret in them is redacted", async () => {
  // Regression: a 3-character kataEnv value, and kataAuthToken even when kataEnv overrides it.
  const config = parseConfig({ kataExecutable: "/nonexistent/q7z/cfg-token/env-token/kata", kataServer: "https://kata.example",
    kataAuthToken: "cfg-token", kataEnv: "FAKE_KATA_SECRET=q7z; KATA_AUTH_TOKEN=env-token" });
  const error = await new KataClient(config, new KataConnections()).list({ project: "acme" }).catch((caught: unknown) => caught);
  assert.ok(error instanceof KataError && error.kind === "executable_missing");
  assert.equal(error.message, 'kata was not found at "/nonexistent/[redacted]/[redacted]/[redacted]/kata". Set kataExecutable to its absolute path.');
});

test("kata's error envelope is the last JSON object it printed, whatever comes before or after it", () => {
  const envelope = JSON.stringify({ error: { code: "daemon_unavailable", message: "timed out awaiting response headers", exit_code: 7 } });
  const failure = kataFailure(7, `retry {1}: timed out while connecting\n${envelope}`);
  assert.deepEqual([failure.kind, failure.connectTimeout, failure.message], ["daemon_unavailable", false, "timed out awaiting response headers"]);
  // Regression, as in 0.2.0: an envelope after a prefix on its line decides, so this gets no retry.
  const prefixed = kataFailure(7, `timed out while connecting: ${envelope}`);
  assert.deepEqual([prefixed.connectTimeout, prefixed.message], [false, "timed out awaiting response headers"]);
  // A multiline envelope followed by other text.
  const trailing = kataFailure(7, `${JSON.stringify(JSON.parse(envelope), null, 2)}\nhint: timed out while connecting`);
  assert.deepEqual([trailing.connectTimeout, trailing.message], [false, "timed out awaiting response headers"]);
});

test("a plain-text connect timeout followed by a help line still gets the DNS retry", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "mission-control-")), "kata.log");
  const config = parseConfig({ kataExecutable: fakeKata, kataServer: "https://kata.example", kataEnv: `FAKE_KATA_DNS=plain; FAKE_KATA_LOG=${log}` });
  const list = await new KataClient(config, new KataConnections()).list({ project: "acme", meta: ["lane=next"] });
  assert.ok(list.issues.length > 0);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).godebug), [null, "netdns=go"]);
});

test("kata output is parsed as printed even when a configured value matches a JSON key", async () => {
  const config = parseConfig({ kataExecutable: fakeKata, kataServer: "https://kata.example", kataEnv: "FAKE_KATA_LABEL=issues" });
  const list = await new KataClient(config, new KataConnections()).list({ project: "acme", meta: ["lane=next"] });
  assert.ok(list.issues.length > 0);
});

test("calls run four at once; a call that runs alone waits for them and holds the ones after it", async () => {
  const connections = new KataConnections();
  let running = 0;
  const started: string[] = [];
  const call = (name: string, alone = false) => connections.schedule(async () => {
    started.push(`${name}:${++running}`);
    await delay(20);
    running -= 1;
    return name;
  }, () => alone);
  const done = await Promise.all([call("a"), call("b"), call("c"), call("d"), call("e"), call("retry", true), call("f")]);
  assert.deepEqual(done, ["a", "b", "c", "d", "e", "retry", "f"]);
  assert.deepEqual(started, ["a:1", "b:2", "c:3", "d:4", "e:4", "retry:1", "f:1"]);
  // With Go's own resolver every call runs alone: the DNS fallback, or a GODEBUG in kataEnv.
  const config = parseConfig({ kataExecutable: fakeKata, kataServer: "https://kata.example" });
  assert.equal(connections.runsAlone(config), false);
  assert.equal(connections.runsAlone(parseConfig({ kataExecutable: fakeKata, kataServer: "https://kata.example", kataEnv: "GODEBUG=netdns=cgo" })), true);
  connections.rememberDnsFallback(config);
  assert.equal(connections.runsAlone(config), true);
});

test("a connect retry runs alone ahead of the calls not started, and the fallback it finds makes them run alone", async () => {
  const connections = new KataConnections();
  let fallback = false, running = 0;
  const started: string[] = [];
  const call = (name: string, fn: () => Promise<string> = () => delay(20).then(() => name)) => connections.schedule(async () => {
    started.push(`${name}:${++running}`);
    try { return await fn(); } finally { running -= 1; }
  }, () => fallback);
  // a times out connecting beside b, c and d; its retry finds the fallback.
  const timedOut = () => delay(5).then((): never => {
    throw new RetryAlone(async () => {
      started.push(`a again:${++running}`);
      fallback = true;
      running -= 1;
      return "a";
    });
  });
  const done = await Promise.all([call("a", timedOut), call("b"), call("c"), call("d"), call("e"), call("f")]);
  assert.deepEqual(done, ["a", "b", "c", "d", "e", "f"]);
  assert.deepEqual(started, ["a:1", "b:2", "c:3", "d:4", "a again:1", "e:1", "f:1"]);
});

test("while Kata stays unreachable a client retries once", async t => {
  let attempts = 0;
  t.mock.method(KataClient.prototype as unknown as { attempt: () => Promise<unknown> }, "attempt", async () => {
    attempts += 1;
    await delay(5);
    throw new KataError("daemon_unavailable", "kata timed out while connecting", true);
  });
  // Two reads of one client side by side, as the pull request links: one retry with the fallback.
  const config = parseConfig({ kataExecutable: fakeKata, kataServer: "https://kata.example" });
  const client = new KataClient(config, new KataConnections());
  const signal = new AbortController().signal;
  await Promise.all([client.list({ all: true, meta: ["work.pr_url"] }, signal).catch(() => null), client.list({ all: true, meta: ["pr.urls"] }, signal).catch(() => null)]);
  assert.equal(attempts, 3);
});

test("Ready and filtered PR reads use the configured Unix socket and request credentials", async t => {
  const dir = mkdtempSync(join(tmpdir(), "mc-http-"));
  const executable = join(dir, "kata");
  symlinkSync(fakeKata, executable);
  const socket = join(dir, "api.sock");
  const connections = new KataConnections();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    if (req.url === "/api/v1/health") return res.end('{"ok":true,"api_schema_version":"0.130.0"}');
    requests.push(req.url!);
    const short_id = req.headers.authorization === "Bearer fictional" ? "one" : "two";
    res.end(JSON.stringify({ issues: [{ short_id, qualified_id: "tools#" + short_id }], complete: true, truncated: false }));
  });
  server.listen(socket);
  await once(server, "listening");
  t.after(() => { connections.http.close(); server.close(); rmSync(dir, { recursive: true }); });
  const client = (kataAuthToken: string) => new KataClient(parseConfig({
    kataExecutable: executable, kataServer: "unix://" + socket, kataAuthToken, kataEnv: "KATA_AUTOSTART=",
  }), connections);
  assert.equal((await client("fictional").ready()).issues[0].short_id, "one");
  const list = await client("replacement").list({ all: true, status: "all", noLabels: ["skip", "idea"], meta: ["pr.urls"] });
  assert.equal(list.issues[0].short_id, "two");
  assert.deepEqual(requests, ["/api/v1/ready", "/api/v1/issues?status=&exclude_label=skip&exclude_label=idea&meta=pr.urls&sort=created&limit=1000"]);
});
