import { definePluginApp, type PluginEnvironmentProviderInputsProps } from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";

type Inputs = { branch: string; baseBranch: string; requireExisting: boolean };

function WorktreeInputs({ value, onChange }: PluginEnvironmentProviderInputsProps) {
  const initial = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  // Kept locally: a blocked report leaves `value` at the last ready inputs.
  const [inputs, setInputs] = useState<Inputs>({
    branch: typeof initial.branch === "string" ? initial.branch : "",
    baseBranch: typeof initial.baseBranch === "string" ? initial.baseBranch : "",
    requireExisting: initial.requireExisting === true,
  });
  const update = (next: Partial<Inputs>) => setInputs(current => ({ ...current, ...next }));
  useEffect(() => {
    onChange(inputs.requireExisting && !inputs.branch.trim()
      ? { status: "blocked", reason: "Enter the existing branch to check out." }
      : { status: "ready", value: inputs });
  }, [inputs]);
  return <details className="text-sm">
    <summary className="cursor-pointer text-muted-foreground">gt worktree options</summary>
    <div className="grid gap-3 py-3">
      <label className="grid gap-1">Branch name
        <input className="rounded-md border border-border bg-background px-3 py-2" value={inputs.branch}
          placeholder={inputs.requireExisting ? "Existing local or remote branch" : "Automatic"} onChange={event => update({ branch: event.target.value })} />
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={inputs.requireExisting} onChange={event => update({ requireExisting: event.target.checked })} />
        Must already exist (check out a local or remote branch; never create one)
      </label>
      <label className="grid gap-1">Starting revision
        <input className="rounded-md border border-border bg-background px-3 py-2 disabled:opacity-50" value={inputs.baseBranch}
          disabled={inputs.requireExisting} placeholder="Repository default" onChange={event => update({ baseBranch: event.target.value })} />
      </label>
      <p className="text-xs text-muted-foreground">Existing branches are reused. Worktrees bb creates are removed after the thread is archived.</p>
    </div>
  </details>;
}
export default definePluginApp(app => {
  app.slots.experimental_environmentProviderInputs({ environmentProviderId: "gt-worktree", component: WorktreeInputs });
});
