#!/usr/bin/env node
// Fake kata for tests: prints fixture JSON chosen by its arguments. Fictional data only.
import { appendFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
const env = process.env;
if (env.FAKE_KATA_LOG) appendFileSync(env.FAKE_KATA_LOG, `${JSON.stringify({ args, draft: Boolean(env.FAKE_DRAFT), godebug: env.GODEBUG ?? null })}\n`);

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
} else if (metas.includes("lane=next")) {
  print({ issues: [issue("tools#gamma", { metadata: { lane: "next" } })] });
} else if (args.includes("--all") && flag("--status") === "all") {
  if (env.FAKE_KATA_SLOW_FILE && existsSync(env.FAKE_KATA_SLOW_FILE)) await new Promise(resolve => setTimeout(resolve, 400));
  // Two pages, the lower rank last. A missing cursor on an incomplete last page marks a gap.
  if (flag("--cursor") === "page2") {
    const complete = !(env.FAKE_KATA_PARTIAL_FILE && existsSync(env.FAKE_KATA_PARTIAL_FILE));
    const parent = { qualified_id: "acme#alpha" };
    print({ complete, issues: [
      issue("acme#alpha", { metadata: { lane: "now", rank: "1000", stage: "building", appetite: "M", hill: "uphill", thread: "thr_alpha" } }),
      issue("tools#gamma", { metadata: { lane: "next", stage: "shaped", appetite: "L" } }),
      issue("acme#task1", { labels: [], parent, metadata: { attention: "help-wanted", attention_msg: "Choose the rollout date" } }),
      issue("tools#task2", { labels: [], parent, status: "closed", closed_reason: "done" }),
      issue("tools#fix", { labels: ["review-fix"], status: "closed", parent: { qualified_id: "tools#task2" } }),
      issue("tools#build", { labels: [], parent: { qualified_id: "acme#task1" }, title: "Build a prototype" }),
      ...complete ? [issue("acme#card1", { title: "Decide vendor", labels: ["decision"], parent, metadata: { attention: "needs-human", attention_msg: "Vendor A or B?" } })] : [],
      issue("ideas#one", { labels: ["idea"], metadata: { stage: "triage", decay_warned: true } }),
    ] });
  } else {
    print({ issues: [issue("acme#beta", { metadata: { lane: "now", rank: "2000", stage: "building", appetite: "S" } })], complete: false, next_cursor: "page2" });
  }
} else {
  print({ issues: [] });
}
