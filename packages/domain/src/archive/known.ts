import { isLoopback } from "../harnesses/model.ts";
import { originOf, splitSecretUrl } from "../tools/store.ts";
import type { SetupKind } from "./format.ts";
import { digest } from "./numbers.ts";
import type { SetupRecord } from "./setup.ts";

/** Whether credentials may go to an address: over `https`, to a mailbox's own servers, or to this machine (`checkTarget`). */
function isSecure(url: string): boolean {
  const parsed = URL.parse(url);
  return parsed !== null && (parsed.protocol !== "http:" || isLoopback(parsed));
}

/**
 * What the checks read of the records that others name: the kinds, marks and digests of addresses, never a text, which a
 * sender makes as long as they like. The reader keeps this of the setup, and no record.
 */
export class Known {
  /** `address`: as the harness shows it. */
  readonly harnesses = new Map<string, { kind: SetupRecord<"harnesses">["kind"]; address: string | null }>();
  readonly plugins = new Map<string, { generated: boolean }>();
  /** `auth` null: a runner's. `origin`, and `plugin`, its plugin's own address: as digests. */
  readonly tools = new Map<string, { auth: "none" | "headers" | "oauth" | null; origin: string; secure: boolean; plugin: string | null }>();
  readonly triggers = new Map<string, { kind: SetupRecord<"triggers">["config"]["kind"]; signed: boolean }>();
  /** What the whole addresses kept with the secrets show, each with its tool's id. */
  readonly #shown = new Set<string>();
  /** The harnesses with a key. */
  readonly keys = new Set<string>();
  /** The size of a file, which is there. */
  readonly sizeOf: (fileId: string) => number;

  constructor(files: Map<string, { size: number }>) {
    this.sizeOf = (fileId) => files.get(fileId)!.size;
  }

  /** Whether an address is what a whole one kept with the tool's secrets, its own or its plugin's, shows. */
  shows(toolId: string, url: string): boolean {
    return this.#shown.has(`${toolId} ${digest(url)}`);
  }
  keepWhole(toolId: string, url: string): void {
    this.#shown.add(`${toolId} ${digest(splitSecretUrl(url).url)}`);
  }

  /** Keeps what is read of a record, each before any is checked against another. */
  add<K extends SetupKind>(kind: K, record: SetupRecord<K>): void {
    KEPT[kind]?.(this, record);
  }
}

const KEPT: { [K in SetupKind]?: (known: Known, record: SetupRecord<K>) => void } = {
  harnesses: (known, h) => known.harnesses.set(h.id, { kind: h.kind, address: "baseUrl" in h && h.baseUrl !== null ? digest(h.baseUrl) : null }),
  plugins: (known, p) => known.plugins.set(p.id, { generated: p.source === "generated" }),
  tools(known, t) {
    const http = t.kind === "http";
    const upstream = t.plugin?.upstream?.url;
    known.tools.set(t.id, {
      auth: http ? t.auth : null,
      origin: http ? digest(originOf(t.url)) : "",
      secure: http && isSecure(t.url),
      plugin: upstream === undefined ? null : digest(upstream),
    });
  },
  triggers: (known, t) => known.triggers.set(t.id, { kind: t.config.kind, signed: t.webhookSignature !== null }),
  secrets(known, s) {
    if (s.field === "apiKey") known.keys.add(s.harnessId);
    if (s.field === "url") known.keepWhole(s.toolId, s.value.url);
    if (s.field === "pluginUrl") known.keepWhole(s.toolId, s.value);
  },
};
