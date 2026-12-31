import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, hostSignals } from "./contract.ts";
import { run, inspectRepository, repositoryIdentity, locateWorktree, planWorktree, createWorktree, copyIncluded, inspectWorktree, removeWorktree, branchState, deleteBranch, mergedBranches, githubPullRequest } from "./worktrees.ts";

export default experimental_defineHostEntry({
  contract: hostContract, experimental_signals: hostSignals,
  handlers: {
    async probe({ executable }, context) {
      if (process.platform === "win32") return { available: false, message: "gt Worktrees currently supports Linux and macOS." };
      try {
        const message = (await run(executable, ["--version"], undefined, context.signal)).trim();
        return { available: true, message };
      } catch (error) { return { available: false, message: error instanceof Error ? error.message : String(error) }; }
    },
    inspectRepository: (input, context) => inspectRepository(input, context.signal),
    repositoryIdentity: input => repositoryIdentity(input),
    locate: (input, context) => locateWorktree(input, context.signal),
    plan: (input, context) => planWorktree(input, context.signal),
    create: ({ plan, operationId }, context) => createWorktree(plan, context.signal,
      text => { void context.experimental_emitSignal("progress", { operationId, text }).catch(() => {}); }),
    copyIncluded: (input, context) => copyIncluded(input, context.signal),
    inspectWorktree: (input, context) => inspectWorktree(input, context.signal),
    removeWorktree: (input, context) => removeWorktree(input, context.signal),
    branchState: (input, context) => branchState(input, context.signal),
    deleteBranch: (input, context) => deleteBranch(input, context.signal),
    mergedBranches: (input, context) => mergedBranches(input, context.signal),
    githubPullRequest: (input, context) => githubPullRequest(input, context.signal),
  },
});
