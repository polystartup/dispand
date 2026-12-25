import { existsSync, globSync, readFileSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { type SkillFile, splitSkillMd } from "../skills/package.ts";

// The user guide (`docs/user`), shipped with the build: the Help page reads it, and Stem holds it as a
// second skill of its platform package (`dispand-guide`), its index in SKILL.md and each page read on demand.

/** The guide's editions: a page or block of the other one is left out. */
export type Edition = "self-hosted" | "hosted";
export const GUIDE_SKILL = "dispand-guide";

/** A page of the guide: `path` is its file's path without `.md` (`agents/stem`), `text` its Markdown body for this edition. */
export type GuidePage = { path: string; group: string; title: string; description: string; text: string };

type Front = { title?: unknown; description?: unknown; editions?: unknown; sidebar?: { order?: unknown } };
const ASIDES: Record<string, string> = { note: "Note", tip: "Tip", caution: "Caution", danger: "Danger" };

/**
 * The body for `edition`: the other edition's `:::hosted`/`:::self-hosted` blocks out, this one's markers out, and each aside as a
 * quote that opens with its kind (`> **Note:**`), which plain Markdown shows. Lines in code fences are never blocks. The guide's lint
 * (`scripts/check-user-docs.ts`) keeps blocks well formed and edition blocks unnested.
 */
export function forEdition(body: string, edition: string): string {
  const out: string[] = [];
  let fence: string | undefined;
  let edition_: { shown: boolean; depth: number } | undefined;
  let quote = 0;
  for (const line of body.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    const block = fence ? null : /^ {0,3}:::(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = undefined;
    } else if (mark) fence = mark;
    if (block) {
      const open = /^([a-z-]+)(?:\[([^\]]*)\])?$/.exec(block[1]!.trim());
      if (open && (open[1] === "hosted" || open[1] === "self-hosted")) {
        edition_ = { shown: open[1] === edition, depth: 0 };
        continue;
      }
      if (!open && edition_ && edition_.depth === 0) {
        edition_ = undefined;
        continue;
      }
      if (edition_) edition_.depth += open ? 1 : -1;
      if (edition_ && !edition_.shown) continue;
      if (open) {
        out.push(`${"> ".repeat(quote)}> **${ASIDES[open[1]!] ?? open[1]}${open[2] ? `: ${open[2]}` : ""}.**`, `${"> ".repeat(quote + 1)}`.trimEnd());
        quote++;
      } else quote = Math.max(0, quote - 1);
      continue;
    }
    if (edition_ && !edition_.shown) continue;
    out.push(quote ? `${"> ".repeat(quote)}${line}`.trimEnd() : line);
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The pages of `edition`, as the guide's sidebar orders them: the start page first, then each group's by `sidebar.order`, then title. */
export function readGuide(files: { path: string; text: string }[], groups: { label: string; directory: string }[], edition: string): GuidePage[] {
  const pages: (GuidePage & { rank: number; order: number })[] = [];
  for (const file of files) {
    if (!file.path.endsWith(".md") || file.path.split("/").some((segment) => segment.startsWith("_"))) continue;
    const parts = splitSkillMd(file.text);
    if (!parts) continue;
    const front = (parse(parts.frontmatter) ?? {}) as Front;
    if (Array.isArray(front.editions) && !front.editions.includes(edition)) continue;
    const path = file.path.slice(0, -".md".length);
    const directory = path.includes("/") ? path.split("/")[0]! : "";
    const rank = directory ? groups.findIndex((g) => g.directory === directory) : -1;
    pages.push({
      path,
      group: rank < 0 ? "" : groups[rank]!.label,
      title: String(front.title),
      description: String(front.description),
      text: forEdition(parts.body, edition),
      rank,
      order: typeof front.sidebar?.order === "number" ? front.sidebar.order : Number.MAX_SAFE_INTEGER,
    });
  }
  pages.sort((a, b) => a.rank - b.rank || a.order - b.order || a.title.localeCompare(b.title));
  return pages.map(({ rank: _rank, order: _order, ...page }) => page);
}

/** `text` with each link to a page of the guide (`../runners/add.md#x`), or to a section of its own (`#x`), turned into the Help page's address for it. */
export function helpLinks(text: string, from: string): string {
  const address = (path: string, hash: string) => `](/help?page=${encodeURIComponent(path).replaceAll("%2F", "/")}${hash})`;
  return text
    .replace(/\]\(\s*([^)\s:#]+)\.md(#[^)\s]*)?\s*\)/g, (_, target: string, hash: string | undefined) =>
      address(posix.normalize(posix.join(posix.dirname(from), target)), hash ?? ""),
    )
    .replace(/\]\(\s*(#[^)\s]+)\s*\)/g, (_, hash: string) => address(from, hash));
}

/** The guide as Stem's skill: SKILL.md (what it is for and the index) and every page under `pages/`, its links still relative. */
export function guideSkillFiles(pages: GuidePage[]): SkillFile[] {
  const encode = (text: string) => new TextEncoder().encode(text);
  const index: string[] = [];
  let group: string | undefined;
  for (const page of pages) {
    if (page.group !== group) index.push("", `## ${page.group || "Start"}`, "");
    group = page.group;
    index.push(`- pages/${page.path}.md: ${page.title}. ${page.description}`);
  }
  const skill = [
    "---",
    `name: ${GUIDE_SKILL}`,
    "description: Dispand's user guide, for the version this workspace runs. Use it to answer how-to questions and what a word means, and name the page you answered from.",
    "---",
    "",
    "# Dispand's user guide",
    "",
    "The guide people read on the Help page, for the version they run. When someone asks how to do something in Dispand or what one of its",
    "words means, read the page below that fits, then answer from it in a few sentences. Don't answer from memory when a page covers it.",
    "Read it with your file-reading tool (Read in Claude Code, `read_skill` on a cloud harness). On Codex, use `cat` with the file's absolute",
    "path, alone in its command: any other command, or a pipe or `;` after it, asks the owner first.",
    "",
    "End your answer with the page you used, as a link to it on the Help page: `[<title>](/help?page=<path>)`, where `<path>` is the",
    "page's path below without `pages/` and `.md` (`[Stem](/help?page=agents/stem)`), also when you read the workspace to answer. If no page answers, say so: don't guess a step or a",
    "label.",
    ...index,
    "",
  ].join("\n");
  return [
    { path: `${GUIDE_SKILL}/SKILL.md`, content: encode(skill) },
    ...pages.map((p) => ({ path: `${GUIDE_SKILL}/pages/${p.path}.md`, content: encode(`# ${p.title}\n\n${p.description}\n\n${p.text}\n`) })),
  ];
}

// The package's tarball and the demo carry the guide in `./guide/`, beside this module; in the repository it is docs/user.
const guideDirectory = ["./guide/", "../../../../docs/user/"].map((path) => fileURLToPath(new URL(path, import.meta.url))).find((dir) => existsSync(dir))!;

const sources = globSync("**/*.md", { cwd: guideDirectory }).map((path) => ({
  path: path.split(sep).join("/"),
  text: readFileSync(join(guideDirectory, path), "utf8"),
}));
const sidebar = JSON.parse(readFileSync(join(guideDirectory, "_sidebar.json"), "utf8")) as { label: string; directory: string }[];

/** This build's guide, in the edition the install serves (`setGuideEdition`): self-hosted unless it says otherwise. */
export let GUIDE: GuidePage[] = readGuide(sources, sidebar, "self-hosted");

/** Reads this build's guide again for `edition`; `assistant/skill.ts`'s `setGuideEdition` calls it, before anything reads the guide. */
export function readGuideFor(edition: Edition): void {
  GUIDE = readGuide(sources, sidebar, edition);
}
