# Provider usage (shared)

Reading bb's provider-usage contract (`provider-usage.v1.listResources` and
`provider-usage.v1.getResource`, published by every plugin that reports
provider usage), for two plugins in this repository:

- [Mission control](../../plugins/mission-control) reads every account for its
  usage cards and limit banner, with the response schemas and machine matching
  from here;
- the [Kata task view](../../plugins/kata-task-view) uses `readProviderLimit`
  separately for the requester's provider and exact host id and for the
  receipt provider set in `decisionNotifyProvider`. Codex requesters bypass
  subscription limits because credits may still be available.

`index.ts` holds the RPC names, `usageSchemas(z)` (the response schemas, built
from the caller's zod), `onMachine` (a host-scoped resource on a bb machine,
by id or name), and the limit rules (`readProviderLimit`): readings are
grouped by account and each account's newest counts; with a machine, only
that machine's accounts do. An account is limited while a window that applies
is at 100% or more, until the last of them resets (`windowsLimit`): general
windows always apply, a model's own window only for that model
(`windowApplies`). A provider is limited only when every account in scope is,
until the first of them is free (`combineLimits`). A full window without a
reset time, any reading that is not ok, or no reading is `unknown`.

It is source only, with no dependencies: `zod` is passed in and
`@get-bb/plugin-sdk` is a type import, so each plugin's `tsconfig.json`
(`preserveSymlinks`) resolves their types from the plugin, and each plugin's
build bundles this code. Change a schema here only in ways both plugins can
read, and rebuild both.
