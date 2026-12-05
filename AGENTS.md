# Repository instructions

- Use the root `Justfile` for repository tooling and plugin management. Run `just` to list recipes. Recipes that accept an optional plugin name run for every registered plugin when the name is omitted.
- Keep plugin tests small and focused on the happy path through the plugin's normal entry point. Extend existing coverage first and add regression cases only for behavior that needs them.
- Keep each plugin in its own directory under `plugins/`. Register it in `.bb/plugins.json` and list it in the root README.
- Plugins are public and user-independent. Plugin code, docs, skills, tests, fixtures, defaults and examples contain no private details: personal names, machine or host names, absolute user paths, account logins, emails, tokens or secrets, internal hostnames or URLs, a specific user's project or tracker names, or employer- or work-specific references.
- Make anything user-specific a plugin setting (`bb plugin config`) with a neutral or empty default; never hard-code it. Examples use placeholders such as `YOUR_GITHUB_LOGIN`, `<project-id>` and `/absolute/path/to/gt`.
- The only exception is publication metadata that identifies the publisher: `package.json` `author` and `repository`, the `Author:` lines in a plugin's README and CHANGELOG, the `LICENSE` copyright, and the marketplace name in `.bb/plugins.json`. Nothing else may name the publisher.
