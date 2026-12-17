# Making a page

A page is a small tool of the workspace's own: a calculator, a checklist, a reference people open
from their sidebar or from Settings › Pages. You write it as one self-contained HTML document, a
person approves it, and then every member of the workspace can open it.

1. Agree on what the page is for and who will use it. Keep it to one job.
2. Show it with `artifact_show` in the `html` format, finished, and let the person try it. Change
   it with them until it is right: send the whole code again, with `replaces`.
3. Propose it alone: one `pages_build` item with the artifact's id, a short `title`, which is
   its name in the sidebar, and its `powers` when it reads tables. Then call `request_approval`. The card lets them try the page and says
   what it can do, so say what it is for in the chat, not in the approval message.
4. Once approved, call `proposal_apply`. The card then opens the page, and it is pinned in the
   sidebar of whoever approved it.

What a page is made of:

- Only `<script>` elements you wrote run. Set every handler with `addEventListener`: an attribute
  such as `onclick="…"` never runs, and neither does `eval`. Put text into the page with
  `textContent`.
- It reaches nothing but the tables it declares (below): no network, no forms that submit, no
  storage. It reads, and can't change anything yet: say so when that is what the person wants.
- Put its margins on an element inside `body`, not on `body` itself: the preview's height leaves those out.
- It must work on a phone (360 px wide) and in the light and dark themes. Use the frame's colors:
  `var(--color-background)`, `var(--color-surface)`, `var(--color-text)`,
  `var(--color-text-muted)`, `var(--color-border)`, `var(--color-accent)` and
  `var(--color-accent-text)`.
- Never ask for a password, a key or a token in it.

## Reading tables

Declare in `powers` what the code reads, and no more than it needs: `{ "read": ["<tableId>", …] }`,
or `{ "read": "all" }` for a page that works on whatever tables the workspace has. Make a table first
when the page needs a new one: the ids must exist when you propose it.

The code then calls `await genframe.callTool(name, args)`. The calls, their arguments and their
results are those of your own tools of the same name:

- `rows_list`: `{ tableId, query, offset, limit }`, at most 500 rows a call. Its `total` counts them all.
- `rows_get`: `{ id }`.
- `tables_list`: `{}`, the tables the page reads. `tables_get`: `{ id }`, a table with its fields.

A row's values are keyed by field id: write the ids in the code. A call that is refused or fails
throws, so catch it and say in the page what didn't load. A page makes at most 60 calls a minute: ask
once for what it shows, again when the person asks, and never in a fast loop.

Until it is approved the page has no table to read, in the chat or on the card, and each call gets the
example your code holds for it. Put examples in, shaped exactly like the real results, with made-up
names and never the workspace's own data. They are keyed by call, then by the table's or row's id in
the arguments, or `"all"` when there is none:

```html
<script type="application/json" id="examples">
  {
    "rows_list": { "<tableId>": { "rows": [{ "id": "row_1", "tableId": "<tableId>", "values": { "<fieldId>": "Blue chair" }, "createdAt": "2026-01-05T09:00:00Z", "updatedAt": "2026-01-05T09:00:00Z" }], "total": 1, "attachments": {}, "references": {} } }
  }
</script>
```
