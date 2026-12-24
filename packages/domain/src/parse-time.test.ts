import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { capRefused, promptTooLong } from "./cloud/models.ts";
import { communityCard } from "./plugins/community.ts";
import { hasPlaceholder, placeholdersInPathOrQuery } from "./plugins/components.ts";
import { readPlugin } from "./plugins/read-plugin.ts";
import { changelogSection } from "./plugins/release-notes.ts";
import type { FixtureFile } from "./plugins/test-support.ts";
import { fakeSite, writeTree } from "./plugins/test-support.ts";
import { readWellKnownSkills } from "./plugins/well-known.ts";
import { MAX_FILES, MAX_FRONTMATTER, validatePackage } from "./skills/package.ts";
import { MAX_RESPONSE_BYTES, screenedFetch } from "./tools/inbound.ts";

// Every parser and regular expression that reads text from a plugin, a marketplace, a skill, a tool
// server or a member, fed its worst case at the largest size it accepts: none may hold the event loop
// (the whole server's) for long. The limit
// is generous so a slow machine doesn't fail it; a quadratic path is far past it.
const LIMIT_MS = 15_000;

afterEach(() => vi.unstubAllGlobals());

async function held(run: () => unknown): Promise<number> {
  const start = performance.now();
  await run();
  return performance.now() - start;
}

/** YAML shapes that are slow to parse, each `size` characters long. */
const yamlShapes = (size: number): string[] => {
  const fill = (unit: string) => unit.repeat(Math.floor(size / unit.length));
  const numbered = (line: (i: number) => string, sep: string) => {
    let out = "";
    for (let i = 0; out.length + line(i).length + sep.length < size; i++) out += (i ? sep : "") + line(i);
    return out;
  };
  return [
    numbered((i) => `k${i}:`, "\n"), // keys checked for duplicates
    `{${numbered((i) => `k${i}: 1`, ",")}}`,
    fill("["),
    fill("{a: "),
    fill(": : \n"),
    fill("- !x a\n"),
    `a: &a [x]\n${numbered((i) => `b${i}: *a`, "\n")}`,
  ];
};

/** `count` frontmatters at the limit, the last one at a file's own limit (2 MiB): never parsed. */
const frontmatters = (count: number, size = MAX_FRONTMATTER) => {
  const shapes = yamlShapes(size);
  const texts = Array.from({ length: count }, (_, i) => `---\n${shapes[i % shapes.length]}\n---\n\nBody.\n`);
  texts[count - 1] = `---\n${yamlShapes(2 * 1024 * 1024 - 100)[0]}\n---\n`;
  return texts;
};

function tree(files: Record<string, FixtureFile>): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dispand-parse-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeTree(dir, files);
  return dir;
}

const entry = { name: "demo", source: { type: "path" as const, path: "./" } };
/** `${a:-` without its `}`: each one used to make the placeholder search scan to the end. */
const openPlaceholders = (size: number) => "${a:-".repeat(Math.floor(size / 5));

test.each([
  [
    "a skill package: 500 skills, each frontmatter at its limit",
    () => {
      // Valid ones, so the check reads on: keys, each checked against the others.
      const keys = yamlShapes(MAX_FRONTMATTER - 100)[0]!;
      const files = Array.from({ length: MAX_FILES }, (_, i) => ({
        path: `s${i}/SKILL.md`,
        content: new TextEncoder().encode(`---\nname: s${i}\ndescription: x\n${keys}\n---\n`),
      }));
      expect(() => validatePackage(files)).toThrow(/too long together/);
    },
  ],
  [
    "a plugin: 200 skills and 100 agents at their limits, and a 1 MB .mcp.json of open placeholders",
    async () => {
      const files: Record<string, FixtureFile> = {
        ".claude-plugin/plugin.json": JSON.stringify({ name: "demo" }),
        ".mcp.json": JSON.stringify({ mcpServers: { s: { command: "x", args: [openPlaceholders(1024 * 1024 - 100)] } } }),
      };
      frontmatters(200).forEach((text, i) => (files[`skills/s${i}/SKILL.md`] = text));
      frontmatters(100).forEach((text, i) => (files[`agents/a${i}.md`] = text));
      await readPlugin(tree(files), entry);
    },
  ],
  [
    "a standard plugin: 100 agent definitions at their limit",
    async () => {
      const files: Record<string, FixtureFile> = {
        "plugin.json": JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "demo" }),
      };
      frontmatters(100).forEach((text, i) => (files[`com.dispand/agents/a${i}.md`] = text));
      await readPlugin(tree(files), entry);
    },
  ],
  [
    "a skill site: 200 skills at their limit",
    async () => {
      const site = "https://skills.example/.well-known/skills";
      const routes: Record<string, string> = {};
      const texts = frontmatters(200);
      routes[`${site}/index.json`] = JSON.stringify({ skills: texts.map((_, i) => ({ name: `s${i}`, description: "x", files: ["SKILL.md"] })) });
      texts.forEach((text, i) => (routes[`${site}/s${i}/SKILL.md`] = text));
      fakeSite(routes);
      await readWellKnownSkills("https://skills.example");
    },
  ],
  [
    "a community card: 200 skills at their limit",
    () => {
      const skills = frontmatters(200).map((text, i) => ({
        name: `s${i}`,
        description: "x",
        files: [{ path: `s${i}/SKILL.md`, content: new TextEncoder().encode(text) }],
      }));
      const contents = {
        layout: "claude" as const,
        version: null,
        skills,
        mcpServers: [],
        agents: [],
        definitions: { agents: [], primitives: [], triggers: [] },
        notImported: [],
      };
      communityCard(
        { url: "https://github.com/a/b.git", sha: "0".repeat(40), contents },
        skills.map((s) => s.name),
        [],
      );
    },
  ],
  ["a changelog of 256 KiB: a heading's spaces before a lone carriage return", () => void changelogSection(`# ${" ".repeat(256 * 1024 - 10)}x\rx`, "1.0.0")],
  [
    "a plugin server's URL of 1 MB of open placeholders",
    () => {
      const url = `https://x.example/${openPlaceholders(1024 * 1024)}`;
      hasPlaceholder(url);
      placeholdersInPathOrQuery(url);
    },
  ],
  [
    "a tool server's event stream: 16 MiB without a line end, in 1 KiB chunks",
    async () => {
      const chunk = new TextEncoder().encode("x".repeat(1024));
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent + chunk.byteLength > MAX_RESPONSE_BYTES) return controller.close();
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      const inner = async () => new Response(body, { headers: { "content-type": "text/event-stream" } });
      const { fetch } = screenedFetch(inner as typeof fetch, () => {});
      await (await fetch("https://x.example")).arrayBuffer();
    },
  ],
  [
    "a provider's error of 1 MB",
    () => {
      const err = { status: 400, message: "maximum ".repeat(128 * 1024) };
      promptTooLong(err);
      capRefused(err);
    },
  ],
])("%s holds the event loop a bounded time", async (_name, run) => {
  expect(await held(run)).toBeLessThan(LIMIT_MS);
});
