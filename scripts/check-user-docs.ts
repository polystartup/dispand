// Checks the user docs in docs/user against the rules of docs/user/_conventions.md: file types,
// front matter, headings, raw HTML, container blocks, links and the sidebar, and what the build
// of dispand.com's docs refuses (names reserved for other docs URLs, links, images, a missing index
// page). Prints one `path:line: message` per problem and exits 1 when there is any.
// Usage: node scripts/check-user-docs.ts [docs folder]   (default: docs/user)
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

type Edition = "hosted" | "self-hosted";
const EDITIONS: Edition[] = ["hosted", "self-hosted"];
const ASIDES = ["note", "tip", "caution", "danger"];
const FRONT_KEYS = ["title", "description", "editions", "sidebar"];
const SIDEBAR_KEYS = ["order", "label"];
/** The top-level names other docs URLs of dispand.com use: the self-hosted docs sit under /docs/self-hosted/ (hosted target), releases under /docs/self-hosted/<major.minor>/ (self-hosted target). */
const RESERVED = [/^self-hosted$/i, /^(main|versions|\d+\.\d+)$/i];
/** The link schemes the site publishes. */
const SCHEMES = ["http:", "https:", "mailto:"];

/** One page: its editions, its headings' anchors (GitHub's slugs) and what links out of it. */
type Page = { file: string; editions: Edition[]; anchors: Set<string>; links: Link[] };
/** `hosted`: the link sits in a :::hosted block, where it may point to a page that only the hosted build adds. */
type Link = { line: number; target: string; shown: Edition[]; hosted: boolean };

/** Every problem under `root`, as `path:line: message` (path relative to the working directory). */
export function checkUserDocs(docs: string): string[] {
  const root = resolve(docs);
  const problems: string[] = [];
  const problem = (file: string, line: number, message: string) => problems.push(`${relative(process.cwd(), file)}:${line}: ${message}`);

  const files = walk(root, (file, why) => problem(file, 1, why));
  const pages = new Map<string, Page>();
  for (const file of files) {
    if (!file.endsWith(".md") || basename(file).startsWith("_")) continue;
    pages.set(
      file,
      readPage(file, (line, message) => problem(file, line, message)),
    );
  }

  for (const page of pages.values()) {
    for (const { line, target, shown, hosted } of page.links) {
      const fail = (message: string) => problem(page.file, line, `link to ${target}: ${message}`);
      const [path = "", anchor] = target.split("#", 2);
      if (/^https?:\/\//i.test(target)) continue;
      if (target.startsWith("#")) {
        if (!page.anchors.has(decodeURI(target.slice(1)))) fail("no such heading in this page");
        continue;
      }
      if (!path.endsWith(".md") || /^[a-z][a-z0-9+.-]*:|^[/\\]/i.test(path)) {
        fail("link another page by its relative .md path, or a public http(s) address");
        continue;
      }
      const dest = resolve(dirname(page.file), decodeURI(path));
      const found = pages.get(dest);
      if (!found) {
        if (hosted && dest.startsWith(root + sep) && !existsSync(dest)) continue; // a hosted-only page: the site's build checks it
        fail(dest.startsWith(root + sep) ? "no such page" : "outside the docs folder");
        continue;
      }
      if (anchor !== undefined && !found.anchors.has(decodeURI(anchor))) fail(`no heading "#${anchor}" in that page`);
      const missing = shown.filter((edition) => !found.editions.includes(edition));
      if (missing.length) fail(`shown in ${missing.join(" and ")}, where that page does not exist (put the link in a :::${found.editions.join("")} block)`);
    }
  }

  for (const name of readdirSync(root).sort()) {
    const slug = name.replace(/\.md$/, "");
    if (!name.startsWith("_") && RESERVED.some((reserved) => reserved.test(slug)))
      problem(join(root, name), 1, "the name is reserved for other docs URLs on dispand.com");
  }
  // Each docs build links to its start page: a missing one, or one for a single edition, fails it.
  const index = pages.get(join(root, "index.md"));
  if (!index) problem(join(root, "index.md"), 1, "index.md is missing: dispand.com links to it as the start page");
  else if (index.editions.length < 2) problem(index.file, 1, "index.md must be in both editions: leave `editions` out");

  checkSidebar(root, problem);
  return problems;
}

/** Every file under `root`; reports symlinks and files that are neither .md nor the root's _sidebar.json. */
function walk(root: string, report: (file: string, why: string) => void): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) report(path, "symlinks are not allowed");
      else if (stat.isDirectory()) visit(path);
      else if (!name.endsWith(".md") && !(dir === root && name === "_sidebar.json")) report(path, "only .md files (and _sidebar.json) are allowed");
      else out.push(path);
    }
  };
  visit(root);
  return out;
}

function readPage(file: string, report: (line: number, message: string) => void): Page {
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const page: Page = { file, editions: EDITIONS, anchors: new Set(), links: [] };

  // Front matter: the first line is `---`, and it ends at the next `---` line.
  const end = lines[0] === "---" ? lines.indexOf("---", 1) : -1;
  if (end < 0) {
    report(1, "the page must open with front matter between --- lines");
    return page;
  }
  page.editions = frontMatter(lines.slice(1, end), report);

  const slugs = new Map<string, number>();
  const inEdition: Edition[] = []; // the enclosing :::hosted / :::self-hosted block, at most one
  const blocks: { line: number; edition?: Edition }[] = []; // every open block
  let fence: string | undefined;

  for (let i = end + 1; i < lines.length; i++) {
    const text = lines[i] ?? "";
    const line = i + 1;

    // Fences and blocks may sit in a list item or a quote, as the site's parser reads them.
    const fenceMark = /^[ \t>]*(`{3,}|~{3,})/.exec(text)?.[1];
    if (fence) {
      if (fenceMark && fenceMark[0] === fence[0] && fenceMark.length >= fence.length && /^[ \t>]*[`~]+\s*$/.test(text)) fence = undefined;
      continue;
    }
    if (fenceMark) {
      fence = fenceMark;
      continue;
    }

    const heading = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(text);
    if (heading) {
      if (heading[1] === "#") report(line, "no # heading in the body: the title is the h1, sections start at ##");
      page.anchors.add(slug(heading[2] ?? "", slugs));
    }

    const container = /^[ \t>]*:{3,}(.*)$/.exec(text);
    if (container) {
      const open = /^([a-z-]+)(\[[^\]]*\])?$/.exec((container[1] ?? "").trim());
      if (!container[1]?.trim()) {
        if (!blocks.pop()) report(line, "closing ::: with no open block");
        else if (!blocks.some((b) => b.edition)) inEdition.length = 0;
      } else if (!open) report(line, "a block opens with :::name, optionally :::name[title]");
      else if (open[1] === "hosted" || open[1] === "self-hosted") {
        if (open[2]) report(line, `:::${open[1]} takes no title`);
        if (blocks.some((b) => b.edition)) report(line, "edition blocks cannot be nested");
        else inEdition.push(open[1]);
        blocks.push({ line, edition: open[1] });
      } else {
        if (!ASIDES.includes(open[1] ?? "")) report(line, `unknown block :::${open[1]} (allowed: ${[...ASIDES, ...EDITIONS].join(", ")})`);
        blocks.push({ line });
      }
      continue;
    }
    if (/^[ \t>]*::[a-z]/i.test(text)) report(line, "only container blocks (:::name) are allowed, no ::leaf directives");

    // What is left of the line once inline code is out: raw HTML and links live there.
    const prose = text.replace(/(`+)[^`]*?\1/g, "");
    // An autolink (<https://example.com>) is no tag. A tag may end on a later line.
    if (/<(?![a-z][a-z0-9+.-]*:[^\s<>]*>)\/?[a-z][^>\s]*(\s[^>]*)?>|<\/?[a-z][^>]*$|<!--|<![a-z]|<\?/i.test(prose)) report(line, "no raw HTML outside code");
    for (const autolink of prose.matchAll(/<([a-z][a-z0-9+.-]*:)[^\s<>]*>/gi))
      if (!SCHEMES.includes((autolink[1] ?? "").toLowerCase())) report(line, `links may only use ${SCHEMES.join(", ")}: ${autolink[0]}`);
    // Images are not published (the site refuses them). Their links aren't checked as pages.
    const images = /!\[[^\]]*\](\([^)]*\)|\[[^\]]*\])/g;
    if (images.test(prose)) report(line, "no images: the docs publish none for now");

    const shown = inEdition.length ? inEdition : page.editions;
    const targets = [...prose.replace(images, "").matchAll(/\]\(\s*(<[^>]*>|[^)\s]*)/g), ...prose.matchAll(/^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/g)];
    for (const match of targets) {
      const target = (match[1] ?? "").replace(/^<|>$/g, "");
      page.links.push({ line, target, shown: shown.filter((e) => page.editions.includes(e)), hosted: inEdition.includes("hosted") });
    }
  }
  for (const block of blocks) report(block.line, "block is never closed with :::");
  return page;
}

/** The page's editions, after reporting what its front matter gets wrong. */
function frontMatter(yaml: string[], report: (line: number, message: string) => void): Edition[] {
  const at = (key: string) => Math.max(1, yaml.findIndex((l) => l.startsWith(`${key}:`)) + 2);
  let data: unknown;
  try {
    data = parse(yaml.join("\n"));
  } catch (err) {
    report(2, `front matter is not valid YAML: ${(err as Error).message.split("\n")[0]}`);
    return EDITIONS;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    report(2, "front matter must be a set of key: value lines");
    return EDITIONS;
  }
  const front = data as Record<string, unknown>;
  for (const key of Object.keys(front))
    if (!FRONT_KEYS.includes(key)) report(at(key), `front matter key "${key}" is not allowed (allowed: ${FRONT_KEYS.join(", ")})`);
  for (const key of ["title", "description"]) {
    const value = front[key];
    if (typeof value !== "string" || !value.trim()) report(at(key), `${key} is required and must be text`);
  }
  if (typeof front.description === "string" && front.description.length > 160)
    report(at("description"), `description is ${front.description.length} characters, the limit is 160`);

  const sidebar = front.sidebar;
  if (sidebar !== undefined) {
    if (typeof sidebar !== "object" || sidebar === null || Array.isArray(sidebar)) report(at("sidebar"), "sidebar must hold order and label");
    else {
      const { order, label, ...rest } = sidebar as Record<string, unknown>;
      for (const key of Object.keys(rest)) report(at("sidebar"), `sidebar key "${key}" is not allowed (allowed: ${SIDEBAR_KEYS.join(", ")})`);
      if (order !== undefined && typeof order !== "number") report(at("sidebar"), "sidebar.order must be a number");
      if (label !== undefined && (typeof label !== "string" || !label.trim())) report(at("sidebar"), "sidebar.label must be text");
    }
  }

  const editions = front.editions;
  if (editions === undefined) return EDITIONS;
  if (Array.isArray(editions) && editions.length === 1 && EDITIONS.includes(editions[0] as Edition)) return [editions[0] as Edition];
  report(at("editions"), "editions must be [hosted] or [self-hosted], or left out for both");
  return EDITIONS;
}

/** GitHub's anchor for a heading: lowercase, punctuation out, spaces to `-`, `-1`, `-2` for repeats. */
function slug(heading: string, seen: Map<string, number>): string {
  const plain = heading.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*]/g, "");
  const base = plain
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count ? `${base}-${count}` : base;
}

/** _sidebar.json: an array of { label, directory }, listing every top-level directory, each existing. */
function checkSidebar(root: string, problem: (file: string, line: number, message: string) => void) {
  const file = join(root, "_sidebar.json");
  const dirs = readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name);
  let listed: unknown;
  try {
    if (lstatSync(file).isSymbolicLink()) return; // the walk reported it; its target is not ours to read
    listed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    problem(file, 1, err instanceof Error && "code" in err && err.code === "ENOENT" ? "_sidebar.json is missing" : "_sidebar.json is not valid JSON");
    return;
  }
  if (!Array.isArray(listed)) return problem(file, 1, "_sidebar.json must be an array of { label, directory }");
  const names = new Set<string>();
  for (const entry of listed as unknown[]) {
    const item = entry as Record<string, unknown> | null;
    const keys = item && typeof item === "object" ? Object.keys(item).sort().join() : "";
    if (keys !== "directory,label" || typeof item?.label !== "string" || typeof item.directory !== "string" || !item.label.trim()) {
      problem(file, 1, `every entry must be { "label": text, "directory": text }`);
      continue;
    }
    if (names.has(item.directory)) problem(file, 1, `directory "${item.directory}" is listed twice`);
    names.add(item.directory);
    if (!dirs.includes(item.directory)) problem(file, 1, `listed directory "${item.directory}" does not exist`);
  }
  for (const dir of dirs) if (!names.has(dir)) problem(file, 1, `directory "${dir}" is not listed`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..", "docs", "user"));
  if (!existsSync(root)) throw new Error(`no docs folder at ${root}`);
  const problems = checkUserDocs(root);
  for (const p of problems) console.error(p);
  process.exit(problems.length ? 1 : 0);
}
