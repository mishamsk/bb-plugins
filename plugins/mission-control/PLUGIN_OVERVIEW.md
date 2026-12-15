Mission control is one page in BB for what is in flight, what is blocked, and whether your machines and provider accounts have room to keep going.

## Overview

The page reads your Kata initiatives and the bb threads that coordinate them. Your Kata conventions (labels, lane and rank keys, attention flags) are plugin settings, so the board fits your workflow. It never writes to Kata. Each widget loads on its own and caches its results, so a slow source never holds up the rest.

## Widgets

- **Now**: initiatives in progress by rank, with stage, appetite, hill position, child-task progress, up to two Ready links and the coordinating thread's live state.
- **Next**: what comes after, at a glance.
- **Needs you** groups decision cards with Review & reply, Kata requests with Review & resolve and pending bb questions or approvals by initiative. The modal uses Kata task view for direct replies and shows delivery and receipt outcomes separately.
- **Blocked** lists reported stalls and failed coordinators. The navigation badge counts each issue or thread once across Needs you and Blocked.
- **Inactive threads** links to uncovered coordinators and PR owners inactive for over 48 hours by default. These never add to the badge.
- **Counters**: ideas waiting for triage and decay candidates.
- **Usage**: plan windows and reset times for each provider account, merged across machines.
- **Disk**: free space per machine, collected through Rex and dysk, with the last data kept when a machine is offline.

## Requirements

Use BB 0.51 or later. Kata widgets need the kata CLI on the bb server machine. Disk needs the rex CLI on the bb server machine and dysk on each Rex host.
