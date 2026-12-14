# Annotate

Add comments to one file or diff in bb. Export them as [revdiff Markdown](https://github.com/umputun/revdiff#output-format). You don't need the revdiff CLI.

## Use

1. Open a text file in a thread's side panel or expand one file in **Changes**. For rendered documents, switch to **Raw**.
2. Click **Annotate** above the code. Hover beside a line number and click **+** or drag it across a range on one side. **Comment on file** adds a single file-level note.
3. Type directly in any comment to edit it. **Remove** deletes it. Empty comments are skipped.
4. **Send to composer** appends the notes to the thread draft and closes the dialog. You decide when to submit. **Copy to clipboard** leaves the dialog open.

The dialog uses the text or patch bb supplies when you click **Annotate**. It has no revision picker and only shows the lines present in the patch. Closing the dialog discards its notes.

## Output

The file comment comes first, then comments in line order. Added lines use `(+)`, deleted lines use `(-)`, and plain or unchanged lines use `( )`.

```text
## src/parser.ts (file-level)
Keep the parser independent of the CLI.

## src/parser.ts:8 (-)
Keep this check.

## src/parser.ts:12-15 (+)
Can we reuse the existing helper?
```

## Install from this repository

Run `just check annotate` and `just install annotate` at the repository root. On a fresh checkout, run `just deps annotate` first.

Annotate uses bb's exclusive source and diff renderer slots and delegates the regular view to bb. If another renderer is selected, choose **Annotate** for the corresponding renderer in **Settings → Appearance**.
