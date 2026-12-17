# Making a page

A page is a small tool of the workspace's own: a calculator, a checklist, a reference people open
from their sidebar or from Settings › Pages. You write it as one self-contained HTML document, a
person approves it, and then every member of the workspace can open it.

1. Agree on what the page is for and who will use it. Keep it to one job.
2. Show it with `artifact_show` in the `html` format, finished, and let the person try it. Change
   it with them until it is right: send the whole code again, with `replaces`.
3. Propose it alone: one `pages_build` item with the artifact's id and a short `title`, which is
   its name in the sidebar. Then call `request_approval`. The card lets them try the page and says
   what it can do, so say what it is for in the chat, not in the approval message.
4. Once approved, call `proposal_apply`. The card then opens the page, and it is pinned in the
   sidebar of whoever approved it.

What a page is made of:

- Only `<script>` elements you wrote run. Set every handler with `addEventListener`: an attribute
  such as `onclick="…"` never runs, and neither does `eval`. Put text into the page with
  `textContent`.
- It reaches nothing: no network, no forms that submit, no storage. It can't read the workspace's
  tables yet, so never make one that looks as if it showed live data: say so when that is what the
  person wants.
- It must work on a phone (360 px wide) and in the light and dark themes. Use the frame's colors:
  `var(--color-background)`, `var(--color-surface)`, `var(--color-text)`,
  `var(--color-text-muted)`, `var(--color-border)`, `var(--color-accent)` and
  `var(--color-accent-text)`.
- Never ask for a password, a key or a token in it.
