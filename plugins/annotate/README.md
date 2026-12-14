# Annotate

Add comments to one file or diff in bb. Export them as [revdiff Markdown](https://github.com/umputun/revdiff#output-format). You don't need the revdiff CLI.

## Use

1. Click a file link in chat. In the side panel, click **Annotate** below the file path for source code or above the **Preview / Raw** controls for Markdown. For a diff, open **Changes**, expand one file with the chevron beside its name, then click **Annotate** above the patch.
2. Hover beside a line number and click **+** or drag it across a range on one side. **Comment on file** adds a single file-level note.
3. Type directly in any comment to edit it. **Remove** deletes it. Empty comments are skipped.
4. **Send to composer** appends the notes to the thread draft and closes the dialog. You decide when to submit. **Copy to clipboard** leaves the dialog open.

The dialog uses bb's source text or patch. A link to a line opens the dialog at that line. For live Markdown files, **Annotate** reads the current source on click, so line numbers refer to the Markdown source. The dialog has no revision picker and only shows the lines present in the patch. Closing it discards its notes.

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

For live `.md` and `.markdown` links, Annotate wraps bb's normal preview through a file opener. Close any existing file tab and reopen the link after installation. If you use another opener, right-click the link and choose **Open with Annotate** for one open, or select **Annotate** under **Settings → Files → File openers**. In bb's built-in preview, including Git snapshots, switch to **Raw** to use the source renderer.
