# Changelog

## 0.20.0

- The new `refreshSeconds` setting (15–3600, default 300) sets how often the bb server reads the board for the navigation badge. It replaces the fixed 5-minute schedule, and a change applies without a reload. Each refresh reads Kata, however long `cacheSeconds` is, and one also runs when the plugin loads.
- A refresh due while the last one still runs is dropped. The plugin log has a line for every refresh start, finish (with its duration and result) and drop. See [Background refresh](README.md#background-refresh).
- When Kata fails before a board was ever read, the badge shows `?` instead of nothing, which looked like a count of 0. The `badge` RPC method then returns `count: null` and `failed: true`; `failed` is a new field.

## 0.19.0

- The board and pull request lists reuse one HTTP/2 connection to Kata on supported servers. HTTP/1.1 connections stay open too. Reads fall back to the CLI for other API versions and connection settings.

## 0.18.1

- The board loads faster: its Kata list is read 1,000 rows a page instead of 200, and Ready is read beside it instead of after it (also when no lane is in Now, where it goes unused). Up to four Kata calls run at once, such as the two pull request link lists. Measured in bb with an empty cache: 1.45 s → 0.77 s. What the board and badge show is unchanged, except that a list now counts as cut off past 10,000 rows rather than 10,200. With the DNS fallback, or a `GODEBUG` in `kataEnv`, Kata calls still run one at a time.

## 0.18.0

- The navigation badge refreshes every 5 minutes on its own, without opening Mission control. The bb server reads the board on that schedule unless a recent read is still cached, also when `cacheSeconds` is longer than 5 minutes.

## 0.17.0

- With Kata task view 0.16.0, **Tasks →** and a pull request's initiative open Tasks' All tasks page on that initiative's tree (`all/initiative=<ref>`), a Now initiative's ready task opens there among the ready tasks (`all/state=ready/<ref>/<uid>`), and the other ticket links (deliveries, work, Blocked cards, pull requests) open the task on All tasks (`all/<ref>/<uid>`). **Review in Tasks** and awaiting-creator cards still open on Decisions.

## 0.16.0

- Hover a Kata ticket ID, or tab to it, for a button that copies the qualified ID (`project#ref`). It is on initiative, delivery and work rows, Needs you and Blocked cards, and pull requests.

## 0.15.0

- Initiative cards show a **Site** link when the root's `plan.site` key holds an absolute http or https URL, such as a status page or roadmap. Any other value shows no link. Set it with `kata meta set <ref> plan.site <url>`. Initiatives in `missionSnapshot` have the matching `site` field.
- A board saved by an earlier version is no longer offered as the stale fallback, so the first read after upgrading needs Kata.

## 0.14.0

**Upgrade note**

- Use Kata task view 0.10.0 for reviews. Mission control now links to the
  exact ticket in Tasks by project and UID. The review dialog, its document
  viewer and the `fresh` option on `missionSnapshot` are gone. Use
  `refresh: true` to update the board after returning.
- Remove `project`. The board reads all accessible Kata projects.
- Add `targetKey` (`bb.project`), `reviewLabel` (`review-round`) and
  `fixLabel` (`review-fix`). The defaults work for the standard fields.
- `initiativeLabel` is required and now defaults to `initiative`. Replace
  an empty setting with the label on your roots. Keep `decisionLabel`
  (`decision`) aligned with Tasks across projects.
- Set `threadKey` to `bb.thread` for both leads and delivery owners.
  `inactiveHours` now applies to explicitly linked Now owners.
- Set `attentionKey` to `work.attention`, include `needs-human` and `stuck`
  in `attentionValues` and set `attentionMessageKey` to `work.attention_msg`.
  Only `needs-human` requests input. `decision.answer_id` is fixed.
- Match `laneKey` (`plan.lane`), `laneNowValue` (`now`), `laneNextValue`
  (`next`), `rankKey` (`plan.rank`), `stageKey` (`plan.stage`) and
  `excludedLabels` to Tasks. Exclusions also remove descendants.
- Optional `ideaLabel`, `triageStageValue` and `decayKey` counters now
  cover visible work across projects. Keep them for all-project counts
  or clear them to hide those counters. Other settings are unchanged.

Both lanes show delivery totals from the same package as Tasks. Expand
progress for owners, assignees, targets, PRs, reviews and fixes. The board
separates dependency waits from stalls and keeps standalone, unassigned
and partially readable work visible. Shared leads count once in activity.

Needs you counts open unanswered requests once. Answered decisions wait
for their creator until closed. Closing a decision leaves its delivery alone.

## 0.13.1

- Count distinct Now threads by their own activity. Show background work separately and include idle owners of open decisions and direct requests in waiting.

## 0.13.0

- Review direct Kata requests in Needs you with Comment and confirmed Resolve through Tasks 0.8.0. Changed or unavailable requests stay read-only.
- Open web links directly from titles and attention messages.

## 0.12.0

- Review & reply uses Kata task view 0.7.0's direct delivery to the requester. The modal shows requester and receipt queue times in local time and warns separately about routing and receipt failures.
- Update both plugins and reload bb to use the new shared card. Older task view results still display.
- Reply stays off with legacy writers. The modal checks direct delivery support again before sending, protects drafts from route changes and can recover a verified posted answer before dispatch.

## 0.11.0

- Blocked shows explicit stalls and failed coordinators. Dependency edges
  stay in Tasks. Needs you groups decision cards, human requests and pending
  bb interactions, including workers. Each issue or thread counts once.
- Now links to up to two Ready tasks per initiative using one cached Kata read.
- Inactive threads lists uncovered coordinators and PR owners separately.
  The new `inactiveHours` setting defaults to 48. Archived branches are
  excluded from activity, while cards and tasks referencing archived
  workers still cover their live owners.
- Ready reads run alongside coordinator reads. Slow or missing previews
  leave alerts and their cached fallback intact.
- The board discards snapshots from earlier versions. The snapshot RPC adds
  `requests`, `inactive`, and per-Now-row `ready` and `readyPartial`.

## 0.10.1

Author: @mishamsk

- Cached pull requests and rate-limit backoff now belong to the `gh` login that
  read them. Before each read the server fingerprints
  `gh auth token --hostname github.com` (SHA-256, in memory only; the token is
  never stored, logged or returned). After `gh auth logout` the widget says to
  run `gh auth login` and shows none of the earlier rows, even during a
  backoff; after an account switch, rows and backoff start over. A failing
  token read counts as no login.

## 0.10.0

Author: @mishamsk

- Pull requests are read through the GitHub CLI on the bb server host, with its
  own `gh auth login`, instead of a token in a dotenv file. The new
  `ghExecutable` setting (default `gh`, or an absolute path) replaces
  `githubTokenEnvFile` and `githubTokenEnvVar`; an empty value turns pull
  requests off. The widget says to install `gh` on the bb server when it is
  missing, and to run `gh auth login` there when it is not logged in. Batching,
  rate-limit backoff and cached rows are unchanged. `prStatus` reports the
  setup step as `setup` (`off`, `missing` or `login`) instead of
  `setupVariable`. See [Connect GitHub](README.md#connect-github).

## 0.9.0

- Add Active and Merged pull requests between the board and Usage. The new
  `prStatus` RPC combines Kata's `work.pr_url` and `pr.urls` with GitHub
  checks, review and initiative links. Configure a server-side dotenv file
  with `githubTokenEnvFile`. See [Connect GitHub](README.md#connect-github).

## 0.8.0

Author: @mishamsk

- The card modal reads a Reply whose message the Kata task view queued until a usage limit resets (task view 0.6.0, `decisionNotifyProvider`), and shows its result: "Replied; the decision thread will be told at HH:MM (queued until <provider> limit resets).", the time in the page's own clock. An earlier version shows it as an outcome to check, with the same message. Install both plugins, then reload bb.
- Provider usage is parsed with the shared `packages/provider-usage` code that the task view uses too. The usage cards, the limit banner and `usageMachines` are unchanged.

## 0.7.0

Author: @mishamsk

- Disk shows and counts only each machine's own disk. Its root storage (`/`, and on macOS `/System/Volumes/Data`) is always kept. Besides network mounts, it now drops removable media (disk images, such as the one a network Time Machine backup mounts as "Backups of <machine>", SD cards, most flash sticks), Time Machine mounts, and on macOS everything under `/Volumes/`, where external drives mount, including a plugged-in Time Machine disk. List any other disk, such as an internal second drive or an external one, in the machine's `mounts`. APFS volumes that share a container count its free space once.
- When an account reaches its 5-hour limit, a strip at the top of the page says so, one line per account: "Codex (Laptop · Desktop) · 5-hour limit reached · resets in 1h 12m (13:20)". It counts down and drops the account once its reset time passes; without a reset time it says only "5-hour limit reached". When the last usage read failed, each line adds "as of HH:MM". Screen readers hear which accounts are limited when that changes, not each tick. The usage cards are unchanged.

## 0.6.0

Author: @mishamsk

- **Install both plugins, then reload bb.** A page still running the earlier version shows a note on a linked document as a note on the description whose lines are gone; a Reply from it still sends the note's reference and excerpt, but may order it among the description notes.
- **Annotate** beside a card's linked Markdown or HTML file closes the modal and opens the file in bb's file preview with the **Annotate for card** viewer (this plugin's own copy, as the task view's 0.5.0), still bound to the card: select text, add a note, and it joins the card's reply as a compact reference (lines or a CSS selector) and an excerpt of at most 200 characters. The modal lists them under **Notes on linked documents** with Edit and Remove; Reply sends them after the notes on the description, grouped by file in link order.

## 0.5.0

Author: @mishamsk

- **Install both plugins, then reload bb.** A page that still runs the earlier version shares the draft store with this one but ignores notes and held replies: until it reloads, a Reply from it sends the reply box's text without its notes, and a retry there can send edited text.
- Annotate the card's description in the modal (full screen on a phone too) before you reply: pick a line or a range by tapping or dragging its line numbers and add a note. Reply sends one reply through the Kata task view's `reply` RPC, each noted region quoted before its note, then your reply. Notes are kept with the draft, shared with the task view (whose 0.4.0 this matches, with its handling of repeated lines, edited descriptions, retries and length).

## 0.4.1

Author: @mishamsk

- On a phone the card modal's header starts right of bb's sidebar button, and on wider screens the modal starts below that button's row, so the button no longer covers the card's ref and title.

## 0.4.0

Author: @mishamsk

- Open a decision card in a modal over the board (full screen on a phone) with **Review & reply**, instead of sending you to the Kata task view: the whole card (question, options, recommendation, links, description, comments) and its reply box. The modal reads and answers the card through the Kata task view's own `detail` and `reply` RPCs, so there is still one write path; after a reply the board reads Kata again and the answered card leaves Needs you. Esc, the close button or a click outside closes it; focus stays inside and returns to the card's button.
- Share the card's UI and its drafts with the Kata task view (`packages/decision-card`): a draft typed in the modal survives closing it, and shows in the task view too.
- When the task view cannot reply, the button reads **Review card** and the modal is read-only; without the task view it shows the board's copy of the question and says why.
- Drop the Kata website link from each card's ref. The modal keeps only a small, labelled **Open in Kata web UI ↗**, beside **Open in Tasks**.
- The modal replies only when the task view says it can reply now and the card's read has a writer; otherwise it is read-only and says why. A failed read again keeps the card shown with Retry and Reply off until a read succeeds. Focus and Esc belong to the modal only while you are in it, never to bb's own open overlays (a closed sidebar or a plain list does not count). Focus stays in the modal while the card is read again, and after a reply that took the card off the board it goes to Needs you, also when the board's read removes the card after you closed the modal.
- After a reply the board reads Kata with a new read (`missionSnapshot` takes `fresh: true`) instead of joining one that started before the reply.
- Open a Kata item under Blocked in the Kata task view's detail, inside bb, when that plugin is installed, with a small **Kata web UI ↗** beside it; without it, the ref still opens Kata's web UI.
- `just install` refreshes the plugin's dependencies before building, which links the shared card code.

## 0.3.0

Author: @mishamsk

- Show decision cards (flagged items in `project` with the `decisionLabel` label, default `decision`, the Kata task view's rule) under a new Needs you section, grouped by initiative as "Needs you · N" with a Decision chip and the question, instead of under Blocked; long text wraps on phones. Each card's Reply opens it in the Kata task view, whose reply box writes the answer, and shows only when the task view says it can reply now; otherwise Open card opens it there read-only, or in Kata.
- Add a Needs you tile and a "Needs you · N" tag on Now rows and Next cards. Cards are counted apart from In flight's "waiting", which still counts only coordinators waiting for input. The navigation badge counts blocked entries plus cards.
- Read a board cached by an older build of the page again instead of rendering it; when the board read again still does not match, say so with Retry instead of loading forever.

## 0.2.2

Author: @mishamsk

- Count a coordinator as running while its worker threads (hidden ones included, down to three levels, archived ones left out) or its own background agents, commands and workflows run, instead of idle between its turns. Running workers also outrank a coordinator that is only offline or queued. A worker waiting for input shows the coordinator as waiting, naming the worker, and its Blocked entry opens the worker's thread; the coordinator's own pending question and failure still come first, and its own question comes before work that only runs elsewhere. The tooltip says how many workers and background tasks run.
- A coordinator read only partly shows only what its own thread proves and is otherwise unknown, never idle and never an older state carried over, so its state cannot freeze while reads keep failing. Unread workers alone no longer keep the rest of the board from becoming the last good one. A coordinator with more than 200 descendants is read the same way.
- When bb cannot be read at all, the coordinators' last known states expire after two cache periods and show as unknown; until then they count in the In flight tile but add no Blocked entry, and a board carrying them is cached no longer than they may be shown.

## 0.2.1

Author: @mishamsk

- Link each Now initiative's child-task bar, and a new "Tasks →" link on Now rows and Next cards, to that initiative in the Kata task view when that plugin is installed.
- Drop the text of kata's error when it holds a secret too short to redact, keeping the error kind and the command. Whether a connect timeout earns the DNS retry is read before any redaction: from kata's error envelope when it printed one, so a response timeout still gets one try, otherwise from its last three lines, as before. The plugin's own messages, such as where kata was not found, always show, with every configured secret removed however short, including `kataAuthToken` when `kataEnv` overrides it. kata's error envelope is found as the last balanced JSON object it printed, so neither a brace in a preamble, a prefix on its line nor text after it hides it.

## 0.2.0

Author: @mishamsk

- Show one usage card per account. A reading joins a card only on an unambiguous identity: the same account key, or, without one, the same account email when exactly one card has it. The account read wins over the listing, and a conflict between them leaves the reading unidentified. An unidentified failure is a notice for its provider; an unidentified success gets its own card. Each failed machine keeps its own masked message, and several accounts of one provider are numbered.
- Salt usage card keys with a random value per installation, never show a provider's resource id as a machine name, and redact resource ids, account keys and UUID-shaped ids from provider diagnostics.
- Show a failed forced usage read as a failure: the page reads again and marks its kept data stale, and the header says which widgets did not refresh.
- Add `usageMachines` to choose which bb machines usage is read from, for every provider or per provider (`claude-code:<machine>`). Empty reads every machine. An entry with an empty half, or separators alone, is rejected, entries that match no machine are reported, and the panel says when the selection leaves out every machine.
- Show a placeholder while disk usage or usage is still loading, and an error with Retry when either read fails, instead of an empty section on narrow views. When a usage refresh fails, the last data stays dimmed with its age, the error and Retry, and kept data is dimmed while a newer read runs, so data from earlier settings never looks current.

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
