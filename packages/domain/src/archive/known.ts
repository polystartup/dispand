import { harnesses as harnessesTable } from "../db/schema.ts";
import { isLoopback } from "../harnesses/model.ts";
import { originOf, splitSecretUrl } from "../tools/store.ts";
import type { Kind, SetupKind } from "./format.ts";
import type { Ids } from "./held.ts";
import { DIGEST_BYTES, Digests, Seen, SEEN_BYTES } from "./numbers.ts";
import type { SetupRecord } from "./setup.ts";

/** Whether credentials may go to an address: over `https`, to a mailbox's own servers, or to this machine (`checkTarget`). */
function isSecure(url: string): boolean {
  const parsed = URL.parse(url);
  return parsed !== null && (parsed.protocol !== "http:" || isLoopback(parsed));
}

type HarnessKind = SetupRecord<"harnesses">["kind"];
type TriggerKind = SetupRecord<"triggers">["config"]["kind"];
type Auth = Extract<SetupRecord<"tools">, { kind: "http" }>["auth"];
const HARNESSES = harnessesTable.kind.enumValues satisfies readonly HarnessKind[];
const TRIGGERS = ["manual", "schedule", "primitive", "job", "poll", "webhook"] as const satisfies readonly TriggerKind[];
const AUTH = ["none", "headers", "oauth"] as const satisfies readonly Auth[];
/** The kinds whose records are kept something of, in the order they are given. */
export const KEPT_KINDS = ["teams", "harnesses", "plugins", "tools", "triggers", "secrets"] as const satisfies readonly SetupKind[];

/** The bytes held of each record of those kinds, in the arrays below. */
export const KNOWN_BYTES = {
  teams: 1,
  harnesses: 2 + DIGEST_BYTES,
  plugins: 1,
  tools: 2 + 2 * DIGEST_BYTES,
  triggers: 2,
  secrets: SEEN_BYTES,
} satisfies Record<(typeof KEPT_KINDS)[number], number> as Partial<Record<Kind, number>>;

/**
 * What the checks read of the records that others name: the kinds, marks and digests of addresses, never a text, which a
 * sender makes as long as they like. The reader keeps this of the setup, and no record: each at the place of its id among
 * those of its kind, all of which `ids` has, in typed arrays outside the heap.
 */
export class Known {
  readonly #ids: Record<(typeof KEPT_KINDS)[number], Ids>;
  /** One more than a harness's kind among `HARNESSES`, a trigger's among `TRIGGERS`; whether each has a key, or a signature. */
  readonly #harnesses: Uint8Array;
  readonly #keys: Uint8Array;
  readonly #triggers: Uint8Array;
  readonly #signed: Uint8Array;
  readonly #generated: Uint8Array;
  /** Whether a team is a built-in one. */
  readonly #builtin: Uint8Array;
  /** One more than a tool's `auth` among `AUTH`: 0 for a runner's. */
  readonly #auth: Uint8Array;
  readonly #secure: Uint8Array;
  /** As the harness shows it; the origin of a tool's, and its plugin's own. */
  readonly #addresses: Digests;
  readonly #origins: Digests;
  readonly #plugins: Digests;
  /** What the whole addresses kept with the secrets show, each with its tool's id. */
  readonly #shown: Seen;

  constructor(
    ids: Record<(typeof KEPT_KINDS)[number], Ids>,
    /** The size of a file, which is there. */
    readonly sizeOf: (fileId: string) => number,
  ) {
    this.#ids = ids;
    this.#harnesses = new Uint8Array(ids.harnesses.size);
    this.#keys = new Uint8Array(ids.harnesses.size);
    this.#addresses = new Digests(ids.harnesses.size);
    this.#triggers = new Uint8Array(ids.triggers.size);
    this.#signed = new Uint8Array(ids.triggers.size);
    this.#generated = new Uint8Array(ids.plugins.size);
    this.#builtin = new Uint8Array(ids.teams.size);
    this.#auth = new Uint8Array(ids.tools.size);
    this.#secure = new Uint8Array(ids.tools.size);
    this.#origins = new Digests(ids.tools.size);
    this.#plugins = new Digests(ids.tools.size);
    this.#shown = new Seen(ids.secrets.size);
  }

  harness(id: string) {
    const place = this.#ids.harnesses.place(id);
    return { kind: HARNESSES[this.#harnesses[place]! - 1]!, hasKey: this.#keys[place] === 1, isAt: (url: string) => this.#addresses.is(place, url) };
  }
  trigger(id: string) {
    const place = this.#ids.triggers.place(id);
    return { kind: TRIGGERS[this.#triggers[place]! - 1]!, signed: this.#signed[place] === 1 };
  }
  isBuiltin(teamId: string): boolean {
    return this.#builtin[this.#ids.teams.place(teamId)] === 1;
  }
  isGenerated(pluginId: string): boolean {
    return this.#generated[this.#ids.plugins.place(pluginId)] === 1;
  }
  /** `auth` null: a runner's. */
  tool(id: string) {
    const place = this.#ids.tools.place(id);
    return {
      auth: AUTH[this.#auth[place]! - 1] ?? null,
      secure: this.#secure[place] === 1,
      isOf: (origin: string) => this.#origins.is(place, origin),
      hasPluginAddress: this.#plugins.has(place),
      isPluginAddress: (url: string) => this.#plugins.is(place, url),
    };
  }
  /** Whether an address is what a whole one kept with the tool's secrets, its own or its plugin's, shows. */
  shows(toolId: string, url: string): boolean {
    return this.#shown.has([toolId, url]);
  }

  /** Keeps what is read of a record, each before any is checked against another. What a secret names may not be there: `checkIds` says so. */
  add<K extends SetupKind>(kind: K, record: SetupRecord<K>): void {
    const kept = record as SetupRecord<SetupKind>;
    if (kind === "harnesses") {
      const harness = kept as SetupRecord<"harnesses">;
      const place = this.#ids.harnesses.place(harness.id);
      this.#harnesses[place] = HARNESSES.indexOf(harness.kind) + 1;
      if ("baseUrl" in harness && harness.baseUrl !== null) this.#addresses.set(place, harness.baseUrl);
    }
    if (kind === "teams") this.#builtin[this.#ids.teams.place(kept.id)] = (kept as SetupRecord<"teams">).builtin === null ? 0 : 1;
    if (kind === "plugins") this.#generated[this.#ids.plugins.place(kept.id)] = (kept as SetupRecord<"plugins">).source === "generated" ? 1 : 0;
    if (kind === "triggers") {
      const trigger = kept as SetupRecord<"triggers">;
      const place = this.#ids.triggers.place(trigger.id);
      this.#triggers[place] = TRIGGERS.indexOf(trigger.config.kind) + 1;
      this.#signed[place] = trigger.webhookSignature === null ? 0 : 1;
    }
    if (kind === "tools") {
      const tool = kept as SetupRecord<"tools">;
      const place = this.#ids.tools.place(tool.id);
      const upstream = tool.plugin?.upstream?.url;
      if (upstream !== undefined) this.#plugins.set(place, upstream);
      if (tool.kind !== "http") return;
      this.#auth[place] = AUTH.indexOf(tool.auth) + 1;
      this.#secure[place] = isSecure(tool.url) ? 1 : 0;
      this.#origins.set(place, originOf(tool.url));
    }
    if (kind === "secrets") {
      const secret = kept as SetupRecord<"secrets">;
      const keyed = secret.field === "apiKey" ? this.#ids.harnesses.place(secret.harnessId) : -1;
      if (keyed !== -1) this.#keys[keyed] = 1;
      if (secret.field === "url") this.#shown.add([secret.toolId, splitSecretUrl(secret.value.url).url]);
      if (secret.field === "pluginUrl") this.#shown.add([secret.toolId, splitSecretUrl(secret.value).url]);
    }
  }
}
