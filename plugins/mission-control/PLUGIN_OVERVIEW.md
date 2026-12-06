Mission control is one page in BB for what is in flight, what is blocked, and whether your machines and provider accounts have room to keep going.

## Overview

The page reads your Kata initiatives and the bb threads that coordinate them. Your Kata conventions (labels, lane and rank keys, attention flags) are plugin settings, so the board fits your workflow. It never writes to Kata. Each widget loads on its own and caches its results, so a slow source never holds up the rest.

## Widgets

- **Now**: initiatives in progress by rank, with stage, appetite, hill position, child-task progress and the coordinating thread's live state.
- **Next**: what comes after, at a glance.
- **Needs you**: decision cards waiting on your answer, grouped by initiative, each with Review & reply, which opens the whole card in a modal over the board and answers it through the Kata task view.
- **Blocked**: Kata attention flags, open blockers, and coordinator threads waiting for your input, failed or asking a question. The navigation badge shows the count.
- **Counters**: ideas waiting for triage and decay candidates.
- **Usage**: plan windows and reset times for each provider account, merged across machines.
- **Disk**: free space per machine, collected through Rex and dysk, with the last data kept when a machine is offline.

## Requirements

Use BB 0.51 or later. Kata widgets need the kata CLI on the bb server machine. Disk needs the rex CLI on the bb server machine and dysk on each Rex host.
