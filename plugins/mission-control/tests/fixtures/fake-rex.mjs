#!/usr/bin/env node
// Fake rex for tests: answers the commands the rex-dysk collector runs. Fictional hosts only.
// FAKE_REX_LOG appends each call; FAKE_REX_DOWN lists comma-separated hosts whose Rex server is down.
import { appendFileSync, existsSync } from "node:fs";

let args = process.argv.slice(2);
let host = null;
if (args[0] === "-S") { host = args[1]; args = args.slice(2); }
if (process.env.FAKE_REX_LOG) appendFileSync(process.env.FAKE_REX_LOG, `${JSON.stringify({ host, args })}\n`);
const known = ["alpha", "beta"];
const down = (process.env.FAKE_REX_DOWN ?? "").split(",").filter(Boolean);
const print = value => process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);

const dysk = used => [
  { "mount-point": "/", fs: "/dev/disk1", "fs-type": "apfs", disk: { type: "SSD" }, bound: false, remote: false, unreachable: false,
    stats: { blocks: 1000, bavail: 1000 - used, bused: used, bsize: 1024 } },
  { "mount-point": "/data", fs: "/dev/disk1", "fs-type": "apfs", disk: { type: "SSD" }, bound: false, remote: false, unreachable: false,
    stats: { blocks: 1000, bavail: 1000 - used, bused: used, bsize: 1024 } },
  { "mount-point": "/net/share", fs: "server:/share", "fs-type": "nfs", disk: null, bound: false, remote: true, unreachable: false,
    stats: { blocks: 50, bavail: 10, bused: 40, bsize: 1024 } },
];

const [command, ...rest] = args;
if (command === "hosts" && rest[0] === "check") {
  const labels = rest.slice(1).filter(arg => !arg.startsWith("--"));
  const unknown = labels.find(label => !known.includes(label));
  if (unknown) {
    process.stderr.write(`Error: no host has that label: "${unknown}"\n`);
    process.exit(1);
  }
  print({ hosts: labels.filter(label => known.includes(label)).map(label => down.includes(label)
    ? { label, status: "down", detail: "connection refused" }
    : { label, status: "reachable" }) });
} else if (command === "hosts" && rest[0] === "list") {
  print({ hosts: known.map(label => ({ from: "home", held: false, host: { label } })) });
} else if (command === "session" && rest[0] === "ls") {
  // A long-expired leftover of this installation, one that has not expired, and another installation's.
  print({ sessions: [
    { session_id: "session:1", label: "notes" },
    { session_id: "session:2", label: "bb-mission-control-test0001-rs-aa" },
    { session_id: "session:3", label: `bb-mission-control-test0001-${Date.now().toString(36)}-bb` },
    { session_id: "session:4", label: "bb-mission-control-other001-rs-cc" },
  ] });
} else if (command === "new") {
  print({ session_id: `session:${rest[0]}`, initial_windows: [{ window_id: "window:1", block_ids: [`block:${host}`], revision: 1 }] });
} else if (command === "wait") {
  print({ exit_code: 0 });
} else if (command === "capture") {
  // A slow capture lets a test unload the plugin while a collection is running.
  if (process.env.FAKE_REX_SLOW_FILE && existsSync(process.env.FAKE_REX_SLOW_FILE)) await new Promise(resolve => setTimeout(resolve, 3000));
  print(`$ dysk --json\n${JSON.stringify(dysk(host === "alpha" ? 850 : 300), null, 2)}\n$`);
} else if (command === "kill") {
  // Nothing to print.
} else {
  process.stderr.write(`fake rex: unexpected ${args.join(" ")}\n`);
  process.exit(2);
}
