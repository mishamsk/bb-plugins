import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ACTOR_MISMATCH, certainlyNotWritten, isValidActor, kataFailure, KataClient, KataConnections, KataError, RetryAlone, writeArgs, type KataSettings } from "../kata.ts";

const fakeKata = fileURLToPath(new URL("./fixtures/fake-kata.mjs", import.meta.url));
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const settings = (env: Record<string, string> = {}): KataSettings => ({
  kata: { executable: fakeKata, server: "https://kata.example", authToken: null, env, timeoutMs: 20_000 },
  writeActor: "tester", attentionKey: "attention", attentionMessageKey: "attention_msg",
});

test("only the allowed kata commands run, and writes only as the write actor", async () => {
  const log = join(mkdtempSync(join(tmpdir(), "kata-task-view-")), "kata.log");
  const client = new KataClient(settings({ FAKE_KATA_LOG: log }), new KataConnections());
  const refused = [
    ["close", "acme#a1", "--done", "--json"],
    // Only the fixed closes, and only at a revision.
    writeArgs.close("acme#a1", "already-done", 7, "tester", "12345678").filter(arg => !arg.startsWith("--evidence=")),
    writeArgs.close("acme#a1", "not-doing", 7, "tester", "12345678").filter(arg => arg !== "--if-match" && arg !== "7"),
    writeArgs.close("acme#a1", "not-doing", 7, "tester", "12345678").map(arg => arg.startsWith("--message=") ? "--message=Something else" : arg),
    ["meta", "set", "acme#a1", "attention", "ok", "--as", "tester", "--json"],
    // Only a decision's answer is set, only at a revision, and never to a value that reads as a flag.
    ["meta", "set", "acme#a1", "decision.answer_id", "cmt001", "--as=tester", "--json"],
    ["meta", "set", "acme#a1", "decision.answer_id", "--x", "--if-match", "7", "--as=tester", "--json"],
    ["meta", "set", "acme#a1", "decision.round", "2", "--if-match", "7", "--as=tester", "--json"],
    ["meta", "unset", "acme#a1", "lane", "--if-match", "7", "--as", "tester", "--json"],
    ["meta", "unset", "acme#a1", "attention", "--as", "tester", "--json"],
    ["meta", "unset", "acme#a1", "attention", "--if-match", "7", "--as", "tester", "--json"],
    ["comment", "acme#a1", "--body=hi", "--idempotency-key", "bb-ktv-12345678", "--json"],
    ["comment", "acme#a1", "--body=hi", "--as", "someone", "--idempotency-key", "bb-ktv-12345678", "--json"],
    ["comment", "acme#a1", "--body", "hi", "--as", "tester", "--idempotency-key", "bb-ktv-12345678", "--json"],
    ["comment", "acme#a1", "--body=hi", "--as", "tester", "--idempotency-key", "bb-ktv-12345678", "--json"],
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
  assert.deepEqual(await client.comment("acme#a1", "--looks like a flag", "12345678"), { revision: null, actor: "tester", id: "cmt001" });
  assert.deepEqual(writeArgs.answer("acme#a1", "cmt001", 7, "tester"), ["meta", "set", "acme#a1", "decision.answer_id", "cmt001", "--if-match", "7", "--as=tester", "--json"]);
  assert.deepEqual(await client.setAnswer("acme#a1", "cmt001", 7), { revision: 8, actor: "tester" });
  const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line).args);
  assert.deepEqual(calls.at(-3), ["comment", "acme#a1", "--body=--looks like a flag", "--as=tester", "--idempotency-key", "bb-ktv-12345678", "--json"]);
});

test("a failed write counts as not written only when kata's error envelope says it never reached Kata", () => {
  const envelope = (code: number, kind: string, message: string) => JSON.stringify({ error: { code: kind, message, exit_code: code } });
  const notSent = [
    new KataError("refused", "not allowed"),
    kataFailure(5, envelope(5, "conflict", "revision mismatch")),
    kataFailure(2, envelope(2, "validation", "invalid flag")),
    kataFailure(7, envelope(7, "daemon_unavailable", "kata timed out while connecting to the daemon")),
    kataFailure(7, envelope(7, "daemon_unavailable", "selected daemon refused the connection")),
    // Regression: the envelope is the last JSON object, so a brace in a preamble does not hide it.
    kataFailure(7, `loading {profile} from config\n${envelope(7, "daemon_unavailable", "kata timed out while connecting to the daemon")}`),
    kataFailure(7, `warning: {x}\n${JSON.stringify({ error: { code: "daemon_unavailable", message: "selected daemon refused the connection", exit_code: 7 } }, null, 2)}`),
    // Regression: an envelope after a prefix on its line, and a multiline one with text after it.
    kataFailure(7, `kata: ${envelope(7, "daemon_unavailable", "kata timed out while connecting to the daemon")}`),
    kataFailure(7, `${JSON.stringify({ error: { code: "daemon_unavailable", message: "selected daemon {x} refused the connection", exit_code: 7 } }, null, 2)}\nhint: check KATA_SERVER`),
  ];
  const mayHaveLanded = [
    // Regression: plain text without kata's envelope is never proof that nothing was written.
    kataFailure(2, "invalid flag"),
    kataFailure(7, "kata: timed out while connecting to the daemon\nhint: check KATA_SERVER"),
    kataFailure(7, envelope(7, "daemon_unavailable", "timed out awaiting response headers")),
    new KataError("daemon_unavailable", "kata did not answer within 20s"),
    kataFailure(1, "internal error"),
    new KataError("failed", "kata comment printed output that is not JSON"),
    new Error("socket hang up"),
    kataFailure(7, envelope(7, "daemon_unavailable", "kata timed out while connecting to the daemon; mutation result may be unknown")),
    // Regression: classified before redaction, so a configured value such as "mutation" cannot hide the marker.
    kataFailure(7, envelope(7, "daemon_unavailable", "kata timed out while connecting to the daemon; mutation result may be unknown"), { secrets: ["mutation"] }),
    // A connect timeout in a preamble does not make a response timeout "not sent".
    kataFailure(7, `retrying after: timed out while connecting\n${envelope(7, "daemon_unavailable", "timed out awaiting response headers")}`),
  ];
  assert.deepEqual(notSent.map(certainlyNotWritten), notSent.map(() => true));
  assert.deepEqual(mayHaveLanded.map(certainlyNotWritten), mayHaveLanded.map(() => false));
});

test("a failed or refused retry keeps the first try's outcome", async () => {
  // Regression: the first try's plain-text connect diagnostic is no proof that nothing was sent,
  // so a retry the scope check refuses leaves the comment unknown, not "not written".
  let launches = 0;
  const client = new KataClient(settings({ FAKE_KATA_PLAIN_CONNECT: "1" }), new KataConnections(), {
    // Each try checks twice: before kata status, and again right before the write spawns.
    beforeLaunch: () => { if (++launches > 2) throw new KataError("refused", "the settings changed during the write"); },
  });
  const error = await client.comment("acme#a1", "Friday", "12345678").catch((caught: unknown) => caught);
  assert.ok(error instanceof KataError);
  assert.deepEqual([launches, error.kind, error.connect, certainlyNotWritten(error)], [3, "daemon_unavailable", "timeout", false]);

  // Regression: a retry that runs and fails with Kata's answer leaves the first try unknown too.
  const retried = await new KataClient(settings({ FAKE_KATA_PLAIN_CONNECT: "1" }), new KataConnections()).comment("acme#a1", "Friday", "12345678").catch((caught: unknown) => caught);
  assert.ok(retried instanceof KataError);
  assert.deepEqual([retried.connect, certainlyNotWritten(retried)], ["timeout", false]);
});

test("a retry stopped by the token's identity reports that, not the first connect timeout", async () => {
  const error = await new KataClient(settings({ FAKE_KATA_STATUS_CONNECT: "1" }), new KataConnections()).comment("acme#a1", "Friday", "12345678").catch((caught: unknown) => caught);
  assert.ok(error instanceof KataError);
  assert.deepEqual([error.code, error.message, certainlyNotWritten(error)], [ACTOR_MISMATCH, "the Kata token now acts as carol, not as tester as shown", true]);
});

test("actors follow Kata's rule: anything but blank or bootstrap in any case", () => {
  assert.deepEqual(["Alice Smith", "-alice", "tester"].map(isValidActor), [true, true, true]);
  assert.deepEqual(["", " alice", "Bootstrap", "BOOTſTRAP"].map(isValidActor), [false, false, false, false]);
});

test("the plugin's own errors are never withheld, but every configured secret in them is redacted", async () => {
  // Regression: a 3-character kataEnv value, and kataAuthToken even when kataEnv overrides it.
  const base = settings({ FAKE_KATA_SECRET: "q7z", KATA_AUTH_TOKEN: "env-token" });
  const kata = { ...base.kata, authToken: "cfg-token", executable: "/nonexistent/q7z/cfg-token/env-token/kata" };
  const client = new KataClient({ ...base, kata }, new KataConnections());
  const error = await client.run(["show", "acme#a1", "--json"]).catch((caught: unknown) => caught);
  assert.ok(error instanceof KataError && error.kind === "executable_missing");
  assert.equal(error.message, 'kata was not found at "/nonexistent/[redacted]/[redacted]/[redacted]/kata". Set kataExecutable to its absolute path.');
});

test("kata diagnostics from a write never keep any part of an inherited token", async () => {
  assert.equal(kataFailure(1, "Authorization: Bearer fictional").message, "kata command failed (credential withheld)");
  assert.equal(kataFailure(1, "invalid bearer token").message, "invalid bearer token");
  assert.equal(kataFailure(7, "Authorization: Bearer fictional\ntimed out while connecting, mutation result may be unknown").message,
    "kata command failed (timed out while connecting; mutation result may be unknown) (credential withheld)");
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

test("reads run four at once; a call that runs alone waits for them and holds the ones after it", async () => {
  const connections = new KataConnections();
  let running = 0;
  const started: string[] = [];
  const call = (name: string, alone = false) => connections.schedule(async () => {
    started.push(`${name}:${++running}`);
    await delay(20);
    running -= 1;
    return name;
  }, () => alone);
  const done = await Promise.all([call("a"), call("b"), call("c"), call("d"), call("e"), call("write", true), call("f")]);
  assert.deepEqual(done, ["a", "b", "c", "d", "e", "write", "f"]);
  assert.deepEqual(started, ["a:1", "b:2", "c:3", "d:4", "e:4", "write:1", "f:1"]);
  // With Go's own resolver every call runs alone: the DNS fallback, or a GODEBUG in kataEnv.
  assert.equal(connections.runsAlone(settings()), false);
  assert.equal(connections.runsAlone(settings({ GODEBUG: "netdns=cgo" })), true);
  connections.rememberDnsFallback(settings());
  assert.equal(connections.runsAlone(settings()), true);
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
    throw new KataError("daemon_unavailable", "kata timed out while connecting", 7, "daemon_unavailable", { connect: "timeout", structured: true });
  });
  // Two reads of one client side by side, under a read's deadline: one retry with the fallback.
  const client = new KataClient(settings(), new KataConnections());
  const signal = new AbortController().signal;
  await Promise.all([client.list({ project: "acme" }, signal).catch(() => null), client.list({ project: "tools" }, signal).catch(() => null)]);
  assert.equal(attempts, 3);
});

test("HTTP reuses the socket across pages, resolves the project and checks the schema before each read", async t => {
  const dir = mkdtempSync(join(tmpdir(), "kata-http-"));
  const executable = join(dir, "kata");
  symlinkSync(fakeKata, executable);
  const connections = new KataConnections();
  const requests: string[] = [];
  let sockets = 0, version = "0.130.0";
  const server = createServer((req, res) => {
    requests.push(req.url!);
    const url = new URL(req.url!, "http://localhost");
    if (req.headers.authorization !== "Bearer test-override") return res.writeHead(401).end();
    if (url.pathname === "/api/v1/health") return res.end(JSON.stringify({ ok: true, api_schema_version: version }));
    if (url.pathname === "/api/v1/projects/resolve") return res.end('{"project":{"id":17}}');
    const more = !url.searchParams.has("cursor");
    const short_id = more ? "one" : "two";
    res.setHeader("content-encoding", "gzip");
    res.end(gzipSync(JSON.stringify({ issues: [{ short_id, qualified_id: "tools#" + short_id }], complete: !more,
      truncated: false, next_cursor: more ? "a+b=" : null })));
  });
  server.on("connection", () => sockets++);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { connections.http.close(); server.close(); rmSync(dir, { recursive: true }); });
  const config = settings({ KATA_AUTH_TOKEN: "test-override", KATA_AUTOSTART: "" });
  config.kata = { ...config.kata, executable, authToken: "test-default", server: "127.0.0.1:" + (server.address() as AddressInfo).port };
  const list = () => new KataClient(config, connections).list({ project: "tools", status: "all", labels: ["decision"], maxRows: 1001 });
  assert.deepEqual((await list()).issues.map(issue => issue.short_id), ["one", "two"]);
  assert.deepEqual(requests, [
    "/api/v1/health", "/api/v1/projects/resolve?name=tools",
    "/api/v1/projects/17/issues?status=&label=decision&sort=created&limit=1000",
    "/api/v1/health", "/api/v1/projects/resolve?name=tools",
    "/api/v1/projects/17/issues?status=&label=decision&sort=created&limit=1&cursor=a%2Bb%3D",
  ]);
  assert.equal(sockets, 1);
  version = "0.1.0";
  // The fixture CLI rejects any server except its own. A failed fallback
  // belongs to this read and cannot prevent the next client trying HTTP.
  await assert.rejects(list(), /no explicit daemon/);
  assert.equal(requests.length, 7);
  version = "0.130.0";
  assert.equal((await list()).issues.length, 2);
  config.kata.env.KATA_AUTH_TOKEN = "";
  config.kata.env.KATA_AUTH_TOKEN_FILE = join(dir, "credential");
  await assert.rejects(list(), /no explicit daemon/);
  assert.equal(requests.length, 13, "the CLI alone handles file credentials");
});

test("direct reads keep projects, Ready, audit, digest and detail fields and fall back on shape drift", async t => {
  const dir = mkdtempSync(join(tmpdir(), "kata-reads-"));
  const executable = join(dir, "kata");
  symlinkSync(fakeKata, executable);
  const connections = new KataConnections();
  const since = "2026-01-02T03:04:05Z";
  const web_url = "https://kata.example/tools/one";
  const bodies: Record<string, unknown> = {
    health: { ok: true, api_schema_version: "0.130.0" },
    projects: { projects: [{ id: 17, name: "tools" }] },
    "projects/resolve": { project: { id: 17 } },
    ready: { issues: [{ short_id: "one", qualified_id: "tools#one" }] },
    "audit/closes": { rows: [{ time: since, issue: "one", actor: "alex" }] },
    "projects/17/digest": { actors: [{ actor: "alex", issues: [{ issue_uid: "uid-one", actions: ["close"] }] }] },
    "projects/17/issues/one": { issue: { short_id: "one" }, web_url, comments: [{ body: "Done" }], links: [] },
  };
  let stall = false;
  const server = createServer((req, res) => {
    if (stall) return;
    const url = new URL(req.url!, "http://localhost");
    res.end(JSON.stringify(bodies[url.pathname.slice("/api/v1/".length)] ?? {}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { connections.http.close(); server.close(); rmSync(dir, { recursive: true }); });
  const config = settings({ KATA_AUTOSTART: "" });
  config.kata = { ...config.kata, executable, authToken: "fictional", server: "http://127.0.0.1:" + (server.address() as AddressInfo).port };
  const client = () => new KataClient(config, connections);
  const kata = client();
  assert.deepEqual(await kata.projects(), [{ id: 17, name: "tools" }]);
  assert.equal((await kata.ready()).issues[0].qualified_id, "tools#one");
  assert.equal((await kata.closes("tools", since))[0].actor, "alex");
  assert.deepEqual((await kata.digest(17, 7)).actors[0].issues[0].actions, ["close"]);
  const show = await kata.show("tools#one");
  assert.deepEqual([show.issue.web_url, show.linksRead, show.comments[0].body], [web_url, true, "Done"]);

  // The fake CLI's error proves it handled each incompatible response.
  bodies["projects/17/issues/one"] = { issue: { short_id: "one" }, comments: [] };
  bodies.ready = { issues: [{ unexpected: true }] };
  await assert.rejects(client().show("tools#one"), /no explicit daemon/);
  await assert.rejects(client().ready(), /no explicit daemon/);

  // A silent keep-alive socket must leave time for the CLI to report its
  // own connect timeout and for the exclusive DNS retry to succeed.
  stall = true;
  config.kata.timeoutMs = 5000;
  config.kata.env.FAKE_KATA_HTTP_RETRY = "1";
  assert.deepEqual((await client().ready()).issues, []);
  assert.ok(connections.usesDnsFallback(config));
});
