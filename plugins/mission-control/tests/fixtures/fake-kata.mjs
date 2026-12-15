#!/usr/bin/env node
// Fake kata for tests: prints fixture JSON chosen by its arguments. Fictional data only.
import { appendFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
const env = process.env;
if (env.FAKE_KATA_LOG) appendFileSync(env.FAKE_KATA_LOG, `${JSON.stringify({ args, godebug: env.GODEBUG ?? null })}\n`);

const fail = message => {
  process.stderr.write(JSON.stringify({ error: { kind: "daemon_unavailable", code: "daemon_unavailable", message, exit_code: 7 } }));
  process.exit(7);
};
// A diagnostic long enough that cutting it to size would keep part of the inherited token.
if (env.FAKE_KATA_LEAK) {
  process.stderr.write(`${"x".repeat(385)} token=${env.KATA_AUTH_TOKEN}\n`);
  process.exit(1);
}
// A response timeout after a preamble that mentions a connect timeout (and the token).
if (env.FAKE_KATA_PREAMBLE) {
  process.stderr.write(`warning: an earlier try timed out while connecting token=${env.KATA_AUTH_TOKEN}\n`);
  fail("timed out awaiting response headers");
}
if (env.KATA_SERVER !== "https://kata.example" || env.KATA_DAEMON) fail("no explicit daemon");
if (env.FAKE_KATA_DOWN_FILE && existsSync(env.FAKE_KATA_DOWN_FILE)) fail("selected daemon refused the connection");
// FAKE_KATA_DNS=plain prints the timeout as plain text with a help line after it, and exits 7.
if (env.FAKE_KATA_DNS === "plain" && !(env.GODEBUG ?? "").includes("netdns=go")) {
  process.stderr.write("kata: selected daemon timed out while connecting\nhint: check KATA_SERVER\n");
  process.exit(7);
}
// FAKE_KATA_DNS=leak also prints the token, as a diagnostic that must be withheld.
if (env.FAKE_KATA_DNS && !(env.GODEBUG ?? "").includes("netdns=go")) fail(`selected daemon timed out while connecting${env.FAKE_KATA_DNS === "leak" ? ` token=${env.KATA_AUTH_TOKEN}` : ""}`);

const issue = (ref, fields = {}) => ({
  qualified_id: ref, short_id: ref.split("#")[1], title: `Initiative ${ref.split("#")[1]}`, status: "open",
  labels: ["initiative"], metadata: {}, updated_at: "2026-01-02T03:04:05Z", web_url: `https://kata.example/${ref}`, ...fields,
});
const print = value => process.stdout.write(JSON.stringify({ kata_api_version: 1, complete: true, truncated: false, ...value }));
const flag = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : null; };
const metas = args.flatMap((arg, index) => arg === "--meta" ? [args[index + 1]] : []);

if (args[0] === "ready") {
  if (env.FAKE_READY === "error") fail("Ready unavailable");
  print({ complete: env.FAKE_READY !== "partial", issues: env.FAKE_READY === "empty" ? [] : [
    issue("tools#build", { title: "Build a prototype", labels: [], parent: { qualified_id: "acme#task1" }, metadata: { thread: "thr_deep" } }),
  ] });
} else if (args[0] === "show") {
  const ref = args[1];
  const links = ref === "acme#alpha"
    ? [{ type: "parent", from: { qualified_id: "acme#task1", status: "open" }, to: { qualified_id: ref, status: "open" } },
      { type: "parent", from: { qualified_id: "tools#task2", status: "closed" }, to: { qualified_id: ref, status: "open" } }]
    : [];
  // Like kata: the subject has no qualified_id or web_url; web_url is top level.
  const { qualified_id, web_url, ...subject } = issue(ref);
  print({ web_url, issue: { uid: "01J0000000", ...subject }, links, children: [], comments: [], labels: [] });
} else if (env.FAKE_PR_INVALID && existsSync(env.FAKE_PR_INVALID) && metas.some(key => ["work.pr_url", "pr.urls"].includes(key))) {
  print({ issues: metas.includes("pr.urls") ? [issue("tools#bad", { metadata: { "pr.urls": "invalid" } })] : [] });
} else if (metas.includes("work.pr_url")) {
  print({ issues: [issue("tools#fix", { status: "closed", parent: { qualified_id: "tools#task2" },
    metadata: { "work.pr_url": "https://github.com/Example/Widget/pull/1" } })] });
} else if (metas.includes("pr.urls")) {
  print({ issues: [
    issue("tools#fix", { status: "closed", parent: { qualified_id: "tools#task2" },
      metadata: { "pr.urls": ["https://github.com/example/widget/pull/1/", "https://github.com/example/widget/pull/2"] } }),
    issue("tools#other", { metadata: { "pr.urls": ["https://github.com/example/widget/pull/1"] } }),
  ] });
} else if (metas.includes("lane=now")) {
  // A slow Now list lets a test change settings while a read is running.
  if (env.FAKE_KATA_SLOW_FILE && existsSync(env.FAKE_KATA_SLOW_FILE)) await new Promise(resolve => setTimeout(resolve, 400));
  // Two pages, the lower rank last, so ranking only works when every page was read.
  if (flag("--cursor") === "page2") {
    // The last page can say it is incomplete without giving a cursor.
    const complete = !(env.FAKE_KATA_PARTIAL_FILE && existsSync(env.FAKE_KATA_PARTIAL_FILE));
    print({ issues: [issue("acme#alpha", { metadata: { lane: "now", rank: "1000", stage: "building", appetite: "M", hill: "uphill", thread: "thr_alpha" } })], complete });
  } else {
    print({ issues: [issue("acme#beta", { metadata: { lane: "now", rank: "2000", stage: "building", appetite: "S", thread: env.FAKE_SHARED ? "thr_alpha" : undefined } })], complete: false, next_cursor: "page2" });
  }
} else if (metas.includes("lane=next")) {
  print({ issues: [issue("acme#gamma", { metadata: { lane: "next", stage: "shaped", appetite: "L" } })] });
} else if (metas.includes("attention=needs-human")) {
  print({ issues: [issue("acme#request", { labels: [], parent: { qualified_id: "acme#alpha" }, metadata: { attention: "needs-human" } })] });
} else if (metas.includes("attention=help-wanted")) {
  print({ issues: [
    issue("acme#task1", { labels: [], parent: { qualified_id: "acme#alpha" }, metadata: { attention: "help-wanted", attention_msg: "Choose the rollout date" } }),
    issue("acme#card1", { title: "Decide: vendor", labels: ["decision"], parent: { qualified_id: "acme#alpha" }, metadata: { attention: "help-wanted", attention_msg: "Vendor A or B?", "decision.links": JSON.stringify([{ kind: "thread", threadId: "thr_linked" }]) } }),
  ] });
} else if (metas.includes("stage=triage")) {
  print({ issues: [], total: 3 });
} else if (metas.includes("decay_warned")) {
  print({ issues: [], total: 1 });
} else {
  print({ issues: [] });
}
