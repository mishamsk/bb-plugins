import { spawn } from "node:child_process";
import type { Runner } from "../shared/source.ts";

/**
 * Runs an argv list directly, never through a shell, in its own process group so a timeout or
 * cancellation stops the whole tree. Output past `maxOutputBytes` per stream is dropped.
 */
export const spawnRunner: Runner = (argv, options) => new Promise((resolve, reject) => {
  if (argv.length === 0 || !argv[0]!.startsWith("/")) { reject(new Error("The executable must be an absolute path")); return; }
  let child;
  try {
    child = spawn(argv[0]!, argv.slice(1), {
      cwd: options.cwd, env: { ...options.env }, stdio: ["ignore", "pipe", "pipe"], detached: true, shell: false,
    });
  } catch (error) { reject(error); return; }
  const out: Buffer[] = [], err: Buffer[] = [];
  let outBytes = 0, errBytes = 0, timedOut = false;
  const keep = (chunks: Buffer[], size: number, chunk: Buffer) => {
    const room = options.maxOutputBytes - size;
    if (room > 0) chunks.push(room >= chunk.length ? chunk : chunk.subarray(0, room));
    return size + chunk.length;
  };
  child.stdout!.on("data", (chunk: Buffer) => { outBytes = keep(out, outBytes, chunk); });
  child.stderr!.on("data", (chunk: Buffer) => { errBytes = keep(err, errBytes, chunk); });
  const kill = () => {
    try { if (child.pid) process.kill(-child.pid, "SIGTERM"); } catch { /* already gone */ }
    setTimeout(() => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } }, 3000).unref();
  };
  const timer = setTimeout(() => { timedOut = true; kill(); }, options.timeoutMs);
  const onAbort = () => kill();
  options.signal.addEventListener("abort", onAbort, { once: true });
  child.on("error", error => { clearTimeout(timer); options.signal.removeEventListener("abort", onAbort); reject(error); });
  child.on("close", (exitCode, signal) => {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onAbort);
    resolve({ exitCode, signal, timedOut, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
  });
});

/** The last `bytes` of a text, for bounded reports. */
export function tail(text: string, bytes: number): string {
  return text.length <= bytes ? text : `…${text.slice(text.length - bytes)}`;
}
