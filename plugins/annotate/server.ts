import { experimental_PluginRpcRefusal as Refusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { hostContract, refsContract, resolved, type RefFile } from "./refs.ts";

type Checkout = { projectId: string; environmentId: string } | { projectId: string; hostId: string };
type Place = { hostId: string; path: string };
// A fetch can take a while on a slow network.
const compareTimeout = 2 * 60_000;
const offline = (machine: string) => new Refusal({ code: "conflict", message: `${machine} is offline. Try again when it is back.` });

// Thread reviews live entirely in the bb client. The project browser needs the
// server only to compare refs, which the plugin's host entry does with git on
// a machine that has the project's repository.
export default function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });

  // The selected checkout, then the project's own checkout on each other machine.
  async function places(checkout: Checkout, signal?: AbortSignal) {
    const { sources } = await bb.sdk.projects.get({ projectId: checkout.projectId, signal });
    const selected = "environmentId" in checkout
      ? await bb.sdk.environments.get({ environmentId: checkout.environmentId, signal })
      : sources.find(source => source.hostId === checkout.hostId);
    const list: Place[] = [];
    for (const { hostId, path } of [...selected ? [selected] : [], ...sources]) {
      if (path && !list.some(item => item.hostId === hostId)) list.push({ hostId, path });
    }
    const hosts = new Map((await bb.sdk.hosts.list({ signal })).map(item => [item.id, item]));
    const name = (hostId: string) => hosts.get(hostId)?.name ?? "The checkout’s machine";
    const online = list.filter(item => hosts.get(item.hostId)?.status === "connected");
    return { selected: selected?.path ? list[0] : null, list, online, name };
  }

  // Report a machine that went away during the call as offline.
  async function reach<T>(hostId: string, machine: string, signal: AbortSignal | undefined, call: () => Promise<T>) {
    try {
      return await call();
    } catch (error) {
      if (signal?.aborted || error instanceof Refusal) throw error;
      const now = await bb.sdk.hosts.get({ hostId, signal }).catch(() => null);
      if (now?.status !== "connected") throw offline(machine);
      throw new Refusal({ code: "conflict",
        message: `Could not reach ${machine}: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  bb.rpc.register(refsContract, {
    async diffRefs({ checkout, from, to }, { experimental_signal: signal }) {
      const { selected, list, online, name } = await places(checkout, signal);
      let target: Place | undefined;
      // Only the checkout's own machine has its working tree. Commits can come
      // from the first machine online that has the project.
      if ("worktree" in from || "worktree" in to) {
        if (!selected) throw new Refusal({ code: "not_found", message: "This checkout has no folder." });
        if (!online.includes(selected)) {
          throw new Refusal({ code: "conflict",
            message: `${name(selected.hostId)} is offline. Comparing with the current worktree needs this checkout’s machine.` });
        }
        target = selected;
      } else {
        target = online[0];
        if (!target) {
          throw new Refusal({ code: "conflict", message: list.length
            ? `Every machine with this project is offline (${list.map(item => name(item.hostId)).join(", ")}). Try again when one is back.`
            : "This project has no checkout to compare refs in." });
        }
      }
      const { hostId, path } = target;
      // A long list takes several replies. Later ones compare the same commits.
      const files: RefFile[][] = [];
      let sides = { from, to };
      for (let after: string | null = null; ;) {
        const result = await reach(hostId, name(hostId), signal,
          () => host.call("diff", { path, ...sides, after }, { hostId, signal, timeoutMs: compareTimeout }));
        if (!result.ok) throw new Refusal({ code: "invalid", message: result.message });
        files.push(result.files);
        if (!result.more) return { from: result.from, to: result.to, files: files.flat(), hostId, machine: name(hostId) };
        sides = { from: resolved(result.from), to: resolved(result.to) };
        after = result.files.at(-1)!.path;
      }
    },

    async refPatch({ checkout, hostId, ...file }, { experimental_signal: signal }) {
      const { list, name } = await places(checkout, signal);
      const place = list.find(item => item.hostId === hostId);
      if (!place) throw new Refusal({ code: "not_found", message: "This checkout is no longer on that machine. Compare again." });
      const result = await reach(hostId, name(hostId), signal,
        () => host.call("patch", { checkout: place.path, file }, { hostId, signal, timeoutMs: compareTimeout }));
      if (!result.ok) throw new Refusal({ code: "invalid", message: result.message });
      return { patch: result.patch };
    },

    // Suggestions come from the checkout's machine, else the first one online.
    async refSuggestions({ checkout }, { experimental_signal: signal }) {
      const { selected, online, name } = await places(checkout, signal);
      const target = selected && online.includes(selected) ? selected : online[0];
      if (!target) throw new Refusal({ code: "conflict", message: "Every machine with this project is offline." });
      const { hostId, path } = target;
      return reach(hostId, name(hostId), signal, () => host.call("suggestions", { path }, { hostId, signal }));
    },
  });
}
