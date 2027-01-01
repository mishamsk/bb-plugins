# Changelog

## 0.18.0

- **Close as not doing**, **Close as duplicate** and **Close as already done** on any open item's detail close it with one click, with a fixed message and nothing to fill in. They show when writes are on, flagged or not. If the item changed since you opened it, nothing is closed; when Kata refuses the close (open children, say), its reason shows. Kata's `duplicate` reason needs a target, so a duplicate closes as `wontfix` and its message says so. See [Writes](README.md#writes).

## 0.17.1

- An item opens faster. Its detail now reads the item, its project's recent activity and the writer's identity at once instead of one after another; the identity is still used only for an item that needs you, and read at most once per cache period. Measured in bb on an open decision card, with an empty cache: the detail read 249–280 ms → 176 ms, the page 313–405 ms → 293 ms; warm loads read no Kata and are unchanged (about 190–220 ms). What the detail shows is unchanged, also when one of these reads fails. With the DNS fallback, or a `GODEBUG` in `kataEnv`, Kata calls run one at a time and the detail reads in the old order.

## 0.17.0

- Tasks reuses one HTTP/2 connection for Kata reads on supported servers. HTTP/1.1 connections stay open too. The CLI still handles writes, identity checks and reads that need its connection or credential handling.

## 0.16.1

- Tabs load faster. Up to four Kata reads now run at once (a tab's parts, each project of All tasks and Recent with its close log right after its list, and Recent's missed items), and lists are read 1,000 rows a page instead of 200. Measured in bb with an empty cache: Recent 3.2 s → 1.0 s, All tasks 2.3 s → 0.7 s, Decisions 0.6 s → 0.3 s; In progress is one Kata read either way. What each tab shows is unchanged. With the DNS fallback, or a `GODEBUG` in `kataEnv`, Kata calls still run one at a time, and writes always do.

## 0.16.0

- **All tasks**, at the end of the tab strip, lists every Kata task on a page of its own. Filter by text, project, status, labels, owner, thread (`threadKey`), initiative, lane, stage, attention, priority, ready or blocked, and closed within; pick several values per field, remove each as a chip, or **Clear**. The filters live in the route (`all/<key>=<value>/…`), so links, reloads and Back keep them, and the page opens All tasks with the last filters you set there. Group by initiative, owner or project: groups start collapsed, with **Expand all** / **Collapse all**, and an item opened by link opens its group. Agents read it with `{"tab":"all","filters":{…}}`; the result adds `facets`.
- **By initiative** is gone from the page. An initiative now opens on All tasks as its tree, with the same deliveries, totals, lead, site and Mission control link, whatever its lane, and the other filters apply to its rows; **List** shows it as rows instead. `initiatives/…` links, the thread Info tab's included, open All tasks on the same initiative and item. Agents still read the `initiatives` view.
- Thread names are read from bb 200 IDs at a time, so a list naming more threads than that shows every name. An owner named like a built-in object key (`constructor`) shows as written.

## 0.15.0

- Tabs are now **Decisions**, **In progress**, **Recent** and **By initiative**, and the page opens on Decisions (In progress while Decisions is not set up). The Ready and Blocked tabs are gone; agents still read those views through the `view` RPC. Links to `ready` or `blocked`, Mission control's included, open Decisions with the same item.
- bb threads show by name instead of ID: In progress owner groups, row owners, **assigned …** on initiatives, delivery owners, who closed an item, and the detail's owner, comment authors, recorded answer and activity. Names come from bb; a thread bb does not know shows its ID. The `view` and `detail` results have a new `threadNames` map.
- Names link back: a thread name opens the thread in bb, an initiative name (in group headers and on By initiative) opens the initiative's detail, and a parent chip opens the parent. On By initiative, the initiative title shows that initiative with its detail open.
- In progress and Recent groups fold: click the chevron or the header, or use **Expand all** / **Collapse all**. The page keeps which groups are folded per browser, for each tab and grouping. An item opened from a row or a link opens its folded group, so its row shows.

## 0.14.0

- A thread's Info tab shows **Initiative: <title> · Site ↗** for each initiative the thread works on whose root has a `plan.site`. The thread leads the initiative or holds a ticket under it (`threadKey`); a thread with neither shows its nearest ancestor thread's initiatives. The title opens the initiative in Tasks. Nothing shows without a match, without a site, or when Kata cannot be read.

## 0.13.0

- Hover a Kata ticket ID, or tab to it, for a button that copies the qualified ID (`project#ref`). It is on list rows, their blockers on Blocked, initiative headers, the group headers when rows group by initiative, and the detail's header, parent, initiative, blockers and links.

## 0.12.0

- By initiative shows a **Site** link on an initiative's header when its root's `plan.site` key holds an absolute http or https URL, such as a status page or roadmap. Any other value shows no link. Set it with `kata meta set <ref> plan.site <url>`. The `initiatives` result has the matching `site` field.

## 0.11.0

- New `threadKataAuthor` setting, off by default: Claude Code and Codex agent sessions get `KATA_AUTHOR` set to their bb thread ID, so plain `kata` calls are recorded as that thread. It is a default actor, not an authenticated identity, and applies to sessions started after you turn it on. A `KATA_AUTHOR` in bb's environment variables is kept; one set only in a machine's shell is replaced. See Thread Kata author in the README.

## 0.10.0

- **Upgrade note:** change these settings after installing.
  - Remove `initiativeProject`. Initiatives and decisions are found in every Kata project.
  - `initiativeLabel` is required and now marks every initiative. It defaults to `initiative`; if you set it to empty before (every lane item), set it to the label on your initiative tickets.
  - Add `needs-human` to `attentionValues`. Only that value counts as a request for you (Needs you); every other value counts as a stall.
  - Decisions now needs `attentionKey`; set it if it is empty.
  - Add `stageKey`, `rankKey` and `targetKey`: the metadata keys of an initiative's stage and rank and of the target bb project. They are empty by default, which hides the stage, leaves lanes unranked and hides target repositories.
  - `reviewLabel` (`review-round`) and `fixLabel` (`review-fix`) are new, with those defaults; change them only if your review tickets use other labels.
  - Reply needs no setting change: `threadKey` (the creator's route), `writeActor` and the attention keys stay as they are. No setting is removed for it.
  - Dropped without migration: decision rounds (`decision.round` is ignored), the `answer r:` answer line, the `routed` and `applied` markers, the reply proofs earlier versions stored under `reply:` in plugin storage, and reply drafts from earlier versions (the page's draft store has a new key). Old comments show as plain history. A card answered under 0.9 has no `decision.answer_id`, so it shows as Needs you while still flagged, or Open: record its answer in Kata (`kata meta set <ref> decision.answer_id <comment-uid>`) or close it.
  - Update Mission control to 0.14.0 for **Review in Tasks** and reload bb. The modal-only `guardedComment` RPC and `replyStatus.taskWrites` field are gone.
- Tasks owns review, drafts, notes, replies, resolution and recovery for both entry points.
- By initiative finds initiatives by `initiativeLabel` in any project, by UID, so a ticket moved straight to its owning project shows there. It reads every issue of every project and applies the counting rules shared with Mission control (`packages/initiative-rollup`): direct children are deliveries, except decisions, reviews, fixes and nested initiatives; each delivery counts once as done, in progress, waiting or ready, and one closed for another reason is dropped from the total. Reviews and fixes sit under their delivery. Headers show the lead (`threadKey`), the Kata assignee, stage, target repository and the totals: deliveries done, in progress, waiting and ready, requests for you and stalls. A nested initiative has its own totals.
- A project that cannot be read, an older copy of the project list, or a ticket with more children in Kata than the page could read marks totals partial instead of counting the work as zero. Work whose parent cannot be read is named in a warning.
- Decisions lists decision tickets from every project, standalone ones included. **Needs you** is open, flagged `needs-human` and with no `decision.answer_id`; **Answered, awaiting the creator** is open with `decision.answer_id`; **Open, not asking you** is open with neither. Comments never decide a state.
- `excludedProjects` hides rows only; their work still counts toward initiatives. `excludedLabels` also leaves an item and everything under it out of initiative totals.
- Reply posts your answer, with its notes, as one comment exactly as written, sets `decision.answer_id` to that comment's UID under the revision you read, clears the `needs-human` flag and message, and sends the answer once to the card's creator. The card stays open, answered, until its creator handles it and closes it. An open card that is neither flagged nor answered shows as open, with no Reply.
- One answer per card, from any page and across restarts: the plugin keeps a record per card UID of an answer being saved (its request, Kata key and text), and one per card UID and answer id of its delivery (pending, sending, sent, queued, failed or unconfirmed). A repeated or concurrent Reply posts and sends nothing new. **Finish** completes what a reply left: it records an answer still being saved (posting it at most once), clears a flag left behind, and sends a pending or failed delivery. A send that may have gone out is never repeated. The card shows its answer and its delivery.
- Links open exactly one card: `tasks/<tab>/<project%23short>[/<uid>]` (and `tasks/initiatives/<initiative|all>/<project%23short>[/<uid>]`), from any project, with or without an initiative. A bare short ID is never looked up; a ref that is not in its project, or now names another UID, says so and shows no other card in its place. See Links in the README.

## 0.9.0

- **Upgrade note:** the `decisionNotifyThread` and `decisionNotifyProvider` settings are removed. Remove them from the plugin config after installing. Reply now always delivers when writes are on, without a setting to turn it off.
- Reply delivers the answer and notes once to the thread that created the card, the route recorded in the card's `threadKey` metadata, and only there. There is no receipt, copy or fallback to the owner, a parent, a link or any other thread. When Kata's `author` for the card is a bb thread id, it must equal that route or nothing is sent and the answer stays on the card. An author that is not a thread id (a legacy actor) keeps the recorded route. A missing, invalid or archived creator leaves the answer on the card, as before. In each of these cases, once both clears are verified, the card offers no delivery retry.
- The reply result no longer includes `receipt` or `receiptQueuedUntil`. Only the requester's own usage limit can delay its message.
- Reply proofs stored by an earlier version (for an answer posted but not yet delivered or cleared) bind the removed settings, so they may no longer verify. Check such cards and their threads by hand and finish them in Kata. Answers that Reply posted under 0.8 with delivery off, whose flag or message is not yet cleared, can no longer be finished from the page. Clear them in Kata by hand.

## 0.8.0

- Share the task composer with Mission control 0.13.0 and report task write availability independently of decision replies.
- Open web links directly from titles and attention messages in item details.
- Check the reviewed revision, flag and message before posting a Mission control comment.

## 0.7.0

- Reply sends the posted answer and notes directly to the live requester in the card's `threadKey`. Set this key before enabling delivery. Empty `decisionNotifyThread` keeps replies in Kata.
- The configured thread receives only a routing receipt after bb accepts the reply. If it requested the decision itself, it gets one reference to read the card.
- Reply checks requester usage independently, records accepted routes in Kata and reports delivery, marker and receipt problems separately. An uncertain send has no automatic fallback.
- Submitted replies retain their original card, route and answer across Finish. The existing plugin KV guards dispatch across restarts. A fresh Kata read reconciles lost writes, with delivery-only recovery for verified answers that were never dispatched.
- Both destinations bypass Codex subscription limits. Both pages require the direct reply capability and a bound request.

## 0.6.0

Author: @mishamsk

- **Install both plugins, then reload bb.** A page still running the earlier version cannot read the new result, so after a Reply whose message was queued it shows "Outcome unknown" with the message and asks to reload; the answer and the cleared flag are on the card all the same.
- Reply holds its message while the decision thread's provider is at its usage limit. The new `decisionNotifyProvider` setting names that provider: `claude-code`, `claude-code:<machine>` to count only that machine's accounts (never pooled ones), and `claude-code:<machine>:<model>` (or `claude-code::<model>`) to count that model's own windows too, such as `opus`; other models' windows, such as Claude's weekly Sonnet window, never hold it. When every account in scope (each by its newest reading) has its five-hour or weekly window at 100% or more, the `[decision reply]` message is queued on the decision thread with bb's thread queue (`sendAt`) for 2 minutes after the limit resets, and the card says "Replied; the decision thread will be told at HH:MM (queued until <provider> limit resets).", the time in the page's own clock. Usage is the cached usage that provider-usage plugins report, the same Mission control shows. The answer comment and the cleared flag still land at once. Usage that cannot be read within 2 seconds, any failed reading in scope, a full window without a reset time, or a queue that fails sends the message now, as before; settings that move the destination while usage is read send nothing. Empty (the default) always sends it now.
- The reply result adds `notified: "queued"`, `queuedUntil` (the send time, epoch ms) and `queuedFor` (the provider). The reply RPC input, the answer line, idempotency, the own-answer and held-reply rules, the shared draft store and the cache keys are unchanged.

## 0.5.0

Author: @mishamsk

- **Install both plugins, then reload bb.** A page still running the earlier version shows a note on a linked document as a note on the description whose lines are gone; a Reply from it still sends the note's reference and excerpt, but may order it among the description notes.
- Note what a decision card's linked documents say before you reply. **Annotate** beside a linked Markdown or HTML file (thread storage, or a file on `decisionFileHost`) opens it in bb's file preview with the new **Annotate for card** viewer: select text and add a note. HTML shows as static markup: no scripts, nothing loaded, links only move within the document (content a report builds with scripts shows blank). The note joins the reply of the card whose Annotate opened the file (each Annotate binds it anew), or of a card you pick for that open; never any other.
- Notes on documents stay compact: a reference (`<label> · <path>:L12–L15` for Markdown, found by matching the selected words against the text that shows, and only when they appear once in the whole file; `<label> · <path> @ <css selector>` for HTML, an id or the shortest `nth-of-type` path checked to select exactly the block the selection starts in), then a quoted excerpt of at most 200 characters, then the note. When the Markdown words appear more than once or nowhere, the reference says `(excerpt only: …)`.
- The card lists them under **Notes on linked documents** with Edit and Remove. Reply sends notes on the description first, as before, then these grouped by file (thread and path, or host path) in the card's current link order, then the box's text; the preview and the length check include them. The reply RPC, the answer line, idempotency and held-reply rules are unchanged; notes on documents are an optional `source` on a draft's notes, under the shared store's key.

## 0.4.0

Author: @mishamsk

- **Install both plugins, then reload bb.** A page that still runs the earlier version shares the draft store with this one but ignores notes and held replies: until it reloads, a Reply from it sends the reply box's text without its notes, and a retry there can send edited text.
- Annotate a decision card's description before you reply: on a card you can reply to it shows as numbered source lines in bb's code view (Pierre, through bb's shared copy), with an **Annotate / Rendered** toggle. Tap or drag the line numbers (phones included) to pick a line or a range, then **Add note**. Reply still sends one reply through the same `reply` RPC: each noted region, quoted, then its note, then the reply box's text. Notes go out in the order they show: each sits under the last line it quotes, so by that line, then by its first. **Preview the reply** shows the exact text. Without notes the text is the box's, exactly as before. The answer line, the RPC contract and the idempotency rules are unchanged; changing a note counts as changing the text.
- A pick whose text appears more than once in the description (a `Recommended: yes.` under every item) says so, and **Include heading** starts it at the item's heading or numbered line; the pick stays as you made it unless you take that. A pick of only blank lines takes no note. When the description changes, a note moves to the nearest place its lines still appear; when they are gone, or two places are equally near, it is listed under the description, still sent, and can be edited or removed there (also when the description is empty).
- A reply sent with an unknown outcome is held as sent: a retry, a new request after new write settings, or a review for a changed question in the same round sends exactly that text again, never edits made since, and keeps sending it until the task view has checked the card for the earlier request's answer (a refused preflight does not count). Only a new round lets it go. Those edits stay on the draft; when the earlier reply turns out to be on the card, from a send's result or from a fresh read that shows the round answered and the flag cleared, they are kept as unsent ("Your earlier answer is on the card; your later edits were not sent", or, when a card read or a Finish under another answer cannot say whose answer it is, "An answer for this round is already on the card; your later edits were not sent"), to copy, or to send as a new reply while the round still takes one. Before, a retry could send the edited text under the first request.
- **Reply: finish** sends no text: it only clears what an answer already on the card left, so a long draft never stops it. The length check now measures the comment Kata gets (answer line plus every line quoted) against the task view's 20,000-character limit, and the box says when a reply is too long.
- Notes live on the reply draft, in the draft store both plugins share, under the same key as before: drafts and sends in flight are shared with bundles of the earlier version too, so a reply never goes out twice from two copies. See the first point: reload bb after installing.
- The code view loads as its own chunk, only when a card you can reply to shows its description; if it cannot load, the description shows as before and Reply works without notes.

## 0.3.0

Author: @mishamsk

- Give an open item's detail the room on every tab: from 900px the list becomes a 22rem column on the left (24rem from 1200px) and the detail takes the rest, its text kept to a readable width. A narrower page still shows the detail as a full sheet.
- Label the detail's Kata link **Kata web UI ↗**, with a tooltip saying it opens Kata's own web UI in the browser.
- Move the decision card's UI (question, options, links, reply box, Reply: finish, the draft checks and the result) and the reply drafts into shared code (`packages/decision-card`) that Mission control's card modal uses too. Its replies go through this plugin's `reply` RPC, unchanged; drafts are shared per page, so a reply started in either page shows in the other with the same request. The RPC contract, the answer line and the idempotency rules are unchanged. `just install` now refreshes dependencies first, which links the shared code; reinstall both plugins whenever it changes.

## 0.2.0

Author: @mishamsk

- Add the Decisions tab: decision cards (items labelled `decisionLabel`, default `decision`, in the initiative project) split into Needs you, Answered, awaiting follow-up, and the ones closed in the recent window. They show even when the initiative project is excluded; nothing else from it does. Without an initiative project there are no decision cards anywhere, Reply included. The tab counts the cards that need you, and a failed read of the closed ones leaves the open ones showing.
- Show a decision card's question, options with the recommended one marked, links (threads, thread files and files on `decisionFileHost` open in bb, never on a host the card names; web pages open; anything else shows as text or a path to copy), round and body, wrapping long text on phones. Every metadata field is optional; one that cannot be read is named and left out. Only an absent round counts as round 1.
- Add Reply on decision cards, in place of Comment and Resolve: it posts the answer in the decision ledger format (`answer r:<short>.r<round> · src button · req <tag>`, the tag naming the request, then the reply quoted), clears the flag and message under the same guards as Resolve plus the round, and tells `decisionNotifyThread` in queue mode, after the write and within 10 seconds, and only while the settings it was written under hold. A notice that fails, times out or is skipped says so without counting as an error. A round gets one answer: an answer already on the card (from Reply or the decision thread's chat) is never posted again, and Reply finishes the flag and message it left (one of only spaces included), or refuses. Only this request's own answer (or one of up to three earlier requests of the same reply, replaced after a restart or new write settings) counts as posted and is announced to the decision thread, and only when the send cleared something; under any other answer (chat, or a Reply on another page) the flag clears, the text is kept as not posted, and nothing is sent. A finish that fails again keeps saying the answer is posted. A reply that stops part way keeps its text and request. A reply is bound to its round and question; when either changes it waits for review and goes out as a new request. A card whose round cannot be read takes no reply. Tapping an option puts its key in the reply.
- Add the `decisionLabel`, `decisionNotifyThread` and `decisionFileHost` settings, and the `replyStatus` RPC Mission control uses to offer Reply.

## 0.1.2

Author: @mishamsk

- Stop Recent, and By initiative with closed children, from always warning that Kata cut a list off once a project has more than 200 closed items. Recent now reads each project's closed items page by page with Kata's cursor, up to 2,000, and dates each by its close, so a close imported with an older last update is no longer missed; only a project past 2,000 closed items counts as cut off. A close time that is missing or does not parse is counted in the warning, never taken as outside the window. An item that closes while the pages are read, and so is on none of them, is found through its close event and read on its own; an item listed on two pages shows once. Recent reads the project list again once it is a cache period old, not every ten minutes, so a new project's closes show up without a refresh. A close found that way keeps its parent, so By initiative shows it under its initiative; an item Kata no longer finds was deleted and is left out. A missing close log, or a parent Kata does not say, marks the closed lists as possibly incomplete.
- Read an outdated copy again on every tab or toggle change, not only the first; make the detail's Retry read the item from Kata again; show one banner at a time in the detail; and catch failures in what the page works out from a view (counts, initiative trees, banners), not only in the tab body, with Back to Ready and a reset on any move, Back and Forward between items included.

## 0.1.1

Author: @mishamsk

- Fix the Tasks page crashing after a plugin update in a page that stayed open, such as the iPhone home-screen app. bb kept reads from the older build, and By initiative failed on a cached view that had no `incomplete` field. The page now uses only reads with its own shape and reads the rest again.
- Show an inline error with Retry when the tab body or the item detail fails, instead of losing the whole panel.

## 0.1.0

Author: @mishamsk

- Add the Tasks page with Ready, In progress, Blocked, By initiative and Recent tabs, read from Kata with a short cache.
- Show an item's body, comments, links and recent activity in a detail pane beside the list, or as a full sheet on narrow pages.
- Group rows by project, initiative or owner; hide someday items and excluded projects and labels; show closed children in By initiative on request.
- Comment on, or resolve, items flagged for attention as the configured write actor; Resolve clears the flag only when the item has not changed.
- Check every kata call against a fixed table of reads and the two writes before it starts.
- Require an explicit Kata endpoint, retry connect timeouts once with Go's own DNS resolver, keep each list's last complete copy when Kata is unreachable, and remove credentials from error text.
- Link each initiative back to Mission control when it is installed, and open `initiatives/<ref>` as that initiative alone.
- Add a skill that tells agents how to read the tabs and what the plugin writes.
