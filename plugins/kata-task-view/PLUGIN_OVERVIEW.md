Kata task view is a Tasks page in BB for the work under your initiatives: what is ready, who has claimed what, what is blocked and why, and what closed recently.

## Overview

The page reads task-level Kata items across your projects. Your Kata conventions (excluded projects and labels, the initiative project and lanes, attention and someday keys) are plugin settings, so the page fits your workflow. Each tab loads on its own and caches its results, and a part that cannot be read shows as unavailable, never as empty.

## Tabs

- **Ready**: work Kata says is ready to pick up.
- **In progress**: claimed work, grouped by owner.
- **Blocked**: attention flags and open blockers, with the reason.
- **By initiative**: each initiative's children and grandchildren, progress, and its coordinating bb thread.
- **Recent**: what closed in the last days, with reason, message and evidence kinds.

Selecting an item opens its body, comments, links and recent activity.

## Answering items that need you

With a write actor set, an item flagged for attention can be answered from its detail: **Comment** posts a reply as that actor, and **Resolve** posts it and clears the flag, only if the item has not changed since you opened it. These are the plugin's only writes to Kata.

## Requirements

Use BB 0.51 or later with the kata CLI on the bb server machine.
