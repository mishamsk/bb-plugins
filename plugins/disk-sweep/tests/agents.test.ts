// Dry runs only: these tests plan removals and never run one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HostService } from "../src/host/service.ts";
import type { Item, Operation } from "../src/shared/model.ts";
import type { HostContext } from "../src/shared/source.ts";
import { agentsSource } from "../src/sources/agents/index.ts";
import { fakeHostContext, fakeTools, fixtureRoot, fixtureRunner } from "./fakes.ts";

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
  await file(join(root, "clone/a/b/c/d/e/f/g/.git/HEAD"));
  await file(join(root, "vanishing/x"));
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
    async size(paths) {
      // Gone between listing and reading its row: moved away while sizes are taken.
      if (paths.includes(join(root, "vanishing"))) await rename(join(root, "vanishing"), join(base, "moved")).catch(() => {});
      return new Map(paths.map(path => [path, { id: path, bytes: path.endsWith("fixture-shop") ? 50_000_000 : 5_000_000, error: null }]));
    }, ...overrides,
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

test("an ended session that wrote anything after the dry run is left out at the recheck", async t => {
  const fixture = await fixtureRoot();
  t.after(fixture.cleanup);
  const base = await realpath(fixture.root);
  const [home, temp] = [join(base, "home"), join(base, "temp")];
  const root = join(temp, `claude-${process.getuid!()}`);
  const project = join(root, "-fixture-shop");
  const sessions = [join(project, id("a")), join(project, id("b"))];
  for (const path of sessions) { await mkdir(join(path, "tasks"), { recursive: true }); await writeFile(join(path, "tasks/one.output"), "old"); }
  await mkdir(home);
  await chmod(root, 0o700);
  const { runner } = fixtureRunner({ other: argv => argv[0] === "/usr/sbin/lsof" ? { stdout: `p${process.pid}\nfcwd\nn/fixture\n` } : undefined });
  const later = Date.now() + 24 * 60 * 60_000;
  const host = new HostService({ runner, sources: [agentsSource], dataDir: join(base, "data"), home, platform: "darwin", workerEnv: { PATH: "" }, loginShell: null, tempRoots: [temp], now: () => later });
  const machine = { machineId: "host-fixture", shell: "none" as const, binaries: {}, disabled: [] };
  const signal = new AbortController().signal;
  const key = `ended@${project}`;
  const [item] = (await agentsSource.inventory((await host.session(machine, signal)).ctx, { keys: [key] })).items;
  const { operations: [reviewed], refused } = await host.plan({ machine, selections: [{ item: item!, actionId: "remove-ended" }] }, signal);
  assert.deepEqual(refused, []);
  // Only the recheck runs, which reads and decides; nothing is applied.
  const left = async () => {
    const session = await host.session(machine, signal);
    const result = await (host as unknown as { recheck(session: unknown, reviewed: Operation, when: string): Promise<Operation | string> }).recheck(session, reviewed!, "since the dry run");
    return typeof result === "string" ? result : result.steps.flatMap(step => step.type === "remove" ? step.paths : []);
  };
  assert.deepEqual(await left(), sessions);
  await writeFile(join(sessions[0]!, "tasks/one.output"), "new");
  assert.deepEqual(await left(), [sessions[1]]);
  await writeFile(join(sessions[1]!, "tasks/two.output"), "new");
  assert.match(String(await left()), /Nothing that was reviewed/);
});
