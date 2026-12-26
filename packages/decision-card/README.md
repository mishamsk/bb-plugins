# Decision card

[Kata task view](../../plugins/kata-task-view) owns ticket reviews.
[Mission control](../../plugins/mission-control) uses the plain web link
renderer (`web-text.tsx`) and [links to Tasks](../../plugins/kata-task-view/README.md#links)
with the ticket's project-qualified reference and UID.

## Review and replies

- `panel.tsx` shows the decision, options, recommendation, evidence, answer
  and delivery. Reply sends one answer with its notes through Tasks. Finish
  completes an interrupted reply without posting a second answer.
- The card uses the ticket status, human attention and `decision.answer_id`.
  An unanswered human request needs you. An open answered decision waits
  for its creator. An open decision with neither flag nor answer is open.
  A closed decision is handled. Comment wording has no effect on state.
- For ordinary attention requests, `composer.tsx` offers Comment and Resolve.
  `target.ts` checks whether a Resolve confirmation is still current.
- `store.ts` keeps drafts, notes and pending sends for the page. Browser
  local storage preserves unsent text and the request ID of a send with
  an unknown outcome across reloads. Reply drafts are bound to the write
  scope, issue UID and question.

## Annotations

`annotate.tsx` provides line selection and notes on the description. It
loads in its own chunk using bb's shared `@pierre/diffs/react` runtime and
`experimental_useCodeTheme`. Tasks lists `@pierre/diffs` as a development
dependency for its types.

Tasks registers `doc-viewer.tsx` as **Annotate for card**, a file opener
for linked Markdown and HTML documents. `linked.ts` tracks which card
opened each document and builds compact references for the reply.

## Build

This package ships source only. bb supplies React and the plugin SDK at
runtime. Each consuming plugin sets `preserveSymlinks` so TypeScript resolves
the types from the plugin. Tasks checks `types.ts` against its RPC contract
at compile time and validates `fixtures/card.json` as a detail response.
Rebuild the consuming plugin when its bundled source changes.
