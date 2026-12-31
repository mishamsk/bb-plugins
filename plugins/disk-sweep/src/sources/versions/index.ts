import { createHash } from "node:crypto";
import { basename } from "node:path";
import { forceActionId, itemId, operationId, type ActionOffer, type Item, type Refusal } from "../../shared/model.ts";
import type { HostContext, HostSource, ProcessInfo } from "../../shared/source.ts";
import { within } from "../../shared/overlap.ts";
import { invocations } from "../caches/procs.ts";
import { compare, discover, layouts, type Release } from "./layouts.ts";

const risk = "The VS Code version is unknown. Removing it may break remote connections and require reinstalling it.";
function keyOf(row: Release) {
  const key = [row.product, row.channel, row.name].join(":");
  // Scoped inventory must reject replacements before handing a fresh item to plan.
  if (row.product !== "vscode-server") return key;
  return key + ":" + createHash("sha256").update(JSON.stringify([row.paths, row.identity])).digest("hex");
}
const labels = { codex: "Codex CLI", "vscode-server": "VS Code", zed: "Zed remote server" };

/** Programs that may run from a release without naming its path, by product. */
const launchers = {
  codex: ["codex", "codex-code-mode-host", "codex-exec-server"],
  "vscode-server": ["code", "code-server", "server-main"],
  zed: ["zed-remote-server"],
};

/**
 * How a running process blocks a release. `running` is evidence for this release: its program file
 * or a path in its command line. `unclear`: a program of this product runs, but its file could not
 * be read. Words elsewhere in a command line, such as a prompt naming Codex, are not evidence.
 */
type Use = { kind: "running" | "unclear"; pid: number };
type Running = { processes: ProcessInfo[]; launched: Set<number>; files: Map<number, string[]> };

async function readRunning(ctx: HostContext, rows: readonly Release[]): Promise<Record<string, Running>> {
  const processes = await ctx.processes();
  // Another account's programs cannot run from this private home without naming its path.
  const self = processes.find(entry => entry.pid === process.pid)?.user;
  const result: Record<string, Running> = {};
  for (const product of new Set(rows.map(row => row.product))) {
    const names = [...launchers[product], ...rows.filter(row => row.product === product).flatMap(row => row.paths.map(path => basename(path)))];
    const candidates = processes.filter(entry => !self || entry.user === self || entry.user === "root");
    const pids = [...new Set([...invocations(candidates, names), ...candidates.filter(entry => names.includes(basename(entry.command)))].map(entry => entry.pid))];
    result[product] = { processes, launched: new Set(pids), files: pids.length ? await ctx.executables(pids).catch(() => new Map()) : new Map() };
  }
  return result;
}

function useOf(row: Release, { processes, launched, files }: Running): Use | null {
  const own = (path: string) => row.paths.some(root => within(path, root));
  const running = processes.find(entry => files.get(entry.pid)?.some(own) || row.paths.some(path => `${entry.command} ${entry.args}`.includes(path)));
  if (running) return { kind: "running", pid: running.pid };
  const unclear = processes.find(entry => launched.has(entry.pid) && !files.has(entry.pid));
  return unclear ? { kind: "unclear", pid: unclear.pid } : null;
}

const breaks = "Removing it can break that program until you restart it, and lose what it is working on.";
type Block = {
  status: Refusal["status"]; reason: string;
  /** Force confirmation, without process ids so the same block reviews and rechecks the same. Null: never forced. */
  force: string | null;
};

async function inspect(ctx: HostContext, keys?: readonly string[]) {
  const { rows, errors } = await discover(ctx, keys);
  const running = rows.length ? await readRunning(ctx, rows).catch(() => null) : {};
  if (!running) errors.push("process table");
  const results = rows.filter(row => !keys || keys.includes(keyOf(row))).map(row => {
    const label = labels[row.product];
    const peers = rows.filter(other => other.product === row.product && other.channel === row.channel && other.version);
    // A newer server alone cannot replace a paired CLI.
    const newest = peers.filter(other => other.paths.length >= row.paths.length).sort(compare).at(-1);
    const current = peers.find(other => other.name === row.current);
    const commit = row.name.split("-")[1];
    const lruHead = row.product === "vscode-server" && row.current !== null
      && [commit, "code-" + commit, row.channel + "-" + commit].includes(row.current);
    const keep = (reason: string): Block => ({ status: "changed", reason, force: null });
    const used = (): Block | null => {
      if (!running) return {
        status: "unavailable", reason: "Disk Sweep could not check running processes, so it may be in use",
        force: row.unverified ? null : "Disk Sweep could not check whether it is running. If it is, removing it can break that program until you restart it.",
      };
      const use = useOf(row, running[row.product]!);
      if (!use) return null;
      return use.kind === "running"
        ? { status: "busy", reason: `In use: process ${use.pid} runs from this release or names its path`, force: row.unverified ? null : `A running process uses this release. ${breaks}` }
        : { status: "busy", reason: `${label} is running (process ${use.pid}) and Disk Sweep could not read which release it uses`, force: row.unverified ? null : `${label} is running and may use this release. ${breaks}` };
    };
    // Everything before `used` protects the current, linked, newest and unrecognized releases. None of it can be forced.
    const block = row === current || lruHead ? keep(row.product === "codex" ? "Current release: Codex's current link points to it"
        : row.product === "vscode-server" ? "Current release: VS Code used it last (first in lru.json)" : "Current release: a link points to it")
      : row.linked ? keep("A link in the VS Code server folder points to it")
      : !row.unverified && !row.version ? keep(`Not recognized as a complete release. ${row.problem ?? "Its version is missing"}`)
      : !row.unverified && !newest ? keep("No verified release to keep instead")
      : !row.unverified && row.product !== "zed" && !current ? keep(row.product === "codex"
        ? "Cannot tell which release is current: Codex's current link does not point to a recognized release"
        : "Cannot tell which release is current: the one VS Code used last (lru.json) is not installed or not recognized")
      : !row.unverified && newest && compare(row, newest) >= 0 ? keep(row.paths.length > 1 ? "No newer verified CLI and server pair" : "Newest known version in this channel")
      : used();
    return { row, newest, current, block };
  });
  return { results, errors };
}

export const versionsSource: HostSource = {
  id: "versions",
  async inventory(ctx, scope) {
    const start = ctx.now();
    const { results, errors } = await inspect(ctx, scope?.keys);
    const items = results.map(({ row, newest, block }): Item => {
      const key = keyOf(row);
      const remove: ActionOffer = {
        id: row.unverified ? "remove-unverified" : "remove",
        label: row.unverified ? "Remove unverified release" : "Remove older release",
        mode: "apply", extraConfirm: row.unverified ? risk : null, disabledReason: block?.reason ?? null,
      };
      const actions = !block ? [remove] : !block.force ? []
        : [remove, { id: forceActionId, label: "Force remove", mode: "apply" as const, extraConfirm: block.force, disabledReason: null }];
      const kind = row.product === "vscode-server"
        ? row.paths.length > 1 ? " Server + CLI" : row.name.startsWith("code-") ? " CLI" : " Server"
        : "";
      return {
        id: itemId("versions", key), source: "versions", key, group: row.product,
        label: labels[row.product] + kind + " " + (row.version ?? row.name),
        detail: row.version ? row.name : row.channel, paths: row.paths,
        allocatedBytes: null, gain: { kind: "exact", bytes: null }, provenance: [row.provenance],
        disabledReason: block && !block.force ? block.reason : null, threads: [],
        notes: block && !block.force ? [] : row.unverified ? [risk] : ["Newer installed release " + newest!.name],
        actions,
      };
    });
    const disabled = layouts.every(([id]) => ctx.isDisabled(id));
    return { items, tools: [], status: {
      source: "versions", state: disabled ? "disabled" : errors.length ? "partial" : "ok",
      message: errors.length ? "Cannot inspect " + errors.join(", ") : null, durationMs: ctx.now() - start,
    } };
  },
  async plan(ctx, { item, actionId }) {
    const refuse = (status: Refusal["status"], reason: string) =>
      ({ ok: false as const, refusal: { itemId: item.id, actionId, status, reason } });
    if (item.id !== itemId("versions", item.key) || (actionId !== "remove" && actionId !== forceActionId &&
      (actionId !== "remove-unverified" || !item.key.startsWith("vscode-server:")))) {
      return refuse("unsupported", "Unknown selection");
    }
    const { results, errors } = await inspect(ctx, [item.key]);
    const result = results[0];
    if (!result) return errors.length ? refuse("unavailable", "Cannot inspect releases") : refuse("changed", "Release no longer available");
    const { row, newest, current, block } = result;
    const force = actionId === forceActionId;
    if (force && !block) return refuse("changed", "Nothing blocks this release any more. Scan again and use Remove older release.");
    if (block && !(force && block.force)) return refuse(block.status, block.reason);
    if (!force && actionId !== (row.unverified ? "remove-unverified" : "remove")) return refuse("unsupported", "Action does not match release");
    if (JSON.stringify(item.paths) !== JSON.stringify(row.paths)) return refuse("changed", "Release paths changed");
    return { ok: true, operation: {
      id: operationId(item.id, actionId), itemId: item.id, source: "versions", actionId,
      title: (force ? "Force remove " : "Remove ") + row.name,
      effects: row.unverified ? [risk, "Remove only these paths", ...row.paths].join("\n")
        : (force ? block!.force + "\n" : "") + "Remove only the listed release paths. Keep " + newest!.name + " and all installer state.",
      steps: [{ type: "remove", root: row.root, paths: row.paths }],
      measurePaths: row.paths, extraConfirm: force ? block!.force : row.unverified ? risk : null,
      gain: item.allocatedBytes === null ? item.gain : { kind: "exact", bytes: item.allocatedBytes },
      fingerprint: JSON.stringify({ row, newest, current }),
    } };
  },
};
