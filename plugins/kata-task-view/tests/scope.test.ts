import { test } from "node:test";
import assert from "node:assert/strict";
import { WRITE_SCOPE_LIFETIME_MS, WriteScopes } from "../scope.ts";

test("a write scope is renewed by settings, by age on either clock, and by a backward clock jump", () => {
  const clock = { wall: 1_000_000_000_000, mono: 5_000 };
  const scopes = new WriteScopes({ wall: () => clock.wall, mono: () => clock.mono });
  const first = scopes.scopeFor("staging");
  assert.equal(first.issue, "start");
  clock.wall += 60_000; clock.mono += 60_000;
  assert.deepEqual(scopes.scopeFor("staging"), first);
  const moved = scopes.scopeFor("production");
  assert.deepEqual([moved.issue, moved.nonce !== first.nonce], ["settings", true]);

  // Regression: the wall clock set back by more than a minute issues a new scope.
  clock.wall -= 2 * 60_000;
  const jumped = scopes.scopeFor("production");
  assert.deepEqual([jumped.issue, jumped.nonce !== moved.nonce], ["expired", true]);
  clock.wall -= 30_000;
  assert.equal(scopes.scopeFor("production").nonce, jumped.nonce);

  // Regression: three days on the monotonic clock expire the scope even when the wall clock says less.
  clock.mono += WRITE_SCOPE_LIFETIME_MS;
  clock.wall += 60_000;
  const aged = scopes.scopeFor("production");
  assert.deepEqual([aged.issue, aged.nonce !== jumped.nonce], ["expired", true]);
  clock.wall += WRITE_SCOPE_LIFETIME_MS;
  assert.notEqual(scopes.scopeFor("production").nonce, aged.nonce);
});
