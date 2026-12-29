import { access, constants, stat } from "node:fs/promises";
import { once } from "node:events";
import * as h2 from "node:http2";
import { isIP } from "node:net";
import * as tls from "node:tls";
import * as http from "node:http";
import * as https from "node:https";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

type Target = { hostname: string; port?: string; socketPath?: string; origin?: string };
type Json = Record<string, unknown>;
type Get = (route: string, query?: URLSearchParams) => Promise<Json>;

const loopback = (name: string) => name === "localhost" || name === "::1" || /^127\.\d+\.\d+\.\d+$/.test(name);

/** Only connect directly when we can honor the CLI's target and bearer policy. */
function targetFor(env: NodeJS.ProcessEnv): Target | null {
  const server = env.KATA_SERVER!;
  if (server.startsWith("unix:///")) return { hostname: "kata.invalid", socketPath: server.slice(7) };
  const bare = /^[\w.-]+:\d+$/.test(server);
  if (!bare && !/^https?:\/\/[^/]/.test(server)) return null;
  const url = new URL(bare ? "http://" + server : server);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const secure = url.protocol === "https:";
  if (!secure && (url.protocol !== "http:" || !loopback(hostname))) return null;
  if (secure && (env.SSL_CERT_FILE || env.SSL_CERT_DIR || env.HTTPS_PROXY || env.https_proxy)) return null;
  return { hostname, port: url.port || undefined, origin: secure ? url.origin : undefined };
}

// Inline credentials take precedence. Delegate file ownership checks, TOML token
// selection and autostart policy to Kata. Re-evaluate this for every logical read.
async function directAuth(env: NodeJS.ProcessEnv): Promise<boolean> {
  if (env.KATA_AUTOSTART) return false;
  if (env.KATA_AUTH_TOKEN?.trim()) return true;
  if (env.KATA_AUTH_TOKEN_FILE?.trim() || (!env.KATA_HOME && !env.HOME)) return false;
  try {
    await stat(join(env.KATA_HOME || join(env.HOME!, ".kata"), "config.toml"));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

async function projectId(get: Get, name: string): Promise<string> {
  const { project } = await get("projects/resolve", new URLSearchParams({ name }));
  const id = (project as Json)?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new Error();
  return String(id);
}

// Translate only the argument forms built by the plugins. Other commands
// (in particular status, which composes the actor locally) stay with the CLI.
async function query(get: Get, args: string[]): Promise<Json | null> {
  switch (args[0]) {
    case "projects": return args[1] === "list" ? get("projects") : null;
    case "ready": return args.join(" ") === "ready --all --json" ? get("ready") : null;
    case "list": {
      const params = new URLSearchParams({ status: "open" });
      let project: string | undefined;
      for (let i = 1; i < args.length; i++) {
        const flag = args[i];
        if (flag === "--json" || flag === "--all") continue;
        if (flag === "--include-total") { params.set("include_total", "true"); continue; }
        const value = args[++i];
        switch (flag) {
          case "--project": project = value; break;
          case "--status": params.set("status", value === "all" ? "" : value); break;
          case "--label":
          case "--no-label":
            // Cobra parses these as CSV. Leave quoted and multi-value flags to it.
            if (/[,"\n]/.test(value)) return null;
            params.append(flag === "--label" ? "label" : "exclude_label", value);
            break;
          case "--meta": case "--sort": case "--cursor": params.append(flag.slice(2), value); break;
          case "--limit": if (value !== "0") params.set("limit", value); break;
          default: return null;
        }
      }
      if (project) return get("projects/" + await projectId(get, project) + "/issues", params);
      return args[1] === "--all" ? get("issues", params) : null;
    }
    case "audit": {
      if (args[1] !== "closes" || args[2] !== "--project" || args[4] !== "--since") return null;
      return get("audit/closes", new URLSearchParams({ project_id: await projectId(get, args[3]), since: args[5] }));
    }
    case "digest": {
      if (args[1] !== "--project-id" || !/^[1-9]\d*$/.test(args[2]) || args[3] !== "--since" || !/^\d+d$/.test(args[4])) return null;
      const now = Date.now();
      const since = new Date(now - Number.parseInt(args[4]) * 86_400_000);
      return get("projects/" + args[2] + "/digest", new URLSearchParams({ since: since.toISOString(), until: new Date(now).toISOString() }));
    }
    case "show": {
      const [name, ref] = args[1].split("#");
      if (!name || /^\d+$/.test(name) || !/^[a-zA-Z0-9]+$/.test(ref)) return null;
      return get("projects/" + await projectId(get, name) + "/issues/" + ref);
    }
    default: return null;
  }
}

type Connection = { session: h2.ClientHttp2Session; retire: () => void };

// TLS setup belongs to the pool. Cancelling a read cancels only its stream.
// A negotiated HTTP/1.1 origin uses the regular keep-alive agent.
class Sessions {
  // Keep only the current handshake for an origin. Late close events from
  // a replaced session must never evict its successor.
  private readonly pending = new Map<string, Promise<Connection | null>>();

  forOrigin(origin: string, hostname: string, port: number) {
    const current = this.pending.get(origin);
    if (current) return current;
    const forget = () => {
      if (this.pending.get(origin) === opening) this.pending.delete(origin);
    };
    const opening = this.open(origin, hostname, port, forget);
    this.pending.set(origin, opening);
    opening.catch(forget);
    return opening;
  }

  private async open(origin: string, host: string, port: number, forget: () => void) {
    const socket = tls.connect({
      host, port, servername: isIP(host) ? undefined : host, rejectUnauthorized: true,
      ALPNProtocols: ["h2", "http/1.1"],
    });
    try {
      // The shortest configured watchdog is 5 s. Even a stalled handshake
      // must leave the CLI time to make its own connection attempt.
      await once(socket, "secureConnect", { signal: AbortSignal.timeout(2000) });
    } catch (error) {
      socket.destroy();
      throw error;
    }
    if (socket.alpnProtocol !== "h2") {
      socket.destroy();
      return null;
    }
    const session = h2.connect(origin, { createConnection: () => socket, settings: { enablePush: false } });
    session.on("error", forget).once("goaway", forget).once("close", forget);
    session.setTimeout(60_000, () => session.close());
    // Stop assigning streams immediately. Graceful close lets unrelated
    // streams finish or reach their own deadlines before destroying the socket.
    return { session, retire: () => { forget(); session.close(); } };
  }

  close() {
    for (const opening of this.pending.values()) void opening.then(connection => connection?.session.destroy(), () => {});
    this.pending.clear();
  }
}

type ReadOptions = {
  executable: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  schema: { safeParse: (raw: unknown) => { success: boolean } };
};

/** A plugin owns one keep-alive pool. Only sockets are shared, never headers,
 * health results, project IDs, response promises or failures. The caller holds a queue
 * slot through the whole sequence, including any CLI fallback. */
export class KataHttp {
  private readonly sessions = new Sessions();
  private readonly plain = new http.Agent({ keepAlive: true, maxSockets: 4, timeout: 60_000 });
  private readonly tls = new https.Agent({ keepAlive: true, maxSockets: 4, timeout: 60_000 });

  close() {
    this.sessions.close();
    this.plain.destroy();
    this.tls.destroy();
  }

  /** A null result asks the caller to use the CLI and its normal diagnostics.
   * Never pass HTTP errors (including headers, bodies and URLs) to the caller. */
  async read(args: string[], options: ReadOptions): Promise<Json | null> {
    const { executable, env, timeoutMs, signal, maxBytes } = options;
    if (basename(executable) !== "kata" || !["list", "ready", "projects", "audit", "show", "digest"].includes(args[0])) return null;
    // Bound the whole sequence, including health on an idle connection and
    // a body that stalls after headers. Reserve at least half for the CLI.
    const deadline = AbortSignal.timeout(Math.min(5000, Math.floor(timeoutMs / 2)));
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      await access(executable, constants.X_OK);
      const target = targetFor(env);
      if (!target || !await directAuth(env)) return null;
      const token = env.KATA_AUTH_TOKEN?.trim();
      const headers: Record<string, string> = { "accept-encoding": "gzip" };
      if (token) headers.authorization = "Bearer " + token;
      const get: Get = async (route, params) => {
        const path = "/api/v1/" + route + (params ? "?" + params : "");
        stop.throwIfAborted();
        const connection = target.origin ? await this.sessions.forOrigin(target.origin, target.hostname, Number(target.port || 443)) : null;
        stop.throwIfAborted();
        try {
          return await this.request(target, path, headers, stop, maxBytes, connection?.session);
        } catch (error) {
          // HTTP/1.1 abort already destroys the affected socket. On HTTP/2
          // an abort alone resets just the stream on a potentially dead path.
          if (deadline.aborted && !signal?.aborted) connection?.retire();
          throw error;
        }
      };
      const health = await get("health");
      // Check before every read. Older daemons may silently ignore filters.
      if (health.ok !== true || health.api_schema_version !== "0.130.0") return null;
      const result = await query(get, args);
      if (!result) return null;
      // The CLI decoders allow these to be omitted by older versions. In
      // this schema they are required and defaulting them can hide data.
      if (args[0] === "digest" && !Array.isArray(result.actors)) return null;
      if (args[0] === "list" && (typeof result.complete !== "boolean" || typeof result.truncated !== "boolean")) return null;
      const raw = { ...result, kata_api_version: 1 };
      return options.schema.safeParse(raw).success ? raw : null;
    } catch {
      signal?.throwIfAborted();
      return null;
    }
  }

  private async request(target: Target, path: string, headers: Record<string, string>, stop: AbortSignal, maxBytes: number, session?: h2.ClientHttp2Session): Promise<Json> {
    let response: h2.ClientHttp2Stream | http.IncomingMessage;
    let status: number | undefined;
    let encoding: string | string[] | undefined;
    if (session) {
      const stream = session.request({
        ":method": "GET", ":scheme": "https", ":authority": new URL(target.origin!).host, ":path": path, ...headers,
      }, { signal: stop });
      response = stream;
      const head = await new Promise<h2.IncomingHttpHeaders & h2.IncomingHttpStatusHeader>((resolve, reject) => {
        stream.once("response", resolve).on("error", reject).once("close", () => reject(new Error()));
      });
      status = head[":status"];
      encoding = head["content-encoding"];
    } else {
      const transport = target.origin ? https : http;
      const agent = target.origin ? this.tls : this.plain;
      response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        transport.get({ ...target, agent, path, headers, signal: stop, rejectUnauthorized: true }, resolve).on("error", reject);
      });
      status = response.statusCode;
      encoding = response.headers["content-encoding"];
    }
    // No redirects, even to another path on this host.
    if (status !== 200) { response.destroy(); throw new Error(); }
    const chunks: Buffer[] = [];
    let bytes = 0;
    const consume = async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > maxBytes) throw new Error();
        chunks.push(chunk);
      }
    };
    if (encoding === "gzip") await pipeline(response, createGunzip(), consume, { signal: stop });
    else await pipeline(response, consume, { signal: stop });
    const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!data || typeof data !== "object" || Array.isArray(data) || data.error) throw new Error();
    return data;
  }
}
