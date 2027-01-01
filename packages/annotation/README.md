# bb-annotation

Comments on text files and diffs for bb plugins, with saved notes and exports.
[Annotate](../../plugins/annotate) and the viewer in
[Files](../../plugins/file-tree) use it.

Add `"bb-annotation": "file:../../packages/annotation"` to the plugin's
`dependencies` and `@pierre/diffs` to its `devDependencies` for types. Use
`"preserveSymlinks": true` in its TypeScript compiler options, then run
`npm install --include=dev` in the plugin. The package ships source only. bb
supplies React, the plugin SDK and `@pierre/diffs` at runtime, and
`bb.pluginTailwindContent` lets the plugin build compile its classes. Linked
code cannot import the plugin's other dependencies, so the plugin passes its
own hash function.

- `FileReview` shows one text file with line numbers, comments, earlier notes
  and export actions. Key it by thread, environment and file. Pass a stable
  `load(signal)`. A new `load` function reads the file again and keeps the
  view if the text is the same. Export reads it again and stops if the text
  changed. Optional `fallback` shows the file another way when its text or its
  notes cannot be read. `lineNumbers` defaults to on.
- `Editor` shows a source file or a one-file patch with comments that the
  caller holds. A new `highlightedLines` object scrolls to those lines.
- `useDraft`, `ReviewFooter` and `EarlierNotes` save and export notes for a
  file or a comparison. Notes are saved in the calling plugin's thread
  metadata, so two plugins never share them. Without a thread they stay in
  memory.
- `readFile` reads a live file target through the SDK, and `fileKey`
  identifies it. Hash the key before saving it, as it can hold a machine path.

The tests of both plugins cover this package.
