#!/usr/bin/env node
// Fake gh for tests: logs its arguments and answers like `gh api graphql --include` with the reply
// in $FAKE_GH_DIR/reply.json ({ status, headers, body, code, stderr }). Fictional data only.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.FAKE_GH_DIR;
appendFileSync(join(dir, "calls.log"), `${JSON.stringify(process.argv.slice(2))}\n`);
const file = join(dir, "reply.json");
const reply = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
if (reply.stderr) process.stderr.write(reply.stderr);
if (reply.status) {
  const headers = Object.entries(reply.headers ?? {}).map(([name, value]) => `${name}: ${value}\n`).join("");
  process.stdout.write(`HTTP/2.0 ${reply.status} Fake\nContent-Type: application/json\n${headers}\n${JSON.stringify(reply.body ?? {})}`);
}
process.exit(reply.code ?? (reply.status === 200 && !reply.body?.errors ? 0 : 1));
