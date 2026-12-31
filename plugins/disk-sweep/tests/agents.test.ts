// Dry runs only: these tests plan removals and never run one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Item } from "../src/shared/model.ts";
import type { HostContext } from "../src/shared/source.ts";
import { agentsSource } from "../src/sources/agents/index.ts";
import { fakeHostContext, fakeTools, fixtureRoot } from "./fakes.ts";

const id = (char: string) => `${char.repeat(8)}-1111-4111-8111-${char.repeat(12)}`;

test("agent folders: ended sessions are planned by exact path, live ones only by force, the rest is left alone", async t => {
  const fixture = await fixtureRoot();
  t.after(fixture.cleanup);
  const base = await realpath(fixture.root);
  const [home, temp] = [join(base, "home"), join(base, "temp")];
  const root = join(temp, `claude-${process.getuid!()}`);
  const project = join(root, "-fixture-shop");
  const file = async (path: string, text = "x") => { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, text); };
  await file(join(project, id("a"), "tasks/one.output"));
  await file(join(project, id("b"), "tasks/two.output"));
  await file(join(project, id("c"), "scratchpad/repo/.git/HEAD"));
  await file(join(project, "notes/keep.txt"));
  await file(join(root, "old-scratch/x"));
  await file(join(root, "clone/.git/HEAD"));
  await file(join(root, "bundled-skills/x"));
  for (const cache of ["go-build", "wrap/go-build"]) {
    await file(join(root, cache, "README"), "This directory holds cached build artifacts from the Go build system.\n");
    for (const shard of ["00", "ff"]) await mkdir(join(root, cache, shard));
  }
  await file(join(home, ".claude/sessions/4242.json"), JSON.stringify({ pid: 4242, sessionId: id("b") }));
  await chmod(root, 0o700);

  const secret = "--append-system-prompt private-words";
  const claude = { pid: 4242, ppid: 1, user: "fixture", command: "claude", args: `claude ${secret}` };
  const context = (overrides: Partial<HostContext> = {}, processList = [claude]) => fakeHostContext({
    home, tempRoots: [temp], tools: fakeTools([]).tools, now: () => Date.now() + 3 * 24 * 60 * 60_000, processList,
    async size(paths) { return new Map(paths.map(path => [path, { id: path, bytes: path.endsWith("fixture-shop") ? 50_000_000 : 5_000_000, error: null }])); }, ...overrides,
  });
  const { items, status } = await agentsSource.inventory(context());
  assert.equal(status.state, "ok", status.message ?? "");
  const at = (path: string) => items.find(item => item.key.endsWith(`@${path}`)) as Item;
  assert.deepEqual(items.map(item => item.key).sort(), [
    `ended@${project}`, `session@${join(project, id("b"))}`, `session@${join(project, id("c"))}`,
    `scratch@${join(root, "clone")}`, `scratch@${join(root, "old-scratch")}`, `scratch@${join(root, "wrap")}`,
  ].sort(), "a tool cache keeps its own row, and Claude Code's own folders are not listed");
  assert.ok(items.flatMap(item => item.actions).every(action => action.individual && action.extraConfirm));
  assert.doesNotMatch(JSON.stringify(items), /private-words/);

  const plan = (item: Item, actionId: string, ctx = context()) => agentsSource.plan(ctx, { item, actionId });
  const ended = await plan(at(project), "remove-ended");
  assert.ok(ended.ok);
  assert.deepEqual(ended.operation.steps, [{ type: "remove", root: project, paths: [join(project, id("a"))], unlock: true }]);

  const live = at(join(project, id("b")));
  assert.deepEqual(live.actions.map(action => [action.id, action.disabledReason]), [["remove-session", "Live session: process 4242 uses it"], ["force-remove", null]]);
  const refused = await plan(live, "remove-session");
  assert.ok(!refused.ok && refused.refusal.status === "busy");
  const forced = await plan(live, "force-remove");
  assert.ok(forced.ok && /running and is not stopped/.test(forced.operation.extraConfirm!));
  // Once the session has ended, force no longer applies and a new review is needed.
  assert.ok(!(await plan(live, "force-remove", context({}, []))).ok);

  assert.match(at(join(project, id("c"))).disabledReason!, /Git repository/);
  assert.match(at(join(root, "clone")).disabledReason!, /Git repository/);
  assert.match(at(join(root, "wrap")).disabledReason!, /tool cache/);
  assert.ok((await plan(at(join(root, "old-scratch")), "remove-scratch")).ok);

  // Without a full reading of what runs, nothing is offered, not even by force.
  const blind = context({ async openPaths() { return null; } });
  for (const [item, actionId] of [[at(project), "remove-ended"], [live, "force-remove"], [at(join(root, "old-scratch")), "remove-scratch"]] as const) assert.ok(!(await plan(item, actionId, blind)).ok);
  // Roots, other folders and links out of the root are never targets.
  for (const key of [`scratch@${root}`, `scratch@${temp}`, `scratch@${home}`, `scratch@${root}/../x`, `session@${join(project, "notes")}`, `ended@${join(root, "old-scratch")}`]) {
    assert.ok(!(await plan({ ...live, key, id: `agent-temp:${key}` }, key.startsWith("scratch") ? "remove-scratch" : key.startsWith("ended") ? "remove-ended" : "remove-session")).ok, key);
  }
});
