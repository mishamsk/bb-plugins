import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { detailSchema } from "../contract.ts";
import { SPLIT } from "../ui/layout.ts";

test("the card fixture Mission control reads is exactly a detail this server sends", () => {
  // The same file is parsed by Mission control's card schema (its tests), so the two stay in step.
  const fixture = JSON.parse(readFileSync(new URL("../node_modules/bb-kata-decision-card/fixtures/detail.json", import.meta.url), "utf8"));
  assert.equal(detailSchema.safeParse(fixture).success, true);
});

test("an open item takes the wide side: the list is a fixed column beside it from 900px, the detail the rest", () => {
  const list = SPLIT.list.split(" ");
  // Narrow: the detail replaces the list. Wide: the list is 22rem (24rem from 1200px) and does not grow.
  for (const cls of ["hidden", "@min-[900px]/page:flex", "@min-[900px]/page:w-[22rem]", "@min-[1200px]/page:w-[24rem]", "@min-[900px]/page:shrink-0"]) assert.ok(list.includes(cls), cls);
  assert.ok(!list.includes("flex-1"));
  assert.deepEqual(SPLIT.detail.split(" ").filter(cls => cls === "flex-1" || cls === "min-w-0"), ["min-w-0", "flex-1"]);
});
