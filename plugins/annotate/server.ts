import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { experimental_PluginRpcRefusal as Refusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { refsContract, splitPatches } from "./refs.ts";

const run = promisify(execFile);

// Thread reviews live entirely in the bb client. The project browser needs the
// server only to compare two refs, with read-only git commands.
export default function plugin(bb: BbPluginApi) {
  bb.rpc.register(refsContract, {
    async diffRefs({ checkout, from, to }, { experimental_signal: signal }) {
      const { hostId, path: cwd } = "environmentId" in checkout
        ? await bb.sdk.environments.get({ environmentId: checkout.environmentId, signal })
        : (await bb.sdk.projects.get({ projectId: checkout.projectId, signal })).sources
          .find(source => source.hostId === checkout.hostId) ?? { hostId: checkout.hostId, path: null };
      if (!cwd) throw new Refusal({ code: "not_found", message: "This checkout has no folder." });
      if (hostId !== (await bb.sdk.system.config()).primaryHostId) {
        throw new Refusal({ code: "invalid",
          message: "This checkout is on another machine. Refs can only be compared on the bb server’s machine." });
      }

      async function git(...args: string[]) {
        const { stdout } = await run("git", args, {
          cwd: cwd!, signal, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
        });
        return stdout;
      }
      async function commit(ref: string) {
        const message = `“${ref}” is not a commit in this checkout.`;
        if (ref.startsWith("-")) throw new Refusal({ code: "invalid", message });
        try {
          return (await git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`)).trim();
        } catch (error) {
          const { stderr } = error as { stderr?: string };
          throw new Refusal({ code: "invalid",
            message: stderr?.includes("not a git repository") ? "This checkout is not a Git repository."
              : stderr ? message : `Could not run git in ${cwd}.` });
        }
      }

      const [a, b] = [await commit(from), await commit(to)];
      // A fixed layout and no external programs, whatever the user's git config
      // says. --relative keeps to the checkout if it is a repository subfolder.
      const diff = (...args: string[]) => git("diff", "--no-color", "--no-ext-diff", "--no-textconv",
        "--submodule=short", "--src-prefix=a/", "--dst-prefix=b/", "--relative", ...args, a, b, "--");
      try {
        return { from: a, to: b, files: splitPatches(await diff("--name-status", "-z"), await diff("--patch")) };
      } catch (error) {
        if ((error as { code?: string }).code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw error;
        throw new Refusal({ code: "invalid", message: "This diff is larger than 32 MB. Compare closer refs." });
      }
    },
  });
}
