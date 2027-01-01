Kata task view is a Tasks page in BB for the work under your initiatives: the decisions that need you, who has claimed what, what closed recently, and every task with filters, down to what each initiative holds.

## Overview

The page reads task-level Kata items across your projects. Your Kata conventions (excluded projects and labels, the initiative label and lanes, attention and someday keys) are plugin settings, so the page fits your workflow. Each tab loads on its own and caches its results, and a part that cannot be read shows as unavailable, never as empty.

## Tabs

- **Decisions**: decision tickets from every project: the ones waiting on you, the answered ones still open for their creator, open ones not asking anyone, and recent closes.
- **In progress**: claimed work, grouped by owner thread name. Groups fold one by one or all at once.
- **Recent**: what closed in the last days, with reason, message and evidence kinds.
- **All tasks**: every Kata task on a page of its own, filtered by any mix of text, project, status, labels, owner, thread, initiative, lane, stage, attention, priority, ready or blocked and closed within, and grouped by initiative, owner or project if you like. Filters stay in the link and in your browser. One initiative opens as its tree: deliveries, reviews and fixes, the totals Mission control shares (done, in progress, waiting, ready, requests for you, stalls), the lead thread and target repositories. Totals say when some work could not be read.

bb threads show by name, and a name opens its thread. Refs and titles open their detail; on All tasks an initiative opens as its tree.

A thread’s Info tab links the site of each initiative the thread works on, or that its nearest ancestor thread works on.

Selecting an item opens its body, comments, links and recent activity.
Mission control’s **Review in Tasks** opens the same detail for decisions
and ordinary requests using the project-qualified reference and ticket UID,
and its initiative and task links open All tasks.

## Answering items that need you

With a write actor set, **Comment** posts a reply on a flagged item as that actor. **Resolve** posts it and clears the flag only if the item has stayed unchanged since you opened it. Both leave the task open and send no notification.

On a decision card, review the question, options, recommendation and links. **Reply** posts your answer and notes as one comment, records its UID in `decision.answer_id`, clears the flag under the same guard and sends the answer once to the creator alone. The card stays open for its creator and shows its answer and delivery. **Finish** completes a reply that stopped part way, never posting or sending twice.

## Closing items

With a write actor set, every open item's detail has **Close as not doing**, **Close as duplicate** and **Close as already done**. Each closes the item with one click and a fixed message, only if it has stayed unchanged since you opened it.

## Requirements

Use BB 0.51 or later with the kata CLI on the bb server machine.
