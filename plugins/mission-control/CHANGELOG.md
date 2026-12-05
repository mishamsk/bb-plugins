# Changelog

## 0.2.0

Author: @mishamsk

- Show one usage card per account: a machine whose reading fails no longer gets its own card. It joins its account's card, or its provider's only card when the provider does not say which account failed, and a successful card notes the machines it could not read on.
- Add `usageMachines` to choose which bb machines usage is read from, for every provider or per provider (`claude-code:<machine>`). Empty reads every machine.
- Show a placeholder while disk usage or usage is still loading, and an error with Retry when the disk read fails, instead of an empty Disk section on narrow views.

## 0.1.0

Author: @mishamsk

- Add the Mission control page: Kata initiatives in Now and Next with their coordinating threads, a Blocked list from Kata attention flags, open blockers and coordinator thread state, and triage and decay counters.
- Show a blocked count on the navigation badge, read from the cached board.
- Show provider usage windows per account, merged across machines.
- Collect disk usage per machine through Rex and dysk, keeping the last data for machines that are offline.
- Retry kata once with Go's own DNS resolver when it times out while connecting, and keep the last good board when Kata is unreachable.
- Add a skill that tells coordinator agents how to get onto the board and read it.
- Require an explicit Kata endpoint (`kataServer`), so kata never starts or picks a local daemon for the plugin.
- Keep `kataEnv` and `rexEnv` as secret settings, remove their values from error text, and mask emails in usage.
- Name Rex sessions per installation and clean up only this installation's expired sessions.
- Show unavailable parts of the board as unavailable, never as empty.
- Read Kata lists in bounded pages, stop a board read once Kata is unavailable, and give each read a deadline.
- Tie every read to the settings it started with, so a settings change never mixes old results into new caches; it cancels the old settings' Kata calls and keeps disk collections unless the disk settings changed.
- Wait for running disk collections to clean up their Rex sessions when the plugin unloads.
