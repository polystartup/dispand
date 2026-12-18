import { createHash } from "node:crypto";
import { basename, dirname } from "node:path";
import { resolveSkillAlias } from "../native-skills.ts";
import type { UserInput } from "./protocol/v2/UserInput.ts";

type Skill = { name: string; path: string; enabled: boolean; pluginId?: string | null; scope?: string };
/** A local fallback package has the same namespace as the Claude plugin written beside it; Codex 0.167 already names a staged skill `<package>:<skill>`. */
const qualified = (s: Skill) => (s.name.includes(":") ? s.name : `${s.pluginId ?? basename(dirname(dirname(dirname(s.path))))}:${s.name}`);

const staged = (s: Skill) => s.path.split(/[\\/]/).includes("plugins");
const fromPlugin = (s: Skill) => !!s.pluginId || staged(s);
/** A plugin's skill never takes the name of one outside plugins, whose name is its person's or repository's choice. */
function commandName(s: Skill, skills: Skill[]): string {
  const base = (s: Skill) => {
    if (fromPlugin(s)) return qualified(s);
    return skills.some((o) => o !== s && o.name === s.name) ? `${s.scope ?? "local"}:${s.name}` : s.name;
  };
  const name = base(s);
  return skills.some((other) => other !== s && base(other) === name && (fromPlugin(s) || !fromPlugin(other)))
    ? `${name}~${createHash("sha256").update(s.path).digest("hex").slice(0, 12)}`
    : name;
}

/**
 * Each skill of a plugin installed in Codex's home whose package (`aliases`) the runner wrote into the session too, with
 * that copy. The session uses its own copy only: its sandbox hides Codex's home, so there it reads no file of the skill.
 */
export function nativeTwins<S extends Skill>(skills: S[], aliases: { alias: string; namespace: string }[] = []): Map<S, S> {
  const twins = new Map<S, S>();
  for (const native of skills) {
    const pkg = aliases.find((a) => a.namespace === native.pluginId)?.alias;
    // An import keeps a skill's folder, without those above it. The longest match: a skill can hold another (`review/docs`).
    // Never one of the session's checkout ("repo"), whose folders could be named like the runner's.
    const file = (s: S) => (pkg && !s.pluginId && s.scope !== "repo" ? s.path.split(`/plugins/${pkg}/skills/`)[1] : undefined);
    const [own] = skills.filter((s) => file(s) && native.path.endsWith(`/${file(s)}`)).sort((a, b) => b.path.length - a.path.length);
    if (own) twins.set(native, own);
  }
  return twins;
}

/** The skills a session goes without: each native one it holds a copy of, and that copy too when the machine's owner turned the native one off. */
export function skillsOff<S extends Skill>(skills: S[], aliases: { alias: string; namespace: string }[] = []): S[] {
  return [...nativeTwins(skills, aliases)].flatMap(([native, own]) => (native.enabled ? [native] : [native, own]));
}

const SLASH = /^\/([^\s]+)(?:\s+([\s\S]*))?$/;

/** A package alias (`native-skills.ts`) applies only when no catalog name matches exactly. */
export function skillInputs(text: string, skills: Skill[], aliases: { alias: string; namespace: string }[] = []): UserInput[] {
  const twins = nativeTwins(skills, aliases);
  const off = skillsOff(skills, aliases);
  const enabled = skills.filter((s) => s.enabled && !off.includes(s));
  const exactly = (t: string) => enabled.filter((s) => commandName(s, enabled) === SLASH.exec(t)?.[1]);
  if (!exactly(text).length) text = resolveSkillAlias(text, aliases);
  const match = SLASH.exec(text);
  const exact = exactly(text);
  const named = (s: Skill): boolean =>
    s.name === match?.[1] ||
    qualified(s) === match?.[1] ||
    [s.pluginId, s.pluginId?.split("@")[0]].some((id) => !!id && `${id}:${s.name.slice(s.name.lastIndexOf(":") + 1)}` === match?.[1]);
  const found = exact.length ? exact : enabled.filter((s) => named(s) || [...twins].some(([native, own]) => own === s && named(native)));
  if (found.length !== 1) return [{ type: "text", text, text_elements: [] }];
  const selected = found[0]!;
  return [{ type: "skill", name: selected.name, path: selected.path }, ...(match?.[2] ? [{ type: "text" as const, text: match[2], text_elements: [] }] : [])];
}

/**
 * Catalog and invocation use the same identity, including scope collisions. A skill turned off is listed off, so the
 * server offers neither it nor the workspace skill it stands for; a native one the session holds a copy of is that copy.
 */
export function skillCommands(skills: (Skill & { description: string })[], aliases: { alias: string; namespace: string }[] = []) {
  const twins = nativeTwins(skills, aliases);
  const off = skillsOff(skills, aliases);
  const enabled = skills.filter((s) => s.enabled && !off.includes(s));
  const listed = skills.filter((s) => !twins.has(s));
  return listed.map((s) => ({
    name: commandName(s, enabled.includes(s) ? enabled : listed),
    description: s.description,
    ...(s.pluginId ? { nativeNamespace: s.pluginId } : {}),
    ...(enabled.includes(s) ? {} : { enabled: false }),
  }));
}
