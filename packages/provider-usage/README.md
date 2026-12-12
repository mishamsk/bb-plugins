# Provider usage (shared)

Reading bb's provider-usage contract (`provider-usage.v1.listResources` and
`provider-usage.v1.getResource`, published by every plugin that reports
provider usage), for two plugins in this repository:

- [Mission control](../../plugins/mission-control) reads every account for its
  usage cards and limit banner, with the response schemas and machine matching
  from here;
- the [Kata task view](../../plugins/kata-task-view) asks `readProviderLimit`
  whether the provider set in `decisionNotifyProvider` is at its usage limit,
  to queue Reply's message until the limit resets.

`index.ts` holds the RPC names, `usageSchemas(z)` (the response schemas, built
from the caller's zod), `onMachine` (a host-scoped resource on a bb machine,
by id or name), and the limit rules: an account is limited while any window
is at 100% or more, until the last of those windows resets (`windowsLimit`); a
provider is limited only when every account that reports usage is, until the
first of them is free (`combineLimits`); a full window without a reset time,
or no successful reading, is `unknown`.

It is source only, with no dependencies: `zod` is passed in and
`@get-bb/plugin-sdk` is a type import, so each plugin's `tsconfig.json`
(`preserveSymlinks`) resolves their types from the plugin, and each plugin's
build bundles this code. Change a schema here only in ways both plugins can
read, and rebuild both.
