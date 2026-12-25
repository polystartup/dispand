import { AsyncLocalStorage } from "node:async_hooks";
import { isSafeRelativePath, storable } from "@dispand/runner-protocol";
import { parse, stringify, type DocumentOptions, type ParseOptions, type SchemaOptions, type ToJSOptions } from "yaml";
import { type MessageKey, type MessageValues, SayError } from "../messages/index.ts";

/** The platform skill's package name, and its first skill's; the user guide is its second (`assistant/skill.ts`). */
export const PLATFORM_SKILL = "dispand-platform";
/** A skill's name, which is also its folder in a package; package names follow it too. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_FILES = 500;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
/** Claude Code's limit on a skill's description. */
export const MAX_DESCRIPTION = 1024;
/**
 * A frontmatter read at most, in characters, and all of one read's together (a package, or a
 * plugin with its skills and agents). Some YAML takes a few microseconds a character, and
 * duplicate keys quadratic time: these bound how long one read holds the event loop.
 */
export const MAX_FRONTMATTER = 8 * 1024;
export const MAX_FRONTMATTERS = 128 * 1024;

/** A file of a skill package: `path` is `<skill>/<path inside the skill>`. */
export type SkillFile = { path: string; content: Uint8Array };

/** Why a package can't be stored; `path` names the file at fault, when there is one. */
export class PackageError extends SayError {
  override name = "PackageError";
  constructor(
    key: MessageKey,
    readonly path?: string,
    values: MessageValues = {},
  ) {
    super(key, path === undefined ? values : { ...values, path });
  }
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** The YAML frontmatter of a `SKILL.md` and the Markdown after it; null without a frontmatter. */
export function splitSkillMd(text: string): { frontmatter: string; body: string } | null {
  const match = FRONTMATTER.exec(text);
  return match ? { frontmatter: match[1]!, body: text.slice(match[0].length) } : null;
}

/** A frontmatter past `MAX_FRONTMATTER`, or past what is left of its read's `MAX_FRONTMATTERS`: never parsed. */
export class FrontmatterTooLarge extends Error {
  override name = "FrontmatterTooLarge";
}

const frontmatterBudget = new AsyncLocalStorage<{ left: number }>();

/** Runs `read` under a fresh frontmatter budget, or within the one already running (a plugin's read, its skills' checks included). */
export function withFrontmatterBudget<T>(read: () => T): T {
  return frontmatterBudget.getStore() ? read() : frontmatterBudget.run({ left: MAX_FRONTMATTERS }, read);
}

/** A frontmatter's YAML, charged to the running budget; throws `FrontmatterTooLarge` past it, else as `parse` does. */
export function parseFrontmatter(frontmatter: string, options: ParseOptions & DocumentOptions & SchemaOptions & ToJSOptions = {}): unknown {
  const budget = frontmatterBudget.getStore();
  if (frontmatter.length > MAX_FRONTMATTER || (budget && (budget.left -= frontmatter.length) < 0)) throw new FrontmatterTooLarge();
  // Warnings (an unknown tag...) would print one line each.
  return parse(frontmatter, { logLevel: "error", ...options });
}

/** A `SKILL.md` for a user-made skill: its frontmatter (`name`, `description`) then the instructions. */
export function skillMd(name: string, description: string, instructions: string): Uint8Array {
  return new TextEncoder().encode(`---\n${stringify({ name, description })}---\n\n${instructions.trimEnd()}\n`);
}

/** What a skill's `SKILL.md` says of it. Throws `PackageError` for one that isn't `folder`'s. `read`: how its frontmatter's YAML is, within the limits of a new one's by default. */
export function readSkill(folder: string, file: SkillFile, read: (frontmatter: string) => unknown = parseFrontmatter): { name: string; description: string } {
  const fail = (key: MessageKey, values?: MessageValues): never => {
    throw new PackageError(key, file.path, values);
  };
  let text = "";
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(file.content);
  } catch {
    fail("skills.package.notUtf8");
  }
  const parts = splitSkillMd(text) ?? fail("skills.package.noFrontmatter");
  let meta: unknown;
  try {
    meta = read(parts.frontmatter);
  } catch (e) {
    if (e instanceof FrontmatterTooLarge) fail("skills.package.frontmatterLarge", { max: MAX_FRONTMATTER });
    fail("skills.package.badYaml");
  }
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return fail("skills.package.notMapping");
  const { name, description } = meta as Record<string, unknown>;
  if (name !== folder) fail("skills.package.nameMismatch", { folder });
  if (typeof description !== "string" || description.trim() === "") return fail("skills.package.noDescription");
  if (description.length > MAX_DESCRIPTION || !storable(description)) fail("skills.package.descriptionLong", { max: MAX_DESCRIPTION });
  return { name: folder, description };
}

/**
 * Checks a skill package's paths and sizes, and gives its skills' names: every top-level folder is one, with a
 * `SKILL.md`; every path passes `isSafeRelativePath` and no two collide (case ignored, as on macOS; nor is a file
 * where another path needs a folder). At most 500 files, 2 MiB per file and 8 MiB in all. Throws `PackageError`.
 */
export function checkFiles(files: { path: string; size: number }[]): string[] {
  if (files.length === 0) throw new PackageError("skills.package.empty");
  if (files.length > MAX_FILES) throw new PackageError("skills.package.tooManyFiles", undefined, { max: MAX_FILES });
  const seen = new Set<string>();
  const folders = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (!isSafeRelativePath(file.path)) throw new PackageError("skills.package.unsafePath", file.path);
    const segments = file.path.split("/");
    if (segments.length < 2) throw new PackageError("skills.package.outsideFolder", file.path);
    if (!SKILL_NAME.test(segments[0]!)) {
      throw new PackageError("skills.package.badFolder", file.path);
    }
    const key = file.path.toLowerCase();
    if (seen.has(key) || folders.has(key)) throw new PackageError("skills.package.twice", file.path);
    seen.add(key);
    for (let i = 1; i < segments.length; i++) {
      const folder = segments.slice(0, i).join("/").toLowerCase();
      if (seen.has(folder)) throw new PackageError("skills.package.folderName", file.path);
      folders.add(folder);
    }
    if (file.size > MAX_FILE_BYTES) throw new PackageError("skills.package.fileTooBig", file.path);
    total += file.size;
    if (total > MAX_PACKAGE_BYTES) throw new PackageError("skills.package.tooBig");
  }
  const names = [...new Set(files.map((f) => f.path.split("/")[0]!))].sort();
  for (const name of names) if (!files.some((f) => f.path === `${name}/SKILL.md`)) throw new PackageError("skills.package.noSkillMd", `${name}/SKILL.md`);
  return names;
}

/**
 * Checks a skill package (`checkFiles`) and lists its skills, each as its `SKILL.md`'s frontmatter, which names it, says. The frontmatters are within
 * `MAX_FRONTMATTER` and `MAX_FRONTMATTERS`. Throws `PackageError`.
 */
export function validatePackage(files: SkillFile[]): { skills: { name: string; description: string }[] } {
  const names = checkFiles(files.map((f) => ({ path: f.path, size: f.content.byteLength })));
  return {
    skills: withFrontmatterBudget(() =>
      names.map((name) =>
        readSkill(
          name,
          files.find((f) => f.path === `${name}/SKILL.md`)!,
        ),
      ),
    ),
  };
}
