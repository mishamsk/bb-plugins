Mission control is one page in BB for what is in flight, what is blocked, and whether your machines and provider accounts have room to keep going.

## Overview

The page reads your Kata initiatives and the bb threads that coordinate them. Your Kata conventions (labels, lane and rank keys, attention flags) are plugin settings, so the board fits your workflow. It never writes to Kata. Each widget loads on its own and caches its results, so a slow source never holds up the rest.

## Widgets

- **Now and Next** show project-owned initiatives, leads, assignees and delivery progress. Expand a row for target repositories, owners, dependency waits, reviews and fixes.
- **Needs you** groups decisions, ordinary requests and bb prompts. **Review in Tasks** opens the exact ticket for notes, replies, resolution and recovery. Prompts open their bb threads. Answered decisions wait for the creator separately.
- **Blocked** lists explicit stalls and failed owner threads. The navigation badge counts each issue or thread once across Needs you and Blocked, and refreshes in the background, every 5 minutes by default.
- **Inactive threads** links to idle Now leads and delivery owners older than 48 hours by default.
- **Counters** show ideas waiting for triage and decay candidates across projects.
- **Pull requests** shows active and merged GitHub PRs recorded in Kata.
- **Usage**: plan windows and reset times for each provider account, merged across machines.
- **Disk**: free space per machine, collected through Rex and dysk, with the last data kept when a machine is offline.

## Requirements

Use BB 0.51 or later. Kata widgets need the kata CLI on the bb server machine. Install the Kata task view plugin for ticket reviews. Disk needs the rex CLI on the bb server machine and dysk on each Rex host.
