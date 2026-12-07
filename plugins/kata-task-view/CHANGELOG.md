# Changelog

## 0.4.0

Author: @mishamsk

- Annotate a decision card's description before you reply: on a card you can reply to it shows as numbered source lines in bb's code view (Pierre, through bb's shared copy), with an **Annotate / Rendered** toggle. Tap or drag the line numbers (phones included) to pick a line or a range, then **Add note**. Reply still sends one reply through the same `reply` RPC: each noted region in the description's order, quoted, then its note, then the reply box's text. **Preview the reply** shows the exact text; a reply that would be too long for the RPC says so and is not sent. Without notes the text is the box's, exactly as before. The answer line, the RPC contract and the idempotency rules are unchanged; changing a note counts as changing the text.
- Notes live on the reply draft, so they survive leaving the card and show in Mission control's modal too. The shared draft store moves to a new key (`writes@2`); drafts from the earlier one carry over, without notes, and one whose send was still in flight there comes over as possibly posted. Reinstall both plugins together.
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
