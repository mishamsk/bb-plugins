import { createHash } from "node:crypto";
import { itemId, operationId, type Item, type Refusal } from "../../shared/model.ts";
import type { HostContext, HostSource, ProcessInfo } from "../../shared/source.ts";
import { compare, discover, layouts, type Release } from "./layouts.ts";

const risk = "The VS Code version is unknown. Removing it may break remote connections and require reinstalling it.";
function keyOf(row: Release) {
  const key = [row.product, row.channel, row.name].join(":");
  // Scoped inventory must reject replacements before handing a fresh item to plan.
  if (row.product !== "vscode-server") return key;
  return key + ":" + createHash("sha256").update(JSON.stringify([row.paths, row.identity])).digest("hex");
}
const labels = { codex: "Codex CLI", "vscode-server": "VS Code", zed: "Zed remote server" };

function running(row: Release, process: ProcessInfo) {
  const text = process.command + " " + process.args;
  if (row.paths.some(path => text.includes(path)) || text.includes(row.name)) return true;
  if (row.product === "vscode-server" && text.includes(row.name.split("-")[1])) return true;
  // A bare launcher gives no evidence of which copy is running.
  switch (row.product) {
    case "codex": return /(?:^|[\s/])codex(?:-code-mode-host)?(?:\s|$)/.test(text) && !text.includes(row.root + "/");
    case "zed": return /(?:^|[\s/])zed-remote-server(?:\s|$)/.test(text);
    case "vscode-server": return /(?:^|[\s/])(?:code-server|server-main\.js|code)(?:\s|$)/.test(text) && !text.includes(row.root + "/");
  }
}

async function inspect(ctx: HostContext, keys?: readonly string[]) {
  const { rows, errors } = await discover(ctx, keys);
  const processes = rows.length ? await ctx.processes().catch(() => null) : [];
  if (!processes) errors.push("process table");
  const results = rows.filter(row => !keys || keys.includes(keyOf(row))).map(row => {
    const peers = rows.filter(other => other.product === row.product && other.channel === row.channel && other.version);
    // A newer server alone cannot replace a paired CLI.
    const newest = peers.filter(other => other.paths.length >= row.paths.length).sort(compare).at(-1);
    const current = peers.find(other => other.name === row.current);
    let status: Refusal["status"] = "changed";
    let reason: string | null = null;
    const commit = row.name.split("-")[1];
    const lruHead = row.product === "vscode-server" && row.current !== null
      && [commit, "code-" + commit, row.channel + "-" + commit].includes(row.current);
    if (row === current || row.linked || lruHead) reason = "Current or linked release";
    else if (!row.unverified && (!row.version || !newest)) reason = "Unverified release or missing version metadata";
    else if (!row.unverified && row.product !== "zed" && !current) reason = "Cannot verify the current release";
    else if (!row.unverified && newest && compare(row, newest) >= 0) reason = row.paths.length > 1
      ? "No newer verified CLI and server pair" : "Newest known version in this channel";
    else if (!processes) {
      status = "unavailable";
      reason = "Cannot check running processes";
    } else if (processes.some(process => running(row, process))) {
      status = "busy";
      reason = "A running process may be using this release";
    }
    return { row, newest, current, status, reason };
  });
  return { results, errors };
}

export const versionsSource: HostSource = {
  id: "versions",
  async inventory(ctx, scope) {
    const start = ctx.now();
    const { results, errors } = await inspect(ctx, scope?.keys);
    const items = results.map(({ row, newest, reason }): Item => {
      const key = keyOf(row);
      const kind = row.product === "vscode-server"
        ? row.paths.length > 1 ? " Server + CLI" : row.name.startsWith("code-") ? " CLI" : " Server"
        : "";
      return {
        id: itemId("versions", key), source: "versions", key, group: row.product,
        label: labels[row.product] + kind + " " + (row.version ?? row.name),
        detail: row.version ? row.name : row.channel, paths: row.paths,
        allocatedBytes: null, gain: { kind: "exact", bytes: null }, provenance: [row.provenance],
        disabledReason: reason, threads: [], notes: reason ? [] : row.unverified ? [risk] : ["Newer installed release " + newest!.name],
        actions: reason ? [] : [{
          id: row.unverified ? "remove-unverified" : "remove",
          label: row.unverified ? "Remove unverified release" : "Remove older release",
          mode: "apply", extraConfirm: row.unverified ? risk : null, disabledReason: null,
        }],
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
    if (item.id !== itemId("versions", item.key) || (actionId !== "remove" &&
      (actionId !== "remove-unverified" || !item.key.startsWith("vscode-server:")))) {
      return refuse("unsupported", "Unknown selection");
    }
    const { results, errors } = await inspect(ctx, [item.key]);
    const result = results[0];
    if (!result) return errors.length ? refuse("unavailable", "Cannot inspect releases") : refuse("changed", "Release no longer available");
    const { row, newest, current, status, reason } = result;
    if (reason) return refuse(status, reason);
    if (actionId !== (row.unverified ? "remove-unverified" : "remove")) return refuse("unsupported", "Action does not match release");
    if (JSON.stringify(item.paths) !== JSON.stringify(row.paths)) return refuse("changed", "Release paths changed");
    return { ok: true, operation: {
      id: operationId(item.id, actionId), itemId: item.id, source: "versions", actionId,
      title: "Remove " + row.name,
      effects: row.unverified ? [risk, "Remove only these paths", ...row.paths].join("\n")
        : "Remove only the listed release paths. Keep " + newest!.name + " and all installer state.",
      steps: [{ type: "remove", root: row.root, paths: row.paths }],
      measurePaths: row.paths, extraConfirm: row.unverified ? risk : null,
      gain: item.allocatedBytes === null ? item.gain : { kind: "exact", bytes: item.allocatedBytes },
      fingerprint: JSON.stringify({ row, newest, current }),
    } };
  },
};
