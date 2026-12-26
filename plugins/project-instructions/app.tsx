import { definePluginApp, experimental_useRpcMutation, experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { maxLength, rpcContract } from "./contract.ts";

const button = "h-8 cursor-pointer rounded-md px-3 text-xs font-medium focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50";
const field = "rounded-md border border-input bg-background text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

function ProjectInstructions() {
  const projects = experimental_useRpcQuery({ contract: rpcContract, method: "list", input: null });
  const save = experimental_useRpcMutation({
    contract: rpcContract,
    method: "save",
    optimistic: ({ projectId, instructions }, cache) => cache.update("list", null, current =>
      current.map(project => project.id === projectId ? { ...project, instructions: instructions.trim() ? instructions : "" } : project)),
  });
  const [selected, setSelected] = useState<string | null>(null);
  // Unsaved text by project ID, so switching projects keeps it.
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  if (!projects.data) {
    return projects.error
      ? <p role="alert" className="text-sm text-destructive">Couldn't load projects: {projects.error.message}</p>
      : <p className="text-sm text-muted-foreground">Loading…</p>;
  }
  const project = projects.data.find(({ id }) => id === selected) ?? projects.data[0];
  if (!project) return <p className="text-sm text-muted-foreground">No projects yet.</p>;

  const text = drafts[project.id] ?? project.instructions;
  const store = async (instructions: string) => {
    try {
      await save.mutate({ projectId: project.id, instructions });
    } catch {
      return; // shown from save.error, with the draft kept
    }
    // Keep anything typed while the save was running.
    setDrafts(({ [project.id]: draft, ...rest }) =>
      draft === undefined || draft === text ? rest : { ...rest, [project.id]: draft });
  };

  return <div className="space-y-3">
    <label className="flex flex-wrap items-center gap-2 text-sm">Project
      <select className={`${field} h-8 min-w-0 px-2`} value={project.id}
        onChange={event => { save.reset(); setSelected(event.target.value); }}>
        {projects.data.map(({ id, name, instructions }) =>
          <option key={id} value={id}>{instructions ? `${name} (set)` : name}</option>)}
      </select>
    </label>
    <textarea className={`${field} block min-h-48 w-full px-3 py-2 font-mono text-xs`} aria-label={`Instructions for ${project.name}`}
      placeholder="No extra instructions for this project" maxLength={maxLength} value={text}
      onChange={event => { const { value } = event.target; setDrafts(current => ({ ...current, [project.id]: value })); }} />
    <div className="flex items-center gap-2">
      <button type="button" className={`${button} bg-foreground text-background hover:bg-foreground/90`}
        disabled={save.isPending || text === project.instructions} onClick={() => void store(text)}>Save</button>
      <button type="button" className={`${button} border border-input hover:bg-state-hover`}
        disabled={save.isPending || !project.instructions} onClick={() => void store("")}>Clear</button>
      {save.error ? <p role="alert" className="text-xs text-destructive">Couldn't save: {save.error.message}</p> : null}
    </div>
  </div>;
}

export default definePluginApp(app => {
  app.slots.settingsSection({
    id: "project-instructions",
    title: "Instructions by project",
    description: "Added to every new agent session in the project. Existing threads keep the instructions they started with until you clear their context.",
    component: ProjectInstructions,
  });
});
