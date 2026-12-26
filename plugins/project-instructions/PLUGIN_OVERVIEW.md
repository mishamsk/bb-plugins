Give agents extra instructions in one project without committing them to its repository. BB adds a project's text to every new agent session there, with any provider and on any connected machine. Other projects get nothing.

## Set instructions

Open the plugin's page in **Settings**, choose a project, edit the text and select **Save**. **Clear** removes it. Agents and scripts can use `bb project-instructions show`, `set` and `clear`.

The text is stored on your BB server and sent to the model, so don't put secrets in it.

## Applying a change

Instructions are fixed when an agent session starts. Start a new thread, or run `bb thread clear <thread-id>` on an idle thread, to pick up a change.
