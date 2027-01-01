// Report-only inventory: developer artifacts and Docker usage, from fictional folders and scripted tool output.
import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { parseDetails, parseSummary, readDocker } from "../src/host/docker.ts";
import { HostService } from "../src/host/service.ts";
import { hostScanSchema } from "../src/shared/contract.ts";
import { dockerSchema, itemSchema } from "../src/shared/model.ts";
import { artifactsSource } from "../src/sources/artifacts/index.ts";
import { imagesSource } from "../src/sources/images/index.ts";
import { fakeHostContext, fakeTools, fixtureRoot, fixtureRunner, placeholderTool, testMachine } from "./fakes.ts";

test("artifacts list generated folders and known caches once, with no action", async t => {
  const fixture = await fixtureRoot();
  t.after(fixture.cleanup);
  const root = await realpath(fixture.root);
  const [home, temp] = [join(root, "home"), join(root, "temp")];
  const storage = join(home, ".bb-data/thread-storage");
  const file = async (path: string, text = "x") => { await mkdir(join(path, ".."), { recursive: true }); await writeFile(path, text); };
  const tag = "Signature: 8a477f597d28d172789f06886806bc55\n";
  await file(join(home, "code/app/.venv/pyvenv.cfg"));
  await file(join(home, "code/app/node_modules/pkg/node_modules/inner/index.js"));
  await file(join(home, "code/app/.mypy_cache/data.json"));
  await file(join(home, "code/crate/target/CACHEDIR.TAG"), tag);
  await file(join(home, "code/plain/target/notes.txt"));
  await file(join(home, "code/plain/.tox/py/x"));
  await file(join(temp, "agent/uv/CACHEDIR.TAG"), tag);
  await file(join(temp, "agent/uv/archive-v0/x"));
  await file(join(storage, "thr-a/node_modules/x"));
  await file(join(home, "Library/Caches/go-build/README"));
  await file(join(home, ".npm/_cacache/index"));
  await file(join(home, ".vscode/extensions/x"));
  const measured: string[] = [];
  const ctx = fakeHostContext({
    home, tempRoots: [temp], inventoried: { host: [join(home, "Library/Caches/go-build")], bb: [storage] },
    async size(paths) {
      measured.push(...paths);
      const known = [join(home, ".npm/_cacache"), join(home, ".vscode/extensions")];
      return new Map(paths.map(path => {
        const exists = known.includes(path) || !path.startsWith(join(home, "Library")) && /venv|node_modules|mypy|target|tox|agent/.test(path);
        return [path, { id: path, bytes: exists ? 10 : 0, error: null, missing: !exists }];
      }));
    },
  });
  const { items, status } = await artifactsSource.inventory(ctx);
  assert.equal(status.state, "ok");
  const paths = Object.fromEntries(items.map(item => [item.key, itemSchema.parse(item).paths]));
  assert.deepEqual(paths, {
    npm: [join(home, ".npm/_cacache")], "vscode-extensions": [join(home, ".vscode/extensions")],
    venv: [join(home, "code/app/.venv")], "node-modules": [join(home, "code/app/node_modules")], mypy: [join(home, "code/app/.mypy_cache")],
    "rust-target": [join(home, "code/crate/target")], tox: [join(home, "code/plain/.tox")],
    "uv-cache": [join(temp, "agent/uv")], "node-modules-bb": [join(storage, "thr-a/node_modules")],
  });
  assert.equal(new Set(measured).size, measured.length, "nothing is measured twice");
  assert.ok(items.every(item => item.actions.length === 0 && item.detail));
  assert.equal(items.find(item => item.key === "node-modules-bb")!.group, "bb-artifact");
  assert.ok(!(await artifactsSource.plan(ctx, { item: items[0]!, actionId: "remove" })).ok);
});

test("a pnpm store without its own row stays listed next to the current one", async t => {
  const fixture = await fixtureRoot();
  t.after(fixture.cleanup);
  const home = await realpath(fixture.root);
  const store = join(home, "Library/pnpm/store");
  for (const path of ["v3/files", "v11/files"]) await mkdir(join(store, path), { recursive: true });
  const ctx = fakeHostContext({ home, inventoried: { host: [join(store, "v11")], bb: [] },
    async size(paths) { return new Map(paths.map(path => [path, path.startsWith(store) ? { id: path, bytes: 10, error: null } : { id: path, bytes: 0, error: null, missing: true }])); } });
  const { items } = await artifactsSource.inventory(ctx);
  assert.deepEqual(items.map(item => [item.key, item.paths, item.allocatedBytes, item.notes]), [["pnpm-store", [join(store, "v3")], 10, ["No action: pnpm prunes only the store format it uses now."]]]);
});

test("Docker usage keeps names, sizes and links, and drops commands, labels, mounts and build steps", async t => {
  const line = (value: object) => JSON.stringify(value);
  const summary = parseSummary([
    line({ Type: "Images", TotalCount: "2", Active: "1", Size: "3.5GB", Reclaimable: "1.2GB (34%)" }), line({ Type: "Containers", TotalCount: "1", Active: "1", Size: "4.1kB", Reclaimable: "0B (0%)" }),
    line({ Type: "Local Volumes", TotalCount: "2", Active: "1", Size: "800MB", Reclaimable: "300MB (37%)" }), line({ Type: "Build Cache", TotalCount: "2", Active: "0", Size: "2GB", Reclaimable: "1.5GB" }),
  ].join("\n"));
  assert.deepEqual(summary.map(row => [row.type, row.active, row.bytes, row.reclaimableBytes]), [
    ["images", 1, 3.5e9, 1.2e9], ["containers", 1, 4100, 0], ["volumes", 1, 8e8, 3e8], ["build-cache", 0, 2e9, 1.5e9],
  ]);
  const details = parseDetails(line({
    Images: [
      { ID: "sha256:aaaaaaaaaaaabbbb", Repository: "example/db", Tag: "16", Size: "2.3GB", UniqueSize: "2GB", Containers: "1", Labels: "token=hidden" },
      { ID: "sha256:ccccccccccccdddd", Repository: "<none>", Tag: "<none>", Size: "1.2GB", UniqueSize: "1.2GB" },
    ],
    Containers: [{ Names: "shop-db-1", Image: "example/db:16", State: "running", Size: "4.1kB (virtual 2.3GB)", Command: "serve --password hidden", Labels: "secret=hidden", Mounts: "/hidden/path" }],
    Volumes: [{ Name: "shop_data", Size: "500MB", Links: "1", Labels: "com.docker.compose.project=shop,key=hidden" }, { Name: "spare", Size: "300MB", Links: "0" }],
    BuildCache: [{ CacheType: "regular", Size: "1.5GB", InUse: "false", Description: "RUN login hidden" }, { CacheType: "regular", Size: "500MB", InUse: "true" }],
  }), "shop-db-1\tshop\tshop_data,/hidden/path\n");
  assert.doesNotMatch(JSON.stringify(details), /hidden/);
  assert.deepEqual(details.images.map(image => [image.name, image.bytes, image.containers]), [["example/db:16", 2.3e9, ["shop-db-1"]], ["Untagged image", 1.2e9, []]]);
  assert.deepEqual(details.images.map(image => [image.id, image.links]), [["sha256:aaaaaaaaaaaabbbb", 1], ["sha256:ccccccccccccdddd", null]]);
  assert.deepEqual(details.containers, [{ name: "shop-db-1", image: "example/db:16", state: "running", bytes: 4100, project: "shop" }]);
  assert.deepEqual(details.volumes.map(volume => [volume.name, volume.links, volume.containers, volume.project]), [["shop_data", 1, ["shop-db-1"], "shop"], ["spare", 0, [], null]]);
  assert.deepEqual(details.buildCache, [{ type: "regular", count: 2, inUse: 1, bytes: 2e9 }]);

  // A stopped engine: its disk is still measured, and no command reaches it.
  const { root, cleanup } = await fixtureRoot();
  t.after(cleanup);
  const { tools, calls } = fakeTools([{ tool: "docker", args: ["context", "inspect"], result: { stdout: JSON.stringify([{ Name: "orbstack", Endpoints: { docker: { Host: `unix://${join(root, "none.sock")}` } } }]) } }]);
  const usage = dockerSchema.parse(await readDocker(fakeHostContext({ tools, home: root, sizes: { [join(root, "Library/Group Containers/HUAQ24HBR6.dev.orbstack/data")]: 7e9 } })));
  assert.equal(usage.state, "unavailable");
  assert.match(usage.message!, /No local Docker engine is running/);
  assert.equal(usage.physical.find(disk => disk.label === "OrbStack")!.bytes, 7e9);
  assert.deepEqual(calls.map(call => call.args), [["context", "inspect"]]);
});

/** A synthetic engine that answers reads only. Any other command, a removal included, fails the test. */
function readOnlyEngine(socket: string) {
  const id = (digit: string) => `sha256:${digit.repeat(64)}`;
  const state = {
    engine: "engine-one", readable: true, host: `unix://${socket}`,
    images: [
      { id: id("a"), tags: ["example/db:16"], digests: ["example/db@sha256:1"] }, { id: id("b"), tags: [] as string[], digests: [] as string[] },
      { id: id("c"), tags: ["example/web:1", "example/web:latest"], digests: [] }, { id: id("d"), tags: ["example/old:1"], digests: [] }, { id: id("e"), tags: ["example/api:latest"], digests: [] },
    ],
    containers: [{ id: "one", name: "shop-old-1", state: "exited", image: id("d"), imageName: id("d") }, { id: "two", name: "shop-api-1", state: "created", image: id("f"), imageName: "example/api" }],
  };
  const lines = (rows: unknown[]) => ({ stdout: rows.map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n") });
  const answer = (args: readonly string[]) => {
    if (args.join(" ") === "context inspect") return lines([[{ Name: "local", Endpoints: { docker: { Host: state.host } } }]]);
    assert.deepEqual(args.slice(0, 2), ["--host", state.host], "every engine query names the local socket");
    const call = args.slice(2).join(" ");
    if (!state.readable && call.startsWith("container inspect")) return { exitCode: 1, stderr: "token=hidden" };
    if (call.startsWith("info ")) return lines([state.engine]);
    if (call === "image ls --quiet --no-trunc") return lines(state.images.filter(image => image.tags.length).flatMap(image => image.tags.map(() => image.id)));
    if (call === "image ls --quiet --no-trunc --filter dangling=true") return lines(state.images.filter(image => !image.tags.length).map(image => image.id));
    if (call.startsWith("image inspect ")) {
      const found = args.filter(arg => arg.startsWith("sha256:")).map(wanted => state.images.find(image => image.id === wanted));
      return found.every(image => image) ? lines(found.map(image => [image!.id, image!.tags, image!.digests])) : { exitCode: 1 };
    }
    if (call.startsWith("ps --all --no-trunc ")) return lines(state.containers.map(entry => [entry.id, entry.name, entry.state, entry.imageName]));
    if (call.startsWith("container inspect ")) return lines(state.containers.map(entry => [entry.id, entry.image]));
    return undefined;
  };
  return { state, answer, id };
}

test("an unused Docker image is planned by its full ID, and any doubt or change refuses it", async t => {
  const { root: raw, cleanup } = await fixtureRoot("ds-");
  t.after(cleanup);
  const root = await realpath(raw);
  const socket = join(root, "d.sock");
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") return t.skip("cannot create a Unix socket here");
    throw error;
  }
  t.after(() => new Promise(resolve => server.close(resolve)));
  const [docker, dust, dysk] = await Promise.all(["docker", "dust", "dysk"].map(name => placeholderTool(join(root, "tools"), name)));
  const { state, answer, id } = readOnlyEngine(socket);
  const { runner, calls } = fixtureRunner({
    other: argv => argv[0] === "/usr/bin/osascript" ? { stdout: "[1000,200,280]" } : argv[0] === docker ? answer(argv.slice(1)) : undefined,
  });
  await mkdir(join(root, "home"));
  const service = new HostService({
    runner, sources: [imagesSource], dataDir: join(root, "data"), home: join(root, "home"), platform: "darwin",
    workerEnv: { PATH: "" }, loginShell: null, now: () => 0,
  });
  const machine = { ...testMachine, binaries: { docker: [docker!], dust: [dust!], dysk: [dysk!] } };
  const { signal } = new AbortController();
  const scan = hostScanSchema.parse(await service.scan({ scanId: "s", machine, external: [] }, signal, () => {}));
  assert.equal(scan.extraCapacity?.bytes, 80);
  assert.deepEqual(scan.items.map(item => [item.label, item.disabledReason]), [
    ["example/db:16", null], ["example/web:1", "Has more than one name: example/web:1, example/web:latest"],
    ["example/old:1", "Used by container shop-old-1 (exited)"], ["example/api:latest", "Used by container shop-api-1 (created)"], ["Untagged image bbbbbbbbbbbb", null],
  ]);
  const [database, , old] = scan.items;
  const review = async (item = database!) => service.plan({ machine, selections: [{ item, actionId: "remove-image" }] }, signal);
  const { operations: [operation] } = await review();
  assert.ok(operation?.steps[0]?.type === "command" && operation.extraConfirm);
  assert.deepEqual(operation.steps.map(step => step.type === "command" && step.command.argv), [[docker, "--host", state.host, "image", "rm", "--no-prune", id("a")]]);
  assert.deepEqual(operation.gain, { kind: "unknown", bytes: null });
  assert.match((await review(old)).refused[0]!.reason, /Used by container shop-old-1/);

  // Each change after the review stops Apply before the command: a removal would fail the synthetic engine.
  const original = structuredClone(state);
  const drifts: [string, () => void, RegExp][] = [
    ["a stopped container", () => { state.containers.push({ id: "three", name: "late-1", state: "exited", image: id("a"), imageName: "renamed" }); }, /Used by container late-1/],
    ["a moved tag", () => { state.images[0]!.tags = []; }, /names or the Docker engine changed/],
    ["another engine", () => { state.engine = "engine-two"; }, /names or the Docker engine changed/],
    ["an unreadable container", () => { state.readable = false; }, /Docker did not return the image of every container/],
    ["a removed image", () => { state.images.shift(); }, /may be gone/],
    ["a remote endpoint", () => { state.host = "ssh://someone@builder.example"; }, /No local Docker engine/],
  ];
  for (const [name, change, reason] of drifts) {
    change();
    const outcome = await service.apply({ machine, operation }, signal);
    assert.equal(outcome.status, "skipped", name);
    assert.match(outcome.reason!, reason, name);
    assert.doesNotMatch(outcome.reason!, /hidden/);
    Object.assign(state, structuredClone(original));
  }
  assert.ok(!calls.some(argv => argv.includes("rm") || argv.includes("prune") || argv.includes("--force")));
});
