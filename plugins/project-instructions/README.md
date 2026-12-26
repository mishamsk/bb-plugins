# Project instructions for BB

Author: [mishamsk](https://github.com/mishamsk)

Store extra agent instructions for each BB project. BB adds a project's text to
the instructions of every new agent session in that project: with any provider,
on any connected machine, and in any environment, including worktrees. Other
projects get nothing, and the plugin adds no text of its own.

The text stays in the plugin's database on the BB server, never in Git. Use it
for what you don't want to commit to the repository's `AGENTS.md` or
`CLAUDE.md`. It is stored as plain text and sent to the model, so don't put
secrets in it.

## Set instructions

Open the plugin's page in BB's **Settings**, choose a project, edit the text and
select **Save**. **Clear** removes it. Projects with saved text are marked
`(set)`. BB 0.52 has no place for plugins on a project's own settings page.

From the CLI, with the project ID from `bb project list`:

```sh
bb project-instructions show --project <project-id>
bb project-instructions set --project <project-id> -- "$(cat instructions.md)"
bb project-instructions clear --project <project-id>
```

`set` replaces the whole text. The `--` allows text that starts with a dash,
such as a bullet list. Each project can have up to 32,768 characters.

## Applying a change

Instructions are fixed when an agent session starts. After a change, running
threads keep the text they started with. Start a new thread, or clear an idle
thread's context so that its next message starts a new session:

```sh
bb thread clear <thread-id>
```

## Development

From the repository root, run `just deps project-instructions`,
`just check project-instructions` and `just build project-instructions`.
