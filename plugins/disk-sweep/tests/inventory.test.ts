// Report-only inventory: developer artifacts and Docker usage, from fictional folders and scripted tool output.
import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { parseDetails, parseSummary, readDocker } from "../src/host/docker.ts";
import { dockerSchema, itemSchema } from "../src/shared/model.ts";
import { artifactsSource } from "../src/sources/artifacts/index.ts";
import { fakeHostContext, fakeTools, fixtureRoot } from "./fakes.ts";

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
      { ID: "sha256:aaaaaaaaaaaabbbb", Repository: "example/db", Tag: "16", Size: "2.3GB", UniqueSize: "2GB", Labels: "token=hidden" },
      { ID: "sha256:ccccccccccccdddd", Repository: "<none>", Tag: "<none>", Size: "1.2GB", UniqueSize: "1.2GB" },
    ],
    Containers: [{ Names: "shop-db-1", Image: "example/db:16", State: "running", Size: "4.1kB (virtual 2.3GB)", Command: "serve --password hidden", Labels: "secret=hidden", Mounts: "/hidden/path" }],
    Volumes: [{ Name: "shop_data", Size: "500MB", Links: "1", Labels: "com.docker.compose.project=shop,key=hidden" }, { Name: "spare", Size: "300MB", Links: "0" }],
    BuildCache: [{ CacheType: "regular", Size: "1.5GB", InUse: "false", Description: "RUN login hidden" }, { CacheType: "regular", Size: "500MB", InUse: "true" }],
  }), "shop-db-1\tshop\tshop_data,/hidden/path\n");
  assert.doesNotMatch(JSON.stringify(details), /hidden/);
  assert.deepEqual(details.images.map(image => [image.name, image.bytes, image.containers]), [["example/db:16", 2.3e9, ["shop-db-1"]], ["Untagged image", 1.2e9, []]]);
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
