# Repository instructions

- Use the root `Justfile` for repository tooling and plugin management. Run `just` to list recipes. Recipes that accept an optional plugin name run for every registered plugin when the name is omitted.
- Keep plugin tests small and focused on the happy path through the plugin's normal entry point. Extend existing coverage first and add regression cases only for behavior that needs them.
- Keep each plugin in its own directory under `plugins/`. Register it in `.bb/plugins.json` and list it in the root README.
- Keep plugins user-independent, even ones built for your own workflow. Make user- or machine-specific values (computer or host names, the user's project or repository names, absolute local paths, accounts) plugin settings with neutral defaults; never hard-code and commit them. Examples use placeholders and tests use fictional values.
