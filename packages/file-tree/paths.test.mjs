import assert from "node:assert/strict";
import test from "node:test";
import { treePaths } from "./paths.ts";

test("labels round-trip exactly, even when a diff replaces a file with a directory", () => {
  const paths = [
    "src", "src (file)", "src/雪 #1%.ts", "__proto__", "constructor", " file ",
    'a"]<b>&', "x\ny", "x\\u000ay", "a\\b", "left\u202eright",
  ];
  const files = treePaths([...paths, "src", "", ".", "/root", "../x", "a/../x", "C:\\root", "x\0", "\ud800"]);
  assert.equal(files.paths.length, paths.length);
  assert.ok(!files.paths.includes("src"));
  assert.ok(files.paths.every(name => !/[\n\u202e]/u.test(name)));
  for (const path of paths) assert.equal(files.byLabel.get(files.byPath.get(path)), path);
});
