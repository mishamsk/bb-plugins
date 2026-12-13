#!/usr/bin/env node
// Fake gh for tests: logs its arguments and answers like `gh api graphql --include` with the reply
// in $FAKE_GH_DIR/reply.json ({ status, headers, body, code, stderr }). `gh auth token` prints
// $FAKE_GH_DIR/token, and fails like a logged-out gh when it is missing. Fictional data only.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_GH_DIR;
const args = process.argv.slice(2);
if (args[0] === "auth") {
  const token = join(dir, "token");
  if (existsSync(token)) process.stdout.write(`${readFileSync(token, "utf8")}\n`);
  else process.stderr.write("no oauth token found for github.com\n");
  process.exit(existsSync(token) ? 0 : 1);
}
appendFileSync(join(dir, "calls.log"), `${JSON.stringify(args)}\n`);
const file = join(dir, "reply.json");
const reply = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
if (reply.stderr) process.stderr.write(reply.stderr);
if (reply.status) {
  const headers = Object.entries(reply.headers ?? {}).map(([name, value]) => `${name}: ${value}\n`).join("");
  process.stdout.write(`HTTP/2.0 ${reply.status} Fake\nContent-Type: application/json\n${headers}\n${JSON.stringify(reply.body ?? {})}`);
}
process.exit(reply.code ?? (reply.status === 200 && !reply.body?.errors ? 0 : 1));
