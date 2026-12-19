import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ProductId } from "../../shared/model.ts";
import type { HostContext } from "../../shared/source.ts";

export type Release = {
  product: ProductId;
  channel: string;
  name: string;
  root: string;
  paths: string[];
  version: string | null;
  identity: string[];
  current: string | null;
  provenance: string;
};

const triplet = /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;

export function compare(a: Release, b: Release) {
  const left = a.version!.split(".").map(Number);
  const right = b.version!.split(".").map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

async function info(path: string) {
  return lstat(path, { bigint: true }).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

async function identity(path: string, kind: "dir" | "binary" | "metadata") {
  const stat = await info(path);
  if (!stat || (kind === "dir" ? !stat.isDirectory() : !stat.isFile())) return null;
  if (kind === "binary" && (!stat.size || !(stat.mode & 0o111n) || stat.nlink !== 1n)) return null;
  if (kind === "metadata" && stat.size > 1024n * 1024n) return null;
  return [stat.dev, stat.ino, stat.ctimeNs].join(":");
}

async function metadata(path: string) {
  if (!await identity(path, "metadata")) return null;
  const text = await readFile(path, "utf8");
  try { return JSON.parse(text) as unknown; } catch { return null; }
}

// Only descend through actual directories below the host's home.
async function children(home: string, ...parts: string[]) {
  let path = home;
  for (const part of parts) {
    path = join(path, part);
    if (!await identity(path, "dir")) return [];
  }
  return (await readdir(path)).sort();
}

async function codex(home: string): Promise<Release[]> {
  const parts = [".codex", "packages", "standalone", "releases"];
  const names = await children(home, ...parts);
  if (!names.length) return [];
  const root = join(home, ...parts);
  const link = join(root, "..", "current");
  const target = (await info(link))?.isSymbolicLink() ? await realpath(link).catch(() => null) : null;
  const releases: Release[] = [];
  for (const name of names) {
    const path = join(root, name);
    const dir = await identity(path, "dir");
    if (!dir) continue;
    const match = /^(\d+\.\d+\.\d+)-((?:x86_64|aarch64)-(?:apple-darwin|unknown-linux-(?:gnu|musl)))$/.exec(name);
    const bin = await identity(join(path, "bin"), "dir");
    const exe = bin && await identity(join(path, "bin", "codex"), "binary");
    const manifest = await metadata(join(path, "codex-package.json"));
    const valid = match && triplet.test(match[1]) && exe && manifest && typeof manifest === "object"
      && "version" in manifest && manifest.version === match[1]
      && "target" in manifest && manifest.target === match[2]
      && "entrypoint" in manifest && manifest.entrypoint === "bin/codex"
      && (await readdir(path)).every(entry => ["bin", "codex", "codex-package.json", "codex-path", "codex-resources"].includes(entry));
    releases.push({
      product: "codex", channel: match?.[2] ?? "unknown", name, root, paths: [path],
      version: valid ? match[1] : null, identity: [dir, exe ?? ""], current: null,
      provenance: "Codex standalone releases, codex-package.json and current link",
    });
  }
  const current = releases.find(row => row.paths[0] === target && row.version);
  for (const row of releases) if (current?.channel === row.channel) row.current = current.name;
  return releases;
}

// VS Code's LRU tracks use, not release order. Match CLI and server by commit
// and use the server package version for ordering. Never sort commit hashes.
async function vscode(home: string, channel: "Stable" | "Insiders"): Promise<Release[]> {
  const folder = channel === "Stable" ? ".vscode-server" : ".vscode-server-insiders";
  const root = join(home, folder);
  const entries = await children(home, folder);
  const servers = join(root, "cli", "servers");
  const builds = await children(home, folder, "cli", "servers");
  const lru = builds.includes("lru.json") ? await metadata(join(servers, "lru.json")) : null;
  const current = Array.isArray(lru) && typeof lru[0] === "string" ? lru[0] : null;
  const rows: Release[] = [];
  const cli = new Set(entries.filter(name => /^code-[a-f0-9]{40}$/.test(name)));
  for (const name of builds) {
    if (!name.startsWith(channel + "-")) continue;
    const path = join(servers, name);
    const dir = await identity(path, "dir");
    if (!dir) continue;
    const commit = name.slice(channel.length + 1);
    const server = join(path, "server");
    const nested = await identity(server, "dir");
    const exe = nested && await identity(join(server, "node"), "binary");
    const product = exe && await metadata(join(server, "product.json"));
    const pkg = exe && await metadata(join(server, "package.json"));
    const raw = pkg && typeof pkg === "object" && "version" in pkg && typeof pkg.version === "string" ? pkg.version : "";
    const version = channel === "Insiders" ? raw.replace(/-insider$/, "") : raw;
    const valid = /^[a-f0-9]{40}$/.test(commit) && triplet.test(version)
      && product && typeof product === "object" && "commit" in product && product.commit === commit
      && (!("quality" in product) || product.quality === (channel === "Stable" ? "stable" : "insider"))
      && (await readdir(path)).length === 1 && !await info(join(server, ".git"));
    const paths = [path];
    const ids = [dir, nested ?? "", exe ?? ""];
    const file = "code-" + commit;
    if (cli.delete(file)) {
      const binary = await identity(join(root, file), "binary");
      if (binary) {
        paths.push(join(root, file));
        ids.push(binary);
      }
    }
    rows.push({
      product: "vscode-server", channel, name, root, paths, identity: ids,
      version: valid ? version : null, current,
      provenance: "VS Code cli/servers, lru.json, product commit and package version",
    });
  }
  for (const name of cli) {
    const path = join(root, name);
    if (await identity(path, "binary")) rows.push({
      product: "vscode-server", channel, name, root, paths: [path], identity: [],
      version: null, current, provenance: "VS Code CLI without a matching installed server",
    });
  }
  return rows;
}

// Zed ships its desktop CLI with the app. Remote installs use one executable
// per channel/version in .zed_server and have no installer current pointer.
async function zed(home: string): Promise<Release[]> {
  const root = join(home, ".zed_server");
  const names = await children(home, ".zed_server");
  const rows: Release[] = [];
  const linked = new Set<string>();
  for (const name of names) {
    const path = join(root, name);
    if ((await info(path))?.isSymbolicLink()) {
      linked.add(await realpath(path).catch(() => ""));
      continue;
    }
    if (!name.startsWith("zed-remote-server-")) continue;
    const exe = await identity(path, "binary");
    if (!exe) continue;
    const match = /^zed-remote-server-(stable|preview)-(.+)$/.exec(name);
    rows.push({
      product: "zed", channel: match?.[1] ?? "unknown", name, root, paths: [path],
      identity: [exe], version: match && triplet.test(match[2]) ? match[2] : null,
      current: null, provenance: "Zed remote server executable and release channel",
    });
  }
  for (const row of rows) if (linked.has(row.paths[0])) row.current = row.name;
  return rows;
}

export const layouts: [ProductId, (home: string) => Promise<Release[]>][] = [
  ["codex", codex], ["vscode-server", home => vscode(home, "Stable")],
  ["vscode-server", home => vscode(home, "Insiders")], ["zed", zed],
];

export async function discover(ctx: HostContext, keys?: readonly string[]) {
  const rows: Release[] = [];
  const errors: string[] = [];
  for (const [product, read] of layouts) {
    if (ctx.isDisabled(product) || (keys && !keys.some(key => key.startsWith(product + ":")))) continue;
    ctx.signal.throwIfAborted();
    try { rows.push(...await read(await realpath(ctx.home))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(product);
    }
  }
  return { rows, errors };
}
