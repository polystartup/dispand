import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { directorySkills } from "../db/schema.ts";
import { parseFrontmatter, splitSkillMd, withFrontmatterBudget } from "../skills/package.ts";
import type { PluginContents } from "./read-plugin.ts";
import { marketplaceUrl } from "./names.ts";
import type { Audit, SearchResult } from "./skills-directory.ts";

// Community skills: skills installed through the skill directory. A workspace's searches record what they read
// (`recordDirectorySkills`); an install from a repository one of them returned, whoever proposed it, keeps its skill
// package marked `community` (`plugins.install`), and every Job of an agent carrying it is steered from its start
// (`engine/steering.ts`). The mark comes from the source, never from what the install's input says. The card of a
// proposed install shows what it brings in, from the very read its reviewed token binds (`communityCard`).

/** Keeps what a search read, latest per skill: the repository it is read at, and the directory's numbers for it. */
export async function recordDirectorySkills(db: Db | Tx, workspaceId: string, result: SearchResult): Promise<void> {
  const seen = new Map(result.queries.flatMap((q) => q.skills.map((s) => [s.id, s] as const)));
  if (!seen.size) return;
  await db
    .insert(directorySkills)
    .values(
      [...seen.values()].map((s) => ({
        workspaceId,
        skillId: s.id,
        repository: repositoryKey(marketplaceUrl(s.repository)),
        name: s.name,
        page: s.page,
        installs: s.installs,
        audits: s.audits,
      })),
    )
    .onConflictDoUpdate({
      target: [directorySkills.workspaceId, directorySkills.skillId],
      set: {
        repository: sql`excluded.repository`,
        name: sql`excluded.name`,
        page: sql`excluded.page`,
        installs: sql`excluded.installs`,
        audits: sql`excluded.audits`,
        readAt: sql`now()`,
      },
    });
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** GitHub's `owner/repo` of an address as a Git fetch reads it (parsed: any case, port 443, `.git`, a trailing slash), or null. */
function githubRepo(url: string): string | null {
  const scp = /^git@github\.com:(.+)$/i.exec(url.trim());
  let path: string;
  try {
    const parsed = new URL(scp ? `ssh://git@github.com/${scp[1]}` : url.trim());
    if (!["github.com", "www.github.com"].includes(parsed.hostname.toLowerCase()) || parsed.search || parsed.hash) return null;
    // As the fetch reads it: escaped characters decoded (`%2D` is `-`).
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  const [owner, repo, ...rest] = path.split("/").filter(Boolean);
  const name = repo?.replace(/\.git$/i, "");
  return rest.length === 0 && owner && name && SEGMENT.test(owner) && SEGMENT.test(name) ? `${owner}/${name}`.toLowerCase() : null;
}

/** A repository's identity however its address is spelled: `github.com/owner/repo` for GitHub, else the address. */
export function repositoryKey(url: string): string {
  const github = githubRepo(url);
  return github ? `github.com/${github}` : url.trim();
}

/**
 * The directory's results whose repository is one of `urls` (an entry's marketplace, and the source it is read from),
 * by identity: none for sources the directory never gave this workspace.
 */
export function directorySkillsAt(db: Db | Tx, workspaceId: string, urls: string[]) {
  return db
    .select()
    .from(directorySkills)
    .where(and(eq(directorySkills.workspaceId, workspaceId), inArray(directorySkills.repository, urls.map(repositoryKey))));
}

/** Whether an install read from `urls` is a community skill: the directory gave this workspace one of them, whoever proposed it. */
export async function fromDirectory(db: Db | Tx, workspaceId: string, urls: string[]): Promise<boolean> {
  return (await directorySkillsAt(db, workspaceId, urls).limit(1)).length > 0;
}

/** A file as the card shows it: its path, its size, and its text when it is UTF-8 (invisible characters made visible). */
export type CardFile = { path: string; size: number; text: string | null };

/** A proposed community install, as its person reads it before approving. */
export type CommunityCard = {
  /** The Git address it is read at, and its commit: what the install's reviewed token binds. */
  source: string;
  sha: string;
  /** The entry's folder in the repository; null at its root. */
  path: string | null;
  /** The tree at that commit, on GitHub: built from `source` and `sha`, never from the repository's text. */
  tree: string | null;
  skills: {
    name: string;
    /** The `license` its `SKILL.md` states, as written. */
    license: string | null;
    /** It holds a file an agent on a runner can run: a script by its name or its `#!` line. */
    scripts: boolean;
    files: CardFile[];
    /** The directory's installs and audits for the skill by this name, as of when a search read them: nothing ties them to `sha`. */
    directory: { page: string; installs: number; audits: Audit[]; readAt: string } | null;
  }[];
};

const SCRIPT = /\.(sh|bash|zsh|fish|py|js|mjs|cjs|ts|mts|cts|rb|pl|php|ps1|psm1|bat|cmd|exe|bin)$/i;
const SHEBANG = [0x23, 0x21];
// A NUL too, which a proposal can't store.
const HIDDEN = /[\0\p{Default_Ignorable_Code_Point}]/gu;

/** UTF-8 text with every NUL, invisible or direction-changing character written out (`⟨U+202E⟩`), or null when it isn't text. */
function visibleText(content: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
    return text.replace(HIDDEN, (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
  } catch {
    return null;
  }
}

function licenseOf(files: { path: string; content: Uint8Array }[], skill: string): string | null {
  const md = files.find((f) => f.path === `${skill}/SKILL.md`) ?? files.find((f) => f.path.endsWith("SKILL.md"));
  // Read as the package loader reads it (a BOM dropped), then written out for the card like any text.
  const parts = md ? splitSkillMd(new TextDecoder().decode(md.content)) : null;
  if (!parts) return null;
  try {
    const license = (parseFrontmatter(parts.frontmatter) as { license?: unknown } | null)?.license;
    return typeof license === "string" && license.trim() ? visibleText(new TextEncoder().encode(license.trim().slice(0, 200))) : null;
  } catch {
    return null;
  }
}

function treeOf(source: string, sha: string, path: string | null): string | null {
  const repo = githubRepo(source);
  if (!repo || !/^[0-9a-f]{40,64}$/.test(sha)) return null;
  const at = path ? `/${path.split("/").map(encodeURIComponent).join("/")}` : "";
  return `https://github.com/${repo}/tree/${sha}${at}`;
}

/** Why the card can't show `picked` whole within a proposal (`limit` bytes), read before any text is rendered; null when it can. */
export function cardTooLarge(contents: PluginContents, picked: string[], limit: number): string | null {
  const size = contents.skills.filter((s) => picked.includes(s.name)).reduce((n, s) => n + s.files.reduce((m, f) => m + f.content.byteLength, 0), 0);
  return size > limit
    ? `This skill's files are too large to show the owner whole on a proposal (${size} bytes, at most ${limit}): pick another, or ask the owner to install it from Plugins › Discover`
    : null;
}

/** The card of an install of `picked` skills, from the read its token binds and the directory's results for its source. */
export function communityCard(
  read: { url: string; sha: string; nativeRoot?: string; contents: PluginContents },
  picked: string[],
  found: (typeof directorySkills.$inferSelect)[],
): CommunityCard {
  const path = read.nativeRoot && read.nativeRoot !== "." ? read.nativeRoot : null;
  return {
    source: read.url,
    sha: read.sha,
    path,
    tree: treeOf(read.url, read.sha, path),
    skills: withFrontmatterBudget(() =>
      read.contents.skills
        .filter((s) => picked.includes(s.name))
        .map((s) => {
          // The numbers of this very repository's skill: a marketplace's own listing says nothing of a source it points to.
          const listed = found.find((f) => f.repository === repositoryKey(read.url) && f.name.toLowerCase() === s.name.toLowerCase());
          return {
            name: s.name,
            license: licenseOf(s.files, s.name),
            scripts: s.files.some((f) => SCRIPT.test(f.path) || (f.content[0] === SHEBANG[0] && f.content[1] === SHEBANG[1])),
            files: s.files.map((f) => ({ path: f.path, size: f.content.byteLength, text: visibleText(f.content) })),
            directory: listed ? { page: listed.page, installs: listed.installs, audits: listed.audits, readAt: listed.readAt.toISOString() } : null,
          };
        }),
    ),
  };
}
