# Changelog

## Unreleased

Author: @mishamsk

- Add the Tasks page with Ready, In progress, Blocked, By initiative and Recent tabs, read from Kata with a short cache.
- Show an item's body, comments, links and recent activity in a detail pane beside the list, or as a full sheet on narrow pages.
- Group rows by project, initiative or owner; hide someday items and excluded projects and labels; show closed children in By initiative on request.
- Comment on, or resolve, items flagged for attention as the configured write actor; Resolve clears the flag only when the item has not changed.
- Check every kata call against a fixed table of reads and the two writes before it starts.
- Require an explicit Kata endpoint, retry connect timeouts once with Go's own DNS resolver, keep each list's last complete copy when Kata is unreachable, and remove credentials from error text.
- Link each initiative back to Mission control when it is installed, and open `initiatives/<ref>` as that initiative alone.
- Add a skill that tells agents how to read the tabs and what the plugin writes.
