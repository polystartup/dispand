// The user docs' checker (`scripts/check-user-docs.ts`, run by `pnpm run lint`): each rule of
// docs/user/_conventions.md, passing and failing, on small trees.
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { checkUserDocs } from "../../../scripts/check-user-docs.ts";

let root: string;
beforeEach(async () => (root = await mkdtemp(join(tmpdir(), "user-docs-"))));
afterEach(() => rm(root, { recursive: true, force: true }));

const FRONT = "title: A page\ndescription: What it says.";
const page = (body = "", front = FRONT) => `---\n${front}\n---\n\n${body}\n`;

/** A tree of files (the sidebar lists `g` unless given, and the start page is there unless `index` is null), checked. */
async function check(files: Record<string, string>, sidebar: unknown = [{ label: "G", directory: "g" }], index: string | null = page()) {
  for (const [path, text] of Object.entries({ "_sidebar.json": JSON.stringify(sidebar), ...(index === null ? {} : { "index.md": index }), ...files })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  return checkUserDocs(root);
}
const only = (problems: string[], text: string) => {
  expect(problems).toHaveLength(1);
  expect(problems[0]).toContain(text);
};

test("a valid tree passes, with the underscore files left unchecked as pages", async () => {
  const problems = await check({
    "_conventions.md": "no front matter, # h1 and <b>html</b>: not a page\n",
    "g/a.md": page("## Section\n\nSee [b](b.md#other-section) and [site](https://example.com/x).", `${FRONT}\nsidebar:\n  order: 2\n  label: A`),
    "g/b.md": page("## Other section"),
  });
  expect(problems).toEqual([]);
});

describe("files", () => {
  test("only .md files and the root's _sidebar.json", async () => {
    only(await check({ "g/a.md": page(), "g/image.png": "x" }), "g/image.png:1: only .md files");
  });
  test("no symlinks", async () => {
    await mkdir(join(root, "g"), { recursive: true });
    await writeFile(join(root, "g", "a.md"), page());
    await symlink(join(root, "g", "a.md"), join(root, "g", "b.md"));
    only(await check({}), "g/b.md:1: symlinks are not allowed");
  });
});

describe("front matter", () => {
  test("is required", async () => only(await check({ "g/a.md": "## No front matter\n" }), "must open with front matter"));
  test("title and description are required", async () => {
    const problems = await check({ "g/a.md": page("", "editions: [hosted]") });
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toMatch(/title is required[^]*description is required/);
  });
  test("other keys are refused, in the page and under sidebar", async () => {
    only(await check({ "g/a.md": page("", `${FRONT}\ntemplate: splash`) }), 'key "template" is not allowed');
    only(await check({ "g/a.md": page("", `${FRONT}\nsidebar:\n  hidden: true`) }), 'sidebar key "hidden"');
  });
  test("description is 160 characters or fewer", async () => {
    expect(await check({ "g/a.md": page("", `title: T\ndescription: ${"x".repeat(160)}`) })).toEqual([]);
    only(await check({ "g/a.md": page("", `title: T\ndescription: ${"x".repeat(161)}`) }), "161 characters");
  });
  test("editions is [hosted] or [self-hosted]", async () => {
    expect(await check({ "g/a.md": page("", `${FRONT}\neditions: [hosted]`), "g/b.md": page("", `${FRONT}\neditions: [self-hosted]`) })).toEqual([]);
    only(await check({ "g/a.md": page("", `${FRONT}\neditions: [hosted, self-hosted]`) }), "editions must be");
    only(await check({ "g/a.md": page("", `${FRONT}\neditions: [cloud]`) }), "editions must be");
  });
  test("sidebar.order is a number", async () => only(await check({ "g/a.md": page("", `${FRONT}\nsidebar:\n  order: first`) }), "sidebar.order"));
});

describe("body", () => {
  test("no # heading, but ## and # inside code are fine", async () => {
    expect(await check({ "g/a.md": page("## Fine\n\n```sh\n# a comment\n```\n\n~~~\n# also code\n~~~") })).toEqual([]);
    only(await check({ "g/a.md": page("# Again the title") }), "g/a.md:6: no # heading");
  });
  test("a fence needs its own closing mark", async () => {
    only(await check({ "g/a.md": page("````\n```\n# still code\n````\n\n# real") }), "g/a.md:11: no # heading");
  });
  test("no raw HTML outside code", async () => {
    expect(await check({ "g/a.md": page("Use `<div>` and <https://example.com> and 1 < 2.\n\n```html\n<b>x</b>\n```") })).toEqual([]);
    only(await check({ "g/a.md": page("A <b>bold</b> word.") }), "no raw HTML");
    only(await check({ "g/a.md": page("<!-- hidden -->") }), "no raw HTML");
    only(await check({ "g/a.md": page('<img src="x">') }), "no raw HTML");
  });
  test("a tag that ends on a later line is raw HTML too", async () => {
    only(await check({ "g/a.md": page('Text <img src="x"\n onerror="y"> more.') }), "g/a.md:6: no raw HTML");
  });
  test("images are refused, inline and by reference", async () => {
    only(await check({ "g/a.md": page("![shot](https://example.com/shot.png)") }), "no images");
    only(await check({ "g/a.md": page("![shot][r]\n\n[r]: https://example.com/shot.png") }), "no images");
    expect(await check({ "g/a.md": page("`![x](y.png)` and a bang! [x](https://example.com)") })).toEqual([]);
  });
});

describe("blocks", () => {
  test("asides with an optional title and edition blocks are allowed", async () => {
    const body = ":::note\nx\n:::\n\n:::caution[Back up first]\nx\n:::\n\n:::hosted\nx\n:::\n\n:::self-hosted\nx\n:::";
    expect(await check({ "g/a.md": page(body) })).toEqual([]);
  });
  test("other blocks are refused", async () => only(await check({ "g/a.md": page(":::spoiler\nx\n:::") }), "unknown block :::spoiler"));
  test("leaf directives are refused", async () => only(await check({ "g/a.md": page("::video[x]") }), "no ::leaf directives"));
  test("an edition block cannot nest in another", async () => {
    only(await check({ "g/a.md": page(":::hosted\n:::self-hosted\nx\n:::\n:::") }), "cannot be nested");
  });
  test("an aside can sit in an edition block", async () => {
    expect(await check({ "g/a.md": page(":::hosted\n:::tip\nx\n:::\n:::") })).toEqual([]);
  });
  test("every block is closed, and every closing has a block", async () => {
    only(await check({ "g/a.md": page(":::note\nx") }), "g/a.md:6: block is never closed");
    only(await check({ "g/a.md": page("x\n:::") }), "closing ::: with no open block");
  });
  test("a block in a quote or a list item is checked too", async () => {
    only(await check({ "g/a.md": page("> :::spoiler\n> x\n> :::") }), "unknown block :::spoiler");
    only(await check({ "g/a.md": page("1. Step\n\n    :::spoiler\n    x\n    :::") }), "unknown block :::spoiler");
    expect(await check({ "g/a.md": page("1. Step\n\n    ```md\n    :::nope\n    ```") })).toEqual([]);
  });
  test("block marks in code are text", async () => expect(await check({ "g/a.md": page("```md\n:::nope\n```") })).toEqual([]));
});

describe("links", () => {
  test("relative .md links resolve, with their anchors", async () => {
    const files = { "g/b.md": page("## Add a runner\n\n## Add a runner\n\n## What's `new`?"), "h/c.md": page() };
    const sidebar = [
      { label: "G", directory: "g" },
      { label: "H", directory: "h" },
    ];
    const ok = "[x](b.md#add-a-runner) [x](b.md#add-a-runner-1) [x](b.md#whats-new) [x](../h/c.md)";
    expect(await check({ ...files, "g/a.md": page(ok) }, sidebar)).toEqual([]);
    only(await check({ "g/a.md": page("[x](missing.md)") }, sidebar), "no such page");
    only(await check({ "g/a.md": page("[x](b.md#nope)") }, sidebar), 'no heading "#nope"');
  });
  test("reference definitions and images are links too", async () => {
    only(await check({ "g/a.md": page("[x][r]\n\n[r]: gone.md") }), "no such page");
    only(await check({ "g/a.md": page("![x](shot.png)") }), "no images");
  });
  test("autolinks may only use http, https or mailto", async () => {
    expect(await check({ "g/a.md": page("<https://example.com> and <mailto:you@example.com>") })).toEqual([]);
    only(await check({ "g/a.md": page("<javascript:alert(1)>") }), "links may only use http:, https:, mailto:");
    only(await check({ "g/a.md": page("<ftp://example.com/x>") }), "links may only use");
  });
  test("http(s) links are left alone; other links are refused", async () => {
    expect(await check({ "g/a.md": page("[x](https://example.com/a.md) [y](http://example.com/zz)") })).toEqual([]);
    for (const target of ["../../src/x.ts", "b", "/g/b.md", "mailto:you@example.com", "javascript:alert(1)", "//example.com/b.md"]) {
      only(await check({ "g/a.md": page(`[x](${target})`) }), "link another page");
    }
  });
  test("a link out of the docs folder is refused, an underscore file is no page", async () => {
    only(await check({ "g/a.md": page("[x](../../a.md)") }), "outside the docs folder");
    only(await check({ "g/a.md": page("[x](../_conventions.md)"), "_conventions.md": page() }), "no such page");
  });
  test("a link to a heading of the same page is checked against its headings", async () => {
    expect(await check({ "g/a.md": page("## Add a runner\n\nSee [x](#add-a-runner).") })).toEqual([]);
    only(await check({ "g/a.md": page("## Add a runner\n\nSee [x](#nope).") }), "link to #nope: no such heading in this page");
  });
  test("in a :::hosted block, a link may point to a page only the hosted build has", async () => {
    expect(await check({ "g/a.md": page(":::hosted\n[x](hosted-only.md) [y](../other/hosted-only.md#s)\n:::") })).toEqual([]);
    only(await check({ "g/a.md": page("[x](hosted-only.md)") }), "no such page");
    only(await check({ "g/a.md": page(":::self-hosted\n[x](hosted-only.md)\n:::") }), "no such page");
    only(await check({ "g/a.md": page(":::hosted\n[x](../../outside.md)\n:::") }), "outside the docs folder");
    only(await check({ "g/a.md": page(":::hosted\n[x](../_conventions.md)\n:::"), "_conventions.md": page() }), "no such page");
  });
  test("in a :::hosted block, a link to a page that exists still has to exist in hosted", async () => {
    only(
      await check({
        "g/a.md": page(":::hosted\n[x](self.md)\n:::"),
        "g/self.md": page("", `${FRONT}\neditions: [self-hosted]`),
        "g/b.md": page("## Yes"),
      }),
      "shown in hosted",
    );
  });
  test("links in code are not links", async () => expect(await check({ "g/a.md": page("`[x](gone.md)`\n\n```\n[x](gone.md)\n```") })).toEqual([]));

  describe("editions", () => {
    const both = page();
    const hosted = page("", `${FRONT}\neditions: [hosted]`);
    const self = page("", `${FRONT}\neditions: [self-hosted]`);
    test("a page for both editions cannot link to one for a single edition", async () => {
      only(await check({ "g/a.md": page("[x](self.md)"), "g/self.md": self }), "shown in hosted");
      only(await check({ "g/a.md": page("[x](hosted.md)"), "g/hosted.md": hosted }), "shown in self-hosted");
    });
    test("unless the link sits in a block of the page's edition", async () => {
      expect(await check({ "g/a.md": page(":::self-hosted\n[x](self.md)\n:::"), "g/self.md": self })).toEqual([]);
      only(await check({ "g/a.md": page(":::hosted\n[x](self.md)\n:::"), "g/self.md": self }), "shown in hosted");
    });
    test("a page for one edition links to its own, or to both", async () => {
      expect(await check({ "g/a.md": page("[x](b.md) [y](self.md)", `${FRONT}\neditions: [self-hosted]`), "g/b.md": both, "g/self.md": self })).toEqual([]);
      only(await check({ "g/a.md": page("[x](hosted.md)", `${FRONT}\neditions: [self-hosted]`), "g/hosted.md": hosted }), "shown in self-hosted");
    });
    test("a link shown in no edition has nothing to break", async () => {
      expect(await check({ "g/a.md": page(":::hosted\n[x](b.md)\n:::", `${FRONT}\neditions: [self-hosted]`), "g/b.md": self })).toEqual([]);
    });
  });
});

describe("what dispand.com refuses", () => {
  test("a top-level directory used by other docs URLs is reserved", async () => {
    const sidebar = [
      { label: "G", directory: "g" },
      { label: "X", directory: "main" },
    ];
    only(await check({ "g/a.md": page(), "main/a.md": page() }, sidebar), "main:1: the name is reserved");
  });
  test("so is a top-level page named like a version or the other target", async () => {
    only(await check({ "g/a.md": page(), "1.2.md": page() }), "1.2.md:1: the name is reserved");
  });
  test("self-hosted is reserved for the hosted docs", async () => {
    only(await check({ "g/a.md": page(), "self-hosted.md": page() }), "self-hosted.md:1: the name is reserved");
  });
  test("a nested page or an underscore file may use the name", async () => {
    expect(await check({ "g/a.md": page("## x"), "g/main.md": page(), "_main.md": "# not published" })).toEqual([]);
  });
  test("the start page exists and is in both editions", async () => {
    only(await check({ "g/a.md": page() }, undefined, null), "index.md:1: index.md is missing");
    only(await check({ "g/a.md": page() }, undefined, page("", `${FRONT}\neditions: [hosted]`)), "index.md must be in both editions");
  });
});

describe("sidebar", () => {
  test("lists every top-level directory", async () => only(await check({ "g/a.md": page(), "h/b.md": page() }), 'directory "h" is not listed'));
  test("lists only directories that exist", async () => {
    only(
      await check({ "g/a.md": page() }, [
        { label: "G", directory: "g" },
        { label: "X", directory: "x" },
      ]),
      'listed directory "x" does not exist',
    );
  });
  test("is an array of { label, directory }", async () => {
    only(await check({ "g/a.md": page() }, { g: "G" }), "must be an array");
    expect((await check({ "g/a.md": page() }, [{ label: "G", directory: "g", order: 1 }])).join("\n")).toContain("every entry must be");
    only(
      await check({ "g/a.md": page() }, [
        { label: "G", directory: "g" },
        { label: "G2", directory: "g" },
      ]),
      "listed twice",
    );
  });
  test("a symlinked sidebar is refused and not read", async () => {
    await writeFile(join(root, "target.md"), page());
    await writeFile(join(root, "index.md"), page());
    await symlink(join(root, "target.md"), join(root, "_sidebar.json"));
    only(checkUserDocs(root), "_sidebar.json:1: symlinks are not allowed");
  });
  test("is required", async () => {
    await writeFile(join(root, "index.md"), page());
    expect(checkUserDocs(root)).toEqual([expect.stringContaining("_sidebar.json is missing")]);
  });
});
