#!/usr/bin/env node
// Fake kata for tests: prints fixture JSON chosen by its arguments. Fictional data only.
// Projects: acme (1), tools (2), plans (3, holds most initiatives), and extra (4) with the new-project file. Writes change a state file.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const env = process.env;
if (env.FAKE_KATA_LOG) appendFileSync(env.FAKE_KATA_LOG, `${JSON.stringify({ args, godebug: env.GODEBUG ?? null })}\n`);

const fail = (code, kind, message) => {
  process.stderr.write(JSON.stringify({ error: { kind, code: kind, message, exit_code: code } }));
  process.exit(code);
};
// A diagnostic long enough that cutting it to size would keep part of the inherited token. The
// status check before a write still passes, so the write's own diagnostic is what is tested.
if (env.FAKE_KATA_LEAK && args[0] !== "status") {
  process.stderr.write(`${"x".repeat(385)} token=${env.KATA_AUTH_TOKEN}\n`);
  process.exit(1);
}
if (env.FAKE_KATA_HTTP_RETRY && args[0] === "ready") {
  if (env.KATA_HTTP_TIMEOUT === "1s") fail(7, "daemon_unavailable", "timed out while connecting");
  if (env.KATA_HTTP_TIMEOUT === "2s" && env.GODEBUG?.includes("netdns=go")) {
    process.stdout.write('{"kata_api_version":1,"issues":[]}');
    process.exit(0);
  }
}
if (env.KATA_SERVER !== "https://kata.example" || env.KATA_DAEMON) fail(7, "daemon_unavailable", "no explicit daemon");
if (env.FAKE_KATA_DOWN_FILE && existsSync(env.FAKE_KATA_DOWN_FILE)) fail(7, "daemon_unavailable", "selected daemon refused the connection");
/** Wait while `file` exists (at most 10s). */
const hold = file => {
  const until = Date.now() + 10_000;
  while (file && existsSync(file) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
};
// With the slow file, `ready` holds kata's queue until the file is removed.
if (args[0] === "ready") hold(env.FAKE_KATA_SLOW_FILE);
// With the ready-down file, `ready` finds Kata unavailable at once while the project list answers
// 300 ms late, so the failure lands while a view's other reads go on.
const readyDown = env.FAKE_KATA_READY_DOWN_FILE && existsSync(env.FAKE_KATA_READY_DOWN_FILE);
if (readyDown && args[0] === "ready") fail(7, "daemon_unavailable", "selected daemon refused the connection");
if (readyDown && args[0] === "projects") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
// With the connect file, a comment without the DNS fallback waits for the hold file, then times
// out while connecting (nothing sent), so the client retries with the fallback.
if (args[0] === "comment" && env.FAKE_KATA_CONNECT_FILE && existsSync(env.FAKE_KATA_CONNECT_FILE) && !(env.GODEBUG ?? "").includes("netdns=go")) {
  hold(env.FAKE_KATA_HOLD_FILE);
  fail(7, "daemon_unavailable", "kata timed out while connecting to the daemon");
}

// With plain-connect, a comment without the DNS fallback prints a plain-text connect diagnostic
// with no envelope: kata's own wording, but not proof that nothing was sent.
// Its retry with the fallback gets a validation error, which says nothing about the first try.
if (args[0] === "comment" && env.FAKE_KATA_PLAIN_CONNECT) {
  if ((env.GODEBUG ?? "").includes("netdns=go")) fail(3, "validation", "rejected on retry");
  process.stderr.write("kata: timed out while connecting to the daemon\n");
  process.exit(7);
}

const now = Date.now();
const daysAgo = days => new Date(now - days * 86_400_000).toISOString();
const issue = (ref, fields = {}) => {
  const [project, short] = ref.split("#");
  return {
    qualified_id: ref, short_id: short, uid: `uid-${short}`, project_name: project, project_id: { acme: 1, tools: 2, plans: 3, extra: 4 }[project],
    title: `Task ${short}`, status: "open", owner: null, priority: null, labels: [], metadata: {}, revision: 3,
    created_at: daysAgo(20), updated_at: daysAgo(1), web_url: `https://kata.example/${ref}`, ...fields,
  };
};
/** The token's identity, reread on every run like KATA_AUTH_TOKEN_FILE; null when it has none. */
function tokenActor() {
  if (env.FAKE_KATA_TOKEN_FILE && existsSync(env.FAKE_KATA_TOKEN_FILE)) return readFileSync(env.FAKE_KATA_TOKEN_FILE, "utf8");
  return env.FAKE_KATA_TOKEN_ACTOR ?? null;
}
/**
 * Who Kata records a write as: like Kata, a token's identity wins over --as. With the author file,
 * the token's identity changed on the Kata side after the plugin asked.
 */
const recordedActor = () => (env.FAKE_KATA_AUTHOR_FILE && existsSync(env.FAKE_KATA_AUTHOR_FILE) ? readFileSync(env.FAKE_KATA_AUTHOR_FILE, "utf8") : null)
  || tokenActor() || args.find(arg => arg.startsWith("--as="))?.slice("--as=".length);
const print = value => process.stdout.write(JSON.stringify({ kata_api_version: 1, ...value }));
const flag = name => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : null; };

// The attention state of acme#a1, which the writes change.
const statePath = env.FAKE_KATA_STATE;
const readState = () => statePath && existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, "utf8"))
  : { revision: 7, metadata: { attention: "needs-human", attention_msg: "Pick the rollout date" } };
const writeState = state => { if (statePath) writeFileSync(statePath, JSON.stringify(state)); };

// The refs closed so far.
const closesPath = statePath ? `${statePath}.closes` : null;
const readCloses = () => closesPath && existsSync(closesPath) ? JSON.parse(readFileSync(closesPath, "utf8")) : [];

// Decision cards live in plans (which the tests exclude), and one stands alone in tools. plans#d1's
// state is in its own file, which meta unset, comments and show on d1 use.
const decisionPath = env.FAKE_KATA_DECISION_STATE;
const isCard = ref => ref === "plans#d1";
const readDecision = () => decisionPath && existsSync(decisionPath) ? JSON.parse(readFileSync(decisionPath, "utf8")) : {
  revision: 4,
  author: "thr_request1",
  metadata: {
    "bb.thread": "thr_request1", attention: "needs-human", attention_msg: "Approve the lean plan (B)?", someday: "true", "decision.round": "1", "decision.recommendation": "B",
    "decision.options": JSON.stringify([{ key: "A", label: "Keep it as is" }, { key: "B", label: "Lean plan" }, { key: "C", label: "Full plan" }]),
    "decision.links": JSON.stringify([
      { label: "Coordinator", kind: "thread", threadId: "thr_coord1" },
      { label: "Research", kind: "thread-storage", threadId: "thr_coord1", path: "reports/plan.html" },
      { label: "Report file", kind: "file", path: "/work/repo/report.md" },
      { label: "Spec", kind: "url", href: "https://docs.example/spec" },
      { label: "Workspace file", kind: "workspace", environmentId: "env_1", path: "a.md" },
      { label: "Bad thread", kind: "thread", threadId: "not a thread" },
    ]),
  },
};
const writeDecision = state => { if (decisionPath) writeFileSync(decisionPath, JSON.stringify(state)); };
const stateFor = ref => isCard(ref) ? readDecision() : readState();
const saveFor = (ref, state) => isCard(ref) ? writeDecision(state) : writeState(state);

// Initiatives in two projects. tools#i1 shares plans#one's lead, ranks first in Now, and has a
// child Kata counts but no read returns.
const initiatives = [
  issue("plans#one", { title: "Faster onboarding", labels: ["initiative"], priority: 1, metadata: { lane: "now", thread: "thr_one", stage: "build", target: "app", "plan.site": "https://example.com/onboarding" }, child_counts: { open: 4, total: 6 } }),
  issue("plans#two", { title: "Billing cleanup", labels: ["initiative"], metadata: { lane: "next" }, child_counts: { open: 1, total: 1 } }),
  issue("tools#i1", { title: "Ship the plugin", labels: ["initiative"], metadata: { lane: "now", rank: "0", thread: "thr_one", "plan.site": "https://example.com/plugin" }, child_counts: { open: 0, total: 1 } }),
];
const decisionCards = () => {
  const card = readDecision();
  return [
    // The creator Kata recorded: the requesting thread by default, a legacy actor once the state is replaced.
    issue("plans#d1", { uid: card.uid ?? "uid-d1", author: card.author ?? "cos", title: "Decide: lean plan?", owner: "cos", labels: ["decision"], parent: { qualified_id: "plans#one", status: "open" }, metadata: card.metadata, revision: card.revision, priority: 1 }),
    // Answered: the reply is recorded, the flag cleared, and the creator has yet to handle it.
    issue("plans#d2", { title: "Decide: billing provider", owner: "cos", labels: ["decision"], parent: { qualified_id: "plans#two", status: "open" }, metadata: { someday: "true", thread: "thr_billing", "decision.round": "2", "decision.answer_id": "c:fix001" } }),
    issue("plans#d3", { title: "Decide: region", owner: "cos", labels: ["decision"], parent: { qualified_id: "plans#one", status: "open" }, metadata: { attention: "stuck", attention_msg: "Which region?", "decision.options": "[not json", "decision.round": "x" } }),
    // A card hidden by an excluded label, and a plain plans item that is no card.
    issue("plans#d9", { title: "Scratch card", labels: ["decision", "scratch"], metadata: { attention: "needs-human" } }),
    // A decision in another project with no initiative.
    issue("tools#d8", { title: "Decide: lint rule", labels: ["decision"], metadata: { attention: "needs-human", attention_msg: "Which lint rule?" } }),
  ];
};
const open = () => {
  const state = readState();
  return [
    ...decisionCards(),
    ...initiatives,
    issue("acme#a1", { title: "Choose the rollout date", owner: "ana", priority: 1, labels: ["backend", "ops", "q3"], parent: { qualified_id: "plans#one", status: "open" }, metadata: state.metadata, revision: state.revision, child_counts: { open: 1, total: 1 } }),
    issue("acme#a2", { title: "Write the migration", priority: 2, parent: { qualified_id: "acme#a1", status: "open" }, blocked_by: [{ qualified_id: "tools#t1", status: "open" }], metadata: { thread: "thr_dev" }, updated_at: daysAgo(2) }),
    issue("acme#a3", { title: "Someday idea", metadata: { someday: true } }),
    issue("acme#a4", { title: "Tidy the docs", priority: 3, blocked_by: [{ qualified_id: "acme#a9", status: "closed" }], updated_at: daysAgo(3) }),
    issue("tools#t1", { title: "Ship the CLI flag", owner: "bo", priority: 0, parent: { qualified_id: "plans#one", status: "open" } }),
    issue("tools#t2", { title: "Scratch work", labels: ["scratch"] }),
  ].filter(item => !readCloses().includes(item.qualified_id));
};

/** By initiative reads every issue of a project, open and closed. */
const everything = project => [
  ...open(), ...decisionClosed(),
  ...project === "acme" ? closedIn().slice(0, 2) : [],
  issue("tools#late", { title: "Late close", status: "closed", closed_reason: "done", closed_at: daysAgo(0.5), updated_at: daysAgo(0.5), parent: { qualified_id: "plans#one", status: "open" } }),
].filter(item => item.qualified_id.startsWith(`${project}#`));
const decisionClosed = () => [
  issue("plans#d4", { title: "Decide: name", status: "closed", labels: ["decision"], closed_reason: "done", closed_at: daysAgo(1), updated_at: daysAgo(1) }),
  issue("plans#d5", { title: "Decide: old", status: "closed", labels: ["decision"], closed_reason: "done", closed_at: daysAgo(40), updated_at: daysAgo(40) }),
];
const closedIn = () => [
  issue("acme#c1", { title: "Add the flag", status: "closed", closed_reason: "done", closed_at: daysAgo(2), updated_at: daysAgo(2), parent: { qualified_id: "plans#one", status: "open" } }),
  issue("acme#c0", { title: "Old work", status: "closed", closed_reason: "done", closed_at: daysAgo(40), updated_at: daysAgo(40) }),
  // No close time on the item: c2 is dated by its close event, c3 by nothing.
  issue("acme#c2", { title: "Dropped idea", status: "closed", updated_at: daysAgo(1) }),
  issue("acme#c3", { title: "Undated close", status: "closed", updated_at: daysAgo(1) }),
  // A close time that does not parse proves nothing, even on an item last updated long ago.
  issue("acme#c4", { title: "Garbled close", status: "closed", closed_at: "not a time", updated_at: daysAgo(40) }),
];
const words = args.slice(0, 2).join(" ");
/**
 * With the recent-mode file: "audit-fail" fails the close log, "no-links" drops show's links for
 * tools#late. Either way, the closes that make Recent incomplete by themselves are left out.
 */
const recentMode = env.FAKE_KATA_RECENT_MODE_FILE && existsSync(env.FAKE_KATA_RECENT_MODE_FILE) ? readFileSync(env.FAKE_KATA_RECENT_MODE_FILE, "utf8") : null;
if (words === "projects list") {
  if (env.FAKE_KATA_PROJECTS_FAIL_FILE && existsSync(env.FAKE_KATA_PROJECTS_FAIL_FILE)) fail(1, "internal", "project list failed");
  const extra = env.FAKE_KATA_NEW_PROJECT_FILE && existsSync(env.FAKE_KATA_NEW_PROJECT_FILE) ? [{ id: 4, name: "extra" }] : [];
  print({ projects: [{ id: 1, name: "acme" }, { id: 2, name: "tools" }, { id: 3, name: "plans" }, ...extra] });
} else if (words === "audit closes") {
  // With the listed file, tools#late closes while tools' closed list is read: its close event is
  // logged only once that list was read, so a close log read before the list misses it.
  const lateLogged = () => {
    if (!env.FAKE_KATA_LISTED_FILE) return true;
    if (!existsSync(env.FAKE_KATA_LISTED_FILE)) return false;
    rmSync(env.FAKE_KATA_LISTED_FILE);
    return true;
  };
  if (recentMode === "audit-fail") fail(1, "internal", "audit query failed");
  const rows = flag("--project") === "acme"
    ? [{ time: daysAgo(2), actor: "ana", issue: "c1", reason: "done", message: "Shipped behind a flag.", evidence_types: ["commit", "test"], event_id: 9 },
      { time: daysAgo(3), actor: "bo", issue: "c2", reason: "wontfix", message: null, evidence_types: [], event_id: 8 }]
    // late closed while the closed list was read, behind kata's cursor, so no page has it; gone
    // was deleted since, one more without even an id; broken cannot be read. imp is on a page already.
    : flag("--project") === "tools"
      ? [...lateLogged() ? [{ time: daysAgo(0.5), actor: "bo", issue: "late", reason: "done", message: null, evidence_types: [], event_id: 12 }] : [],
        { time: daysAgo(1), actor: "bo", issue: "imp", reason: "done", message: null, evidence_types: [], event_id: 11 },
        { time: daysAgo(2), actor: "bo", issue: "gone", reason: "done", message: null, evidence_types: [], event_id: 10 },
        { time: daysAgo(2), actor: "bo", issue: "", reason: "done", message: null, evidence_types: [], event_id: 7 },
        { time: daysAgo(3), actor: "bo", issue: "broken", reason: "done", message: null, evidence_types: [], event_id: 6 }].slice(0, recentMode ? 4 : undefined)
      : [];
  print({ rows });
} else if (args[0] === "status") {
  // With the status-hold file, status answers only once the file is gone.
  hold(env.FAKE_KATA_STATUS_HOLD_FILE);
  // With status-connect, status times out connecting; its retry with the fallback reports carol's token.
  if (env.FAKE_KATA_STATUS_CONNECT && !(env.GODEBUG ?? "").includes("netdns=go")) fail(7, "daemon_unavailable", "kata timed out while connecting to the daemon");
  if (env.FAKE_KATA_STATUS_CONNECT) { print({ issue: args[1], actor: "carol", actor_source: "daemon", auth: "db_token" }); process.exit(0); }
  // Like Kata's status: a token with an identity is reported with source "daemon".
  // An empty token actor is a daemon identity reported without its actor.
  const token = tokenActor();
  print({ issue: args[1], ...token === null ? { actor: "local-user", actor_source: "env", auth: "none" } : { ...token ? { actor: token } : {}, actor_source: "daemon", auth: "db_token" } });
} else if (words === "meta get") {
  const state = stateFor(args[2]);
  print({ ref: args[2], revision: state.revision, metadata: state.metadata });
} else if (words === "meta unset") {
  // With the unset hold file, an unset waits until it is removed (the test changes settings meanwhile).
  hold(env.FAKE_KATA_UNSET_HOLD_FILE);
  const state = stateFor(args[2]);
  const key = args[3];
  // With the unset fail file, clearing the key it names fails as a conflict.
  if (env.FAKE_KATA_UNSET_FAIL_FILE && existsSync(env.FAKE_KATA_UNSET_FAIL_FILE) && readFileSync(env.FAKE_KATA_UNSET_FAIL_FILE, "utf8") === key) {
    fail(5, "conflict", `revision mismatch on ${args[2]}`);
  }
  const ifValue = args.find(arg => arg.startsWith("--if-value="))?.slice("--if-value=".length);
  if ((env.FAKE_KATA_CONFLICT_FILE && existsSync(env.FAKE_KATA_CONFLICT_FILE)) || Number(flag("--if-match")) !== state.revision
    || (ifValue !== undefined && state.metadata[key] !== ifValue)) {
    fail(5, "conflict", `revision mismatch on ${args[2]}`);
  }
  delete state.metadata[key];
  state.revision += 1;
  saveFor(args[2], state);
  // The write lands, but the answer is lost on the way back.
  if (env.FAKE_KATA_LOST_FILE && existsSync(env.FAKE_KATA_LOST_FILE)
    && ["", key].includes(readFileSync(env.FAKE_KATA_LOST_FILE, "utf8"))) fail(7, "daemon_unavailable", "timed out awaiting response headers");
  // kata's wording when a connect-phase timeout may still have delivered the mutation.
  if (env.FAKE_KATA_MAYBE_FILE && existsSync(env.FAKE_KATA_MAYBE_FILE)) fail(7, "daemon_unavailable", "kata timed out while connecting to the daemon; mutation result may be unknown");
  print({ issue: { revision: state.revision }, event: { actor: recordedActor() }, changed: true });
} else if (words === "meta set") {
  // Only a decision's answer is set: at the revision given, which it bumps. With the set fail file, it conflicts.
  const state = stateFor(args[2]);
  if ((env.FAKE_KATA_SET_FAIL_FILE && existsSync(env.FAKE_KATA_SET_FAIL_FILE)) || Number(flag("--if-match")) !== state.revision) fail(5, "conflict", `revision mismatch on ${args[2]}`);
  state.metadata[args[3]] = args[4];
  state.revision += 1;
  saveFor(args[2], state);
  // With the set-author file, Kata records the answer as that actor.
  const setAuthor = env.FAKE_KATA_SET_AUTHOR_FILE && existsSync(env.FAKE_KATA_SET_AUTHOR_FILE) ? readFileSync(env.FAKE_KATA_SET_AUTHOR_FILE, "utf8") : null;
  print({ issue: { revision: state.revision }, event: { actor: setAuthor ?? recordedActor() }, changed: true });
} else if (args[0] === "close") {
  // Like Kata, a stale revision exits 6 and an issue with open children is refused with exit 5.
  const closed = readCloses();
  const target = open().find(item => item.qualified_id === args[1]);
  if (Number(flag("--if-match")) !== target.revision) fail(6, "revision_conflict", `issue revision is ${target.revision}`);
  if (target.child_counts?.open) fail(5, "parent_has_open_children", `refusing — issue has ${target.child_counts.open} open children`);
  writeFileSync(closesPath, JSON.stringify([...closed, args[1]]));
  print({ issue: { revision: target.revision + 1, status: "closed" }, event: { actor: recordedActor() }, changed: true });
} else if (args[0] === "comment") {
  // Indistinguishable to the caller from a lost response after commit.
  if (env.FAKE_KATA_COMMENT_LOST_FILE && existsSync(env.FAKE_KATA_COMMENT_LOST_FILE)
    && readFileSync(env.FAKE_KATA_COMMENT_LOST_FILE, "utf8") === "before") {
    fail(7, "daemon_unavailable", "timed out awaiting response headers");
  }
  // Like Kata, a comment leaves the issue's revision as it was. With the race file, another
  // writer replaces the attention message (and so bumps the revision) while the comment posts.
  if (env.FAKE_KATA_RACE_FILE && existsSync(env.FAKE_KATA_RACE_FILE)) {
    const state = readState();
    state.metadata.attention_msg = readFileSync(env.FAKE_KATA_RACE_FILE, "utf8");
    state.revision += 1;
    writeState(state);
  }
  // Kata keeps a receipt per idempotency key: the same body returns the original comment, a
  // different body is refused.
  const key = flag("--idempotency-key");
  const body = args.find(arg => arg.startsWith("--body="))?.slice("--body=".length);
  const state = readState();
  const receipts = state.receipts ?? {};
  if (key in receipts && receipts[key].body !== body) fail(5, "idempotency_mismatch", "idempotency key was used with a different request");
  // A replay under the same key returns the original comment and its UID.
  const uid = receipts[key]?.uid ?? `cmt${String(Object.keys(receipts).length + 1).padStart(3, "0")}`;
  writeState({ ...state, receipts: { ...receipts, [key]: { body, uid } } });
  // A decision card keeps its comments, so show lists an answer posted earlier (once per key).
  if (isCard(args[1]) && !(key in receipts)) {
    const card = readDecision();
    writeDecision({ ...card, comments: [...card.comments ?? [], { uid, author: recordedActor() ?? "tester", body, created_at: new Date().toISOString() }] });
  }
  // With the comment-lost file, the comment lands but kata's answer never arrives.
  if (env.FAKE_KATA_COMMENT_LOST_FILE && existsSync(env.FAKE_KATA_COMMENT_LOST_FILE)) fail(7, "daemon_unavailable", "timed out awaiting response headers");
  print({ comment: { uid, author: recordedActor() }, event: { actor: recordedActor() }, changed: true });
  // With the swap file, the token file is replaced right after the comment posts.
  if (env.FAKE_KATA_SWAP_FILE && existsSync(env.FAKE_KATA_SWAP_FILE)) {
    writeFileSync(env.FAKE_KATA_TOKEN_FILE, readFileSync(env.FAKE_KATA_SWAP_FILE, "utf8"));
    rmSync(env.FAKE_KATA_SWAP_FILE);
  }
} else if (args[0] === "show" && args[1] === "tools#gone") {
  fail(4, "not_found", "issue not found");
} else if (args[0] === "show" && args[1] === "tools#broken") {
  fail(1, "internal", "show query failed");
} else if (args[0] === "show" && args[1] === "tools#late") {
  const { qualified_id, web_url, ...subject } = issue("tools#late", { title: "Late close", status: "closed", closed_reason: "done", closed_at: daysAgo(0.5), updated_at: daysAgo(0.5) });
  const links = [{ type: "parent", from: { qualified_id: "tools#late", status: "closed" }, to: { qualified_id: "plans#one", status: "open" } }];
  print({ web_url, issue: subject, ...recentMode === "no-links" ? {} : { links }, children: [], comments: [] });
} else if (args[0] === "show" && args[1] === "tools#d1") {
  // Another project's card with plans#d1's short ID.
  const { qualified_id, web_url, ...subject } = issue("tools#d1", { uid: "uid-tools-d1", title: "Decide: lint config", labels: ["decision"], metadata: { attention: "needs-human", attention_msg: "Which lint config?" } });
  print({ web_url, issue: subject, links: [], children: [], comments: [] });
} else if (args[0] === "show") {
  const ref = args[1];
  const base = open().find(item => item.qualified_id === ref) ?? decisionClosed().find(item => item.qualified_id === ref);
  // A decision-like ref no list has is not in Kata.
  if (!base && /#d\d+$/.test(ref)) fail(4, "not_found", "issue not found");
  const { qualified_id, web_url, parent, blocked_by, ...subject } = base ?? issue(ref);
  const links = ref === "acme#a1"
    ? [{ type: "parent", from: { qualified_id: ref, status: "open" }, to: { qualified_id: "plans#one", status: "open" } },
      { type: "parent", from: { qualified_id: "acme#a2", status: "open" }, to: { qualified_id: ref, status: "open" } }]
    : [];
  const card = isCard(ref) ? readDecision() : null;
  // With the foreign file, Kata answers the ref with an issue of another project (tools).
  const foreign = env.FAKE_KATA_FOREIGN_FILE && existsSync(env.FAKE_KATA_FOREIGN_FILE) ? { project_id: 2 } : {};
  print({
    web_url, issue: { ...subject, ...foreign, ...readCloses().includes(ref) ? { status: "closed", closed_reason: "done" } : {}, body: "Decide **when** to roll out." }, links, children: [],
    comments: [{ uid: "cmt-friday", author: "bo", body: "Friday works for me.", created_at: daysAgo(1) }, ...card?.comments ?? []],
    ...card?.truncated ? { comments_truncated: true } : {},
  });
} else if (args[0] === "digest") {
  if (env.FAKE_KATA_STATE) hold(env.FAKE_KATA_STATE + ".digest-hold");
  print({ project_id: Number(flag("--project-id")), actors: [{ actor: "ana", issues: [{ issue_uid: "uid-a1", issue_short_id: "a1", actions: ["commented", "assigned:ana"] }] }] });
} else if (args[0] === "ready") {
  print({ issues: open().filter(item => ["acme#a4", "tools#t2", "plans#two"].includes(item.qualified_id)) });
} else if (args[0] === "list") {
  const status = flag("--status");
  const project = flag("--project");
  if (flag("--label") === "decision") {
    if (status === "closed" && env.FAKE_KATA_DECISION_CLOSED_FAIL && existsSync(env.FAKE_KATA_DECISION_CLOSED_FAIL)) fail(1, "internal", "closed list failed");
    print({ issues: status === "closed" ? decisionClosed() : open().filter(item => item.labels.includes("decision")), complete: true });
  } else if (status === "all") {
    // With the work-fail file, the project it names cannot be read.
    if (env.FAKE_KATA_WORK_FAIL_FILE && existsSync(env.FAKE_KATA_WORK_FAIL_FILE) && readFileSync(env.FAKE_KATA_WORK_FAIL_FILE, "utf8") === project) fail(1, "internal", "project query failed");
    // With the unplaced variable, a ticket's parent is in no project read. With the work-cut file, the read is cut off.
    const unplaced = env.FAKE_KATA_UNPLACED && project === "acme" ? [issue("acme#u1", { parent: { qualified_id: "gone#p1", status: "open" }, metadata: { thread: "thr_unplaced" } })] : [];
    print({ issues: [...everything(project), ...unplaced], complete: !(env.FAKE_KATA_WORK_CUT_FILE && existsSync(env.FAKE_KATA_WORK_CUT_FILE)) });
  } else if (status === "closed") {
    const closed = project === "acme" ? closedIn().slice(0, recentMode ? 2 : undefined) : [];
    if (project === "tools") {
      if (env.FAKE_KATA_LISTED_FILE) writeFileSync(env.FAKE_KATA_LISTED_FILE, "");
      // More old closes than one page (1,250, or the closed file's count), read with kata's cursor.
      // Row 1230 is an import closed yesterday but last updated a month ago. Row 100, a recent
      // close, is reimported and so is on the second page again.
      const count = env.FAKE_KATA_CLOSED_FILE && existsSync(env.FAKE_KATA_CLOSED_FILE) ? Number(readFileSync(env.FAKE_KATA_CLOSED_FILE, "utf8")) : 1250;
      const row = index => index === 1230
        ? issue("tools#imp", { title: "Imported close", status: "closed", closed_reason: "done", closed_at: daysAgo(1), updated_at: daysAgo(30) })
        : index === 100
          ? issue("tools#dup", { title: "Reimported close", status: "closed", closed_reason: "done", closed_at: daysAgo(2), updated_at: daysAgo(2) })
          : issue(`tools#o${index}`, { title: "Old work", status: "closed", closed_reason: "done", closed_at: daysAgo(30), updated_at: daysAgo(30) });
      const start = Number(flag("--cursor") ?? 0);
      const end = Math.min(count, start + Number(flag("--limit")));
      const more = end < count;
      const rows = Array.from({ length: end - start }, (_, offset) => row(start + offset));
      print({ issues: start === 1000 ? [row(100), ...rows] : rows, truncated: more, complete: !more, next_cursor: more ? String(end) : null });
    } else if (project === "extra") {
      print({ issues: [issue("extra#n1", { title: "New project close", status: "closed", closed_reason: "done", closed_at: daysAgo(1), updated_at: daysAgo(1) })], complete: true });
    } else print({ issues: closed, complete: true });
  } else {
    print({ issues: open(), complete: true });
  }
} else {
  fail(2, "usage", `unknown command ${args.join(" ")}`);
}
