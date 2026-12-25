---
title: Writing the user docs
description: How the pages in docs/user are written, so dispand.com/docs can build them for each edition and version.
---

<!-- This file starts with "_", so the docs site never publishes it. -->

`docs/user/` holds the user documentation that dispand.com/docs publishes. The site builds it
once per target:

- **Hosted** (`/docs/`): this folder at the commit app.dispand.com runs, plus hosted-only pages
  kept with the hosted code.
- **Self-hosted** (`/docs/self-hosted/`): this folder on `main`, which the `latest` image runs.
- **Each release** (`/docs/self-hosted/<major.minor>/`): this folder at the newest patch tag of
  that minor.

So a change that alters what a person sees or does (a label, a default, a limit, a setting, a
step, an environment variable) updates these pages in the same pull request. The docs of a
release are then right for that release.

## Files

- One page per `.md` file, in the directory of its sidebar group. The groups and their order are
  in `_sidebar.json`. Every top-level directory is listed there, and every listed directory exists.
- File and directory names are lowercase words joined by `-`. They are the URL: renaming one
  breaks links, so rename only with a reason.
- Plain Markdown (`.md`) only. No MDX, no raw HTML (no `<tag>` outside code), no images for now.
  Content from this folder is published as is, so nothing in it may run code.
- Files whose name starts with `_` are never published.
- `index.md` at the top is the start page of every edition: it has no `editions` key. The top-level names `main`, `versions`, `self-hosted` and `<number>.<number>` are reserved for other docs URLs.

## Front matter

Each page opens with YAML front matter. Only these keys are allowed:

```yaml
---
title: Add a runner # required: the page's only h1, sentence case
description: Pair a machine you control so agents can run Claude Code or Codex on it. # required, 160 characters or fewer
editions: [self-hosted] # optional: [hosted] or [self-hosted]; left out = both
sidebar:
  order: 2 # optional: position in its group, lower first
  label: Add a runner # optional: shorter text for the sidebar
---
```

The body never has a `# ` heading: the title is the h1. Sections start at `##`.

## Editions

Most pages are the same in both editions. When an edition changes a step or a fact, use a block:

```md
:::self-hosted
Browser notifications need the app to be served over HTTPS.
:::

:::hosted
app.dispand.com is always served over HTTPS, so browser notifications are available.
:::
```

The other edition's block is removed at build time, and the block shows no box or label, so the
text must read well on its own. Don't nest these blocks. A whole page for one edition uses
`editions:` in its front matter instead.

A link must exist in every edition that shows it: a page for both editions may link to a
self-hosted-only page only from inside a `:::self-hosted` block.

## Asides

Only Starlight's four asides, each for a reason the reader needs:

- `:::note` for context worth knowing;
- `:::tip` for a shortcut;
- `:::caution` for a mistake that costs time;
- `:::danger` for one that loses data or exposes a secret.

An aside can carry a title: `:::caution[Back up first]`.

## Links

- Link other pages by relative path with the `.md` extension (`[Add a runner](../runners/add.md)`,
  with `#section-slug` when needed), so links work on GitHub and on the site. Link a section of
  the same page with `#section-slug`.
- Inside a `:::hosted` block, a link may point to a hosted-only page, which lives with the hosted
  code and not in this folder. This check can't resolve it; the dispand.com build checks it when
  it assembles the hosted docs.
- Link outside this folder only to public addresses: the repository, its releases and issues, a
  provider's documentation. Never link to source files.
- Links, autolinks included, use `http`, `https`, a relative `.md` path or a same-page `#section-slug`, and there are no images: the site refuses them.

## Writing

- Write for a technical founder or a small team who uses Claude Code or Codex every day. Write
  each page as one kind: a tutorial (learn by doing), a how-to (reach a goal), a reference
  (look something up) or an explanation (understand why).
- Address the reader as "you", in short declarative sentences. Use the product's nouns (Stem,
  agent, harness, runner, trigger, Job, Inbox, Question, Approval, proposal, table, page,
  workspace, organization).
- Quote UI labels exactly as the app shows them, in bold: **Add runner**. Put commands, file
  names, environment variables and values in code.
- Every statement must hold for the code at the same commit. Describe what exists, not plans. Say
  when something isn't possible (for example: there is no screen to change your password).
- Never claim Dispand is the only or first of anything. Don't write "simply" or "just", and
  don't use hype words, emoji or em dashes.
- Use example names: `dispand.example.com`, `you@example.com`, Acme. Never use real people,
  hosts, addresses or keys.

## Checks

`pnpm run lint` runs `scripts/check-user-docs.ts`. It checks:

- front matter keys and lengths;
- no h1 in the body;
- `.md` only, and no raw HTML;
- the allowed blocks, with no nested edition block;
- relative links resolve, in every edition that shows them;
- `_sidebar.json` matches the directories.
