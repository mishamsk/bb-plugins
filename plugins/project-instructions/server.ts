import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { instructionsSchema, maxLength, rpcContract } from "./contract.ts";

const projectOption = { type: "string", required: true, description: "Project ID, from `bb project list`" } as const;
const jsonOption = { type: "boolean", description: "Emit machine-readable JSON" } as const;

export default function plugin(bb: BbPluginApi) {
  // SQLite rather than kv: contributeInstructions is synchronous.
  const db = bb.storage.database();
  bb.storage.migrate(db, ["CREATE TABLE instructions (project_id TEXT PRIMARY KEY, text TEXT NOT NULL)"]);
  const select = db.prepare<[string], { text: string }>("SELECT text FROM instructions WHERE project_id = ?");
  const upsert = db.prepare<[string, string]>(
    "INSERT INTO instructions (project_id, text) VALUES (?, ?) ON CONFLICT (project_id) DO UPDATE SET text = excluded.text");
  const remove = db.prepare<[string]>("DELETE FROM instructions WHERE project_id = ?");

  const read = (projectId: string) => select.get(projectId)?.text ?? "";
  async function save(projectId: string, text: string) {
    if (text.trim()) {
      await bb.sdk.projects.get({ projectId }); // refuses an unknown project ID
      upsert.run(projectId, text);
    } else {
      remove.run(projectId);
    }
    bb.rpc.experimental_invalidate(["instructions"]);
  }

  bb.agents.contributeInstructions(({ projectId }) => read(projectId) || null);

  bb.rpc.register(rpcContract, {
    async list() {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      return projects.map(({ id, name }) => ({ id, name, instructions: read(id) }));
    },
    async save({ projectId, instructions }) {
      await save(projectId, instructions);
      return null;
    },
  });

  bb.cli.register(defineCli({
    name: "project-instructions",
    summary: "Read and update the extra instructions agents get in one project",
    description: "Changes reach new sessions. Run `bb thread clear <id>` to apply them to an existing idle thread.",
    commands: {
      show: cliCommand({
        summary: "Print a project's instructions",
        options: { project: projectOption, json: jsonOption },
        run({ options }) {
          const instructions = read(options.project);
          return { exitCode: 0, stdout: options.json ? JSON.stringify({ projectId: options.project, instructions }) : instructions };
        },
      }),
      set: cliCommand({
        summary: "Replace a project's instructions",
        positionals: [{ name: "text", required: true,
          description: `Replacement text as one quoted argument, at most ${maxLength} characters; for a file, pass "$(cat file.md)"` }],
        options: { project: projectOption },
        async run({ options, positionals }) {
          const parsed = instructionsSchema.safeParse(positionals.text);
          if (!parsed.success) throw new PluginCliError(parsed.error.issues[0]!.message, { code: "invalid_instructions" });
          if (!parsed.data.trim()) {
            throw new PluginCliError("the text is empty", {
              code: "invalid_instructions", hint: `Run \`bb project-instructions clear --project ${options.project}\` to remove the instructions.` });
          }
          await save(options.project, parsed.data);
          return { exitCode: 0, stdout: "Project instructions updated" };
        },
      }),
      clear: cliCommand({
        summary: "Remove a project's instructions",
        options: { project: projectOption },
        async run({ options }) {
          await save(options.project, "");
          return { exitCode: 0, stdout: "Project instructions cleared" };
        },
      }),
    },
  }));
}
