import { isDeepStrictEqual } from "node:util";
import {
  Client,
  InMemoryTransport,
  InsufficientScopeError,
  MissingRequiredClientCapabilityError,
  OAuthError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type Tool,
  type Transport,
  UnauthorizedError,
  auth as startAuthorization,
  extractWWWAuthenticateParams,
  type OAuthClientProvider,
} from "@modelcontextprotocol/client";
import type { Server } from "@modelcontextprotocol/server";
import { marksReadOnly, McpAction } from "@dispand/runner-protocol";
import { z } from "zod";
import { MAX_ACTIONS, redact, screenedFetch } from "./inbound.ts";
import { type ProvidedClass, providedClass } from "./catalog.ts";
import { PROVIDED_CLIENTS } from "./provided.ts";
import { ToolError } from "./errors.ts";
import { countOAuth } from "./oauth-store.ts";
import { storedText } from "../messages/index.ts";
import { BlockedAddressError } from "./network.ts";
import type { ToolTransport } from "../db/schema.ts";
import {
  accountAt,
  createOAuthProvider,
  fixedDiscovery,
  secureAddress,
  stateSecrets,
  type OAuthMode,
  type OAuthRequest,
  type OAuthState,
  type OAuthStore,
  type BoundClient,
  type ProvidedClient,
} from "./oauth-provider.ts";

export { refusedListing, ToolError } from "./errors.ts";
import { UNANSWERED } from "./errors.ts";

export { inboundProblem, MAX_MESSAGE_VALUES, MAX_RESPONSE_BYTES } from "./inbound.ts";

/** Whether a listing was refused with a sign-in challenge that names the server's resource metadata (`tools.fail.signInAsked`). */
export const signInAsked = (actionsError: string | null) => {
  if (actionsError === null) return false;
  const text = storedText(actionsError);
  return "key" in text && text.key === "tools.fail.signInAsked";
};

export { AUTHS, TRANSPORTS, type ToolAuth, type ToolTransport } from "../db/schema.ts";

/** Where an HTTP tool is and how to call it. `headers` are opened from the secret box just for the call. */
export type ToolTarget = {
  url: string;
  transport: ToolTransport;
  headers: Record<string, string>;
  /** Secrets the URL's path or query holds (a plugin server's settings): redacted like the headers. */
  urlSecrets?: string[];
  /** An OAuth tool's sealed state (`tools/oauth.ts`); its headers are empty then. */
  oauth?: OAuthStore;
  /** What its sign-in asks for, from its catalog entry; otherwise the SDK's choice from the server's metadata. */
  oauthRequest?: OAuthRequest;
  /** The catalog entry it was added from: with its address, whether its sign-in is offered the install's provided client (`providedClass`). */
  catalogId?: string | null;
  /** A member's own mailbox, while they may not set up tools: its servers must be at public addresses (`tools/mail/net.ts`). */
  publicOnly?: boolean;
};

/**
 * One action of a tool. `outputSchema`, when the server gives one, names the fields of a
 * structured result. `readOnly` is the server's own claim (`marksReadOnly`): it decides nothing
 * by itself, and only fills an agent's unasked actions when a person adds the tool to it.
 */
/** `leftOut`: listed, but its schema is over `MAX_SCHEMA_BYTES`; the store keeps only its name (`actionsLeftOut`). */
export type ToolAction = McpAction & { outputSchema?: Record<string, unknown>; readOnly?: true; leftOut?: true };

/**
 * A file in a result's content (an image, audio, an embedded resource's blob): its bytes as the server
 * sent them, never read here. Only a Job keeps them (`keepJobFiles`); anywhere else they are dropped.
 */
export type ToolFile = { name: string; bytes: Uint8Array };

/**
 * `text`: its parts' text, which Tool steps and polls read (an embedded file as its placeholder). `agentText`:
 * what an agent reads instead, when that differs: the embedded files' text and the structured content too, as JSON.
 * `hasMore`: the server stopped at its own cap (`_meta.result_has_more`), with more to give.
 * `confirmed`: the server asked for a confirmation during the call, and Dispand gave it (`Confirming`).
 */
export type ToolResult = {
  text: string;
  agentText?: string;
  structured?: Record<string, unknown>;
  isError: boolean;
  files?: ToolFile[];
  hasMore?: boolean;
  confirmed?: true;
  /** Its server says it couldn't tell whether the action was carried out (`_meta` `dispand/unanswered`: Graph's "didn't confirm"). */
  unanswered?: true;
  /** Dispand's queue_merge: GitHub merged or queued it into another base than the call named (`git/merge.ts`). */
  retargeted?: true;
};

/**
 * A call's server asked for a confirmation (MCP form elicitation) that Dispand declined: the call ends
 * with this reason, whatever the server answered after.
 */
export class ConfirmationDeclined extends ToolError {
  override name = "ConfirmationDeclined";
}

/** The one way Dispand calls MCP servers over HTTP: actions for Settings → Tools, calls for agents and Tool steps. */
export type ToolConnector = {
  listActions(target: ToolTarget): Promise<ToolAction[]>;
  /**
   * `approved`: a person approved this exact call (the tool, the action and these arguments) just
   * before it, so a plain confirmation its server asks for during the call is theirs (`Confirming`).
   */
  callAction(target: ToolTarget, action: string, args: Record<string, unknown>, signal: AbortSignal, approved?: boolean): Promise<ToolResult>;
  /**
   * Starts an OAuth tool's sign-in: the SDK discovers its authorization server and gets a client
   * (metadata document, registration, or the entered one). Gives the URL to send the owner to and
   * the flow to keep for the callback, or null when the server asks for no sign-in.
   */
  authorize(target: ToolTarget & { oauth: OAuthStore }): Promise<{ url: URL; pending: NonNullable<OAuthState["pending"]> } | null>;
  /** Hands the callback's parameters to the SDK (`finishAuth`), which exchanges the code with the flow's verifier. */
  finishAuthorization(target: ToolTarget & { oauth: OAuthStore }, pending: NonNullable<OAuthState["pending"]>, params: URLSearchParams): Promise<void>;
  /** Whether a tool's sign-in would be offered the install's provided client: a person only learns that one is. */
  providesClient?(tool: { catalogId?: string | null; url: string | null }): boolean;
  /**
   * Revokes a sign-in's tokens at its authorization server (RFC 7009), as its client: `no-endpoint` when the server names no revocation
   * endpoint (Microsoft's sign-in has none) or the state holds no token. Never throws; never says the token or the server's answer.
   */
  revoke?(tool: { catalogId?: string | null; url: string | null }, state: OAuthState): Promise<"revoked" | "no-endpoint" | "failed">;
};

/**
 * An MCP server Dispand runs itself for one catalog entry (mail over IMAP, Microsoft Graph), reached
 * through the same client as any HTTP tool, over an in-memory pair. It is picked by the tool's
 * catalog entry and its exact address together, never by the address alone: a custom tool naming the
 * same address gets no server. `open` makes a server for one connection: `signal` ends with the
 * connection (its deadline, a cancel, its end), `fetch` is the connector's network policy, screened,
 * and `authProvider` the tool's sign-in, if it has one. `fail` ends the listing or call with a short
 * reason of Dispand's own (a `ToolError`), as the caller sees it; any other error it throws reaches the
 * caller only as "unreachable". The server keeps its own byte budget, and never passes on what a
 * remote server said.
 */
export type InProcessServer = {
  catalogId: string;
  serves(url: string): boolean;
  /** Headers that name an account rather than prove it (a mailbox's user): not redacted from what the server returns. */
  publicHeaders?: string[];
  open(target: ToolTarget, context: InProcessContext): Server;
};

export type InProcessContext = { signal: AbortSignal; fail(error: ToolError): void; fetch: typeof fetch; authProvider?: OAuthClientProvider };

/** An action's arguments, an optional field given as `null` taken as left out: agents write one for a field they don't use. */
export const nullIsAbsent = <S extends z.ZodObject>(fields: S) =>
  z.preprocess(
    (args) =>
      typeof args === "object" && args !== null
        ? Object.fromEntries(
            Object.entries(args).filter(
              ([key, value]) => value !== null || !Object.hasOwn(fields.shape, key) || !z.safeParse(fields.shape[key], undefined).success,
            ),
          )
        : args,
    fields,
  );

/** Each schema, as JSON. */
export const MAX_SCHEMA_BYTES = 64 * 1024;
export const LIST_TIMEOUT_MS = 30_000;
/** For a provider to say whose account was just signed in to: well under the callback's own deadline, as the sign-in works without. */
const ACCOUNT_TIMEOUT_MS = 10_000;
export const CALL_TIMEOUT_MS = 5 * 60_000;
/** Of a call's text, past which it is cut with "[truncated]". */
export const MAX_RESULT_TEXT = 200_000;
const MAX_DESCRIPTION = 4000;
/** Pages of `tools/list` read at most (each page counts towards the same byte budget). */
const MAX_PAGES = 64;
/** Confirmation requests of one call answered at most (each one after the first declined); any later one is dropped, or fails the call. */
const MAX_CONFIRMATIONS = 2;
/** A call's 2026-07-28 probe (`server/discover`) waits this long; a server that hasn't answered gets the 2025 handshake. */
const PROBE_TIMEOUT_MS = 10_000;

const Action = McpAction.extend({
  outputSchema: McpAction.shape.inputSchema.optional(),
  readOnly: z.literal(true).optional(),
  leftOut: z.literal(true).optional(),
});

/** NUL and lone surrogates become U+FFFD, so the value fits Postgres text and JSONB. */
function storable<T>(value: T): T {
  if (typeof value === "string") return value.toWellFormed().replaceAll("\u0000", "�") as T;
  if (Array.isArray(value)) return value.map(storable) as T;
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [storable(k), storable(v)])) as T;
  return value;
}

function causes(error: unknown): unknown[] {
  const chain: unknown[] = [];
  for (let e = error; e !== undefined && chain.length < 10; e = e instanceof Error ? e.cause : undefined) chain.push(e);
  return chain;
}

/** Of what a refusal's body says, the characters shown at most. */
const MAX_SAID = 300;
/** Of a refusal's message, the characters read at most: a longer one is quoted not at all. */
const MAX_SAID_SCANNED = 4096;

/**
 * What a refusal's body says, as one line of plain words: its JSON-RPC or plain `message`, else the
 * body itself, never a page. Only that string is redacted by `clean` (once parsed, so a secret escaped
 * in JSON is found too), then cut. Undefined when it says nothing readable.
 */
function saidIn(body: unknown, clean: <T>(value: T) => T): string | undefined {
  if (typeof body !== "string") return undefined;
  let said: unknown = body;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown } | null;
    said = typeof parsed === "string" ? parsed : typeof parsed === "object" ? (parsed?.error?.message ?? parsed?.message) : undefined;
  } catch {
    // plain words
  }
  // Longer than a message: not redacted at all (cutting first could split a secret), so not quoted.
  if (typeof said !== "string" || said.length > MAX_SAID_SCANNED || /^\s*</.test(said)) return undefined;
  const plain = clean(said)
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim();
  return plain ? storable(plain.length > MAX_SAID ? `${plain.slice(0, MAX_SAID)}…` : plain) : undefined;
}

/** A `403 insufficient_scope`: an OAuth tool has no headers to check, its sign-in needs the missing permission. */
const scopeRefused = (host: string, oauth: boolean) => new ToolError(oauth ? "tools.fail.needsScope" : "tools.fail.refusedHeaders", { host, status: 403 });

/**
 * The short reason of a failure: never the error's own message, which may quote the server's answer.
 * `oauth`: the connection has a sign-in. With `clean` (a listing's or a call's redaction, which knows
 * every secret the connection sent), a status the server refused with also carries what its body says,
 * redacted and bounded (`saidIn`).
 */
function reason(error: unknown, host: string, timedOut: boolean, oauth = false, clean?: <T>(value: T) => T): ToolError {
  const chain = causes(error);
  const own = chain.find((e) => e instanceof ToolError);
  if (own) return own;
  const blocked = chain.find((e) => e instanceof BlockedAddressError);
  if (blocked) return new ToolError("tools.fail.ownAddress", { host });
  if (timedOut) return new ToolError("tools.fail.timeout", { host });
  // A 2026-07-28 server refusing a call that needs what Dispand doesn't offer (a link for a person to open).
  if (chain.some((e) => e instanceof MissingRequiredClientCapabilityError)) return new ToolError("tools.fail.needsCapability", { host });
  if (chain.some((e) => e instanceof InsufficientScopeError)) return scopeRefused(host, oauth);
  const http = chain.find((e) => e instanceof SdkHttpError);
  if (http) {
    const { status } = http;
    if (status === 401 || status === 403) return new ToolError("tools.fail.refusedHeaders", { host, status });
    if (status >= 300 && status < 400) return new ToolError("tools.fail.redirected", { host });
    const said = clean && saidIn(http.data.text, clean);
    return said ? new ToolError("tools.fail.answeredSaying", { host, status, said }) : new ToolError("tools.fail.answered", { host, status });
  }
  if (chain.some((e) => e instanceof SdkError && e.code === SdkErrorCode.RequestTimeout)) return new ToolError("tools.fail.timeout", { host });
  if (chain.some((e) => e instanceof OAuthError || e instanceof UnauthorizedError)) return new ToolError("tools.fail.signInFailed", { host });
  return new ToolError("tools.fail.unreachable", { host });
}

/** The in-process server of a tool: its catalog entry's, at an address that server serves. */
const servedBy = (target: ToolTarget, inProcess: readonly InProcessServer[]) => inProcess.find((s) => s.catalogId === target.catalogId && s.serves(target.url));

/** The headers whose values are redacted from what a tool's server returns: all but its in-process server's public ones. */
function secretHeaders(target: ToolTarget, inProcess: readonly InProcessServer[]): Record<string, string> {
  const open = servedBy(target, inProcess)?.publicHeaders ?? [];
  return Object.fromEntries(Object.entries(target.headers).filter(([name]) => !open.includes(name)));
}

/**
 * An OAuth tool's provider, and how it gives back its refresh turn once the connection ends.
 * `onInsufficientScope`: a listing or call that needs more scope than the sign-in has is refused
 * alone; the SDK's own answer, a new sign-in, would mark the tool to re-authorize for everyone.
 */
type ConnectionAuth = Pick<ReturnType<typeof createOAuthProvider>, "provider" | "refreshing" | "release"> & { onInsufficientScope?: "throw" };

/**
 * The transport for one connection, over `fetcher` (which screens every response). Requests the
 * server sends the client are dropped before the SDK sees them: Dispand offers no client
 * capability but a call's confirmations, and the SDK would answer each one with a request of its
 * own, so a server could make it open any number of them. With `confirming`, a call's first
 * `MAX_CONFIRMATIONS` confirmation requests (`elicitation/create`) go through, and only once its
 * `tools/call` was handed to the transport: one pushed before (during the handshake) is no request
 * about this call, and is dropped like any other.
 */
function transportFor(
  target: ToolTarget,
  fetcher: typeof fetch,
  auth: ConnectionAuth | undefined,
  inProcess: readonly InProcessServer[],
  connection: Pick<InProcessContext, "signal" | "fail">,
  confirming?: Confirming,
): Transport {
  let confirmations = 0;
  const authProvider = auth?.provider;
  const url = new URL(target.url);
  // An OAuth connection's requests (the flow's included) are https only, and its token refusals bare.
  const fetch = auth ? httpsOnly(auth.refreshing(bareTokenErrors(fetcher))) : fetcher;
  const own = servedBy(target, inProcess);
  let inner: Transport;
  if (own) {
    const [client, server] = InMemoryTransport.createLinkedPair();
    // The server ends with the connection: closing the client side closes its side too.
    void own.open(target, { ...connection, fetch, ...(authProvider ? { authProvider } : {}) }).connect(server);
    inner = client;
  } else {
    // Only an in-process server answers an address that isn't http(s): a custom tool naming one reaches nothing.
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new ToolError("tools.fail.unreachable", { host: url.host });
    const options = {
      requestInit: { headers: target.headers },
      fetch,
      redirectPolicy: "same-origin" as const,
      ...(authProvider ? { authProvider } : {}),
      ...(auth?.onInsufficientScope ? { onInsufficientScope: auth.onInsufficientScope } : {}),
    };
    // The SDK's SSE transport tells a refusal for more scope as any other failure: it ends the connection here, with its reason.
    const sseFetch: typeof globalThis.fetch = async (input, init) => {
      // The connection's own screened fetch, to the tool's address (a Semgrep SSRF false positive).
      // nosemgrep
      const response = await fetch(input, init);
      if (response.status === 403 && extractWWWAuthenticateParams(response).error === "insufficient_scope")
        connection.fail(scopeRefused(url.host, auth !== undefined));
      return response;
    };
    inner = target.transport === "sse" ? new SSEClientTransport(url, { ...options, fetch: sseFetch }) : new StreamableHTTPClientTransport(url, options);
  }
  return new Proxy(inner, {
    set(t, property, value: unknown) {
      if (property === "onmessage" && typeof value === "function") {
        const handle = value as NonNullable<Transport["onmessage"]>;
        t.onmessage = (message, extra) => {
          if ("method" in message && "id" in message) {
            const asked = confirming?.calling && message.method === "elicitation/create" && ++confirmations <= MAX_CONFIRMATIONS;
            if (!asked) return;
          }
          handle(message, extra);
        };
        return true;
      }
      return Reflect.set(t, property, value);
    },
    get(t, property, receiver) {
      if (property !== "send" || !confirming) return Reflect.get(t, property, receiver) as unknown;
      return (message: Parameters<Transport["send"]>[0], options?: Parameters<Transport["send"]>[1]) => {
        if ("method" in message && message.method === "tools/call") confirming.calling = true;
        return t.send(message, options);
      };
    },
  });
}

/**
 * How one call answers the confirmations its server asks for (MCP form elicitation, pushed by a 2025
 * server or returned as `input_required` by a 2026-07-28 one). They are meant for a person, so Dispand
 * gives one only for the person who approved this exact call just before it, once per call, and only
 * when it asks for nothing but a yes (`plainConfirmation`). Any other (one in a call nobody approved,
 * a field to fill, a link to open, a second one) is declined, and the call ends with Dispand's reason
 * (`declined`). The server's words are never shown or kept.
 */
/** `calling`: the call's `tools/call` was handed to the transport (`transportFor`). */
type Confirming = { approved: boolean; calling?: true; confirmed?: true; declined?: "unasked" | "refused" };

/**
 * The answer that says yes and nothing more to a confirmation form, or null when the form asks for
 * more: no field at all (an empty answer), or Google's one choice offering `ALLOW_ONCE` and
 * `DENY_ONCE` (answered `ALLOW_ONCE`, never one of its "always" choices, which would let later calls
 * through unasked).
 */
export function plainConfirmation(params: { mode?: string; requestedSchema?: { properties?: Record<string, unknown>; required?: string[] } }) {
  if (params.mode === "url" || !params.requestedSchema) return null;
  const fields = Object.entries(params.requestedSchema.properties ?? {});
  if (fields.length === 0) return {};
  const [name, field] = fields[0]!;
  const choices = (field as { type?: unknown; enum?: unknown }).enum;
  const once =
    fields.length === 1 &&
    (field as { type?: unknown }).type === "string" &&
    Array.isArray(choices) &&
    choices.includes("ALLOW_ONCE") &&
    choices.includes("DENY_ONCE");
  return once ? { [name]: "ALLOW_ONCE" } : null;
}

function answerConfirmations(client: Client, confirming: Confirming) {
  client.setRequestHandler("elicitation/create", (request) => {
    const yes = plainConfirmation(request.params);
    // Only while the approved `tools/call` is under way: never one pushed during the handshake.
    if (confirming.approved && confirming.calling && yes && !confirming.confirmed && !confirming.declined) {
      confirming.confirmed = true;
      return { action: "accept", content: yes };
    }
    confirming.declined ??= confirming.approved ? "refused" : "unasked";
    return { action: "decline" };
  });
}

/**
 * Opens a connection, runs `work` on it, then closes it: one connection per listing or call. The
 * whole of it, connecting included, ends at `timeoutMs` or when `signal` aborts.
 */
async function withClient<T>(
  target: ToolTarget,
  /** The network policy, and the servers Dispand runs itself. */
  net: { fetch: typeof fetch; inProcess: readonly InProcessServer[] },
  timeoutMs: number,
  signal: AbortSignal | undefined,
  work: (client: Client, options: { signal: AbortSignal; timeout: number }) => Promise<T>,
  /**
   * `auth`: an OAuth tool's sign-in (`ConnectionAuth`).
   * `confirming`: a call's, the client offers form elicitation, answered as `Confirming` says.
   * `clean`: the redaction of what the server sends back, so a refusal may say what its body said.
   */
  {
    auth,
    confirming,
    legacy = false,
    clean,
  }: {
    clean?: <T>(value: T) => T;
    auth?: ConnectionAuth | undefined;
    confirming?: Confirming;
    /** A call's second try, after its server failed the probe: the plain 2025 handshake. */
    legacy?: boolean;
  } = {},
): Promise<T> {
  const host = new URL(target.url).host;
  const deadline = AbortSignal.timeout(timeoutMs);
  const both = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // A call speaks the 2026-07-28 protocol where its server does (a 2025 one gets the plain handshake), so a
  // confirmation comes back as `input_required`, at most `MAX_CONFIRMATIONS` rounds.
  const client = new Client(
    { name: "dispand", version: "1.0.0" },
    confirming
      ? {
          capabilities: { elicitation: { form: {} } },
          versionNegotiation: legacy ? { mode: "legacy" } : { mode: "auto", probe: { timeoutMs: PROBE_TIMEOUT_MS } },
          inputRequired: { maxRounds: MAX_CONFIRMATIONS },
        }
      : {},
  );
  if (confirming) answerConfirmations(client, confirming);
  const options = { signal: both, timeout: timeoutMs };
  let stop!: (reason: unknown) => void;
  const stopped = new Promise<never>((_, reject) => (stop = reject));
  stopped.catch(() => undefined);
  const screen = screenedFetch(net.fetch, (error) => stop(error));
  // Without a sign-in, a 401 whose challenge names the server's resource metadata says it wants an OAuth sign-in:
  // read from the answer the connection already got, through the same screened fetch, never a request of its own.
  // Only while connecting: a sign-in started from Connect meets the same challenge there, not one a later request gets.
  let challenged = false;
  let connected = false;
  const watched: typeof fetch = async (input, init) => {
    const response = await screen.fetch(input, init);
    if (!connected && response.status === 401 && extractWWWAuthenticateParams(response).resourceMetadataUrl) challenged = true;
    return response;
  };
  const onAbort = () => stop(both.reason);
  both.addEventListener("abort", onAbort, { once: true });
  let transport: Transport | undefined;
  // The connection's own end, so an in-process server stops when the connection does, however it ends.
  const ended = new AbortController();
  try {
    if (both.aborted) throw both.reason;
    transport = transportFor(
      target,
      auth ? screen.fetch : watched,
      auth,
      net.inProcess,
      { signal: AbortSignal.any([both, ended.signal]), fail: stop },
      confirming,
    );
    const opened = transport;
    return await Promise.race([
      (async () => {
        await client.connect(opened, options);
        connected = true;
        return work(client, options);
      })(),
      stopped,
    ]);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const refused = screen.refused();
    if (refused) throw new ToolError(refused.key, { host, ...refused.values });
    if (signal?.aborted) throw new ToolError("tools.fail.cancelled");
    if (challenged && causes(error).some((e) => e instanceof SdkHttpError && e.status === 401)) throw new ToolError("tools.fail.signInAsked", { host });
    throw reason(error, host, deadline.aborted, auth !== undefined, clean);
  } finally {
    ended.abort();
    both.removeEventListener("abort", onAbort);
    await client.close().catch(() => undefined);
    await transport?.close().catch(() => undefined);
    auth?.release();
  }
}

/** The last segment of a resource's URI, as the file's name (redacted: the server may echo the headers there). */
function nameOf(uri: string, clean: (text: string) => string): string {
  const path = uri.split(/[?#]/)[0] ?? "";
  return clean(decodeURIComponentSafe(path.slice(path.lastIndexOf("/") + 1))) || "file";
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The files of a result: its images, audio and the embedded resources that carry a blob, in order. */
function filesOf(result: CallToolResult, clean: (text: string) => string): ToolFile[] {
  const files: ToolFile[] = [];
  for (const part of result.content) {
    if (part.type === "image" || part.type === "audio") files.push({ name: part.type, bytes: Buffer.from(part.data, "base64") });
    else if (part.type === "resource" && "blob" in part.resource)
      files.push({ name: nameOf(part.resource.uri, clean), bytes: Buffer.from(part.resource.blob, "base64") });
  }
  return files;
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n[truncated]` : text);

/** Whether a text of the result is its structured content already: as JSON, or alone in the `result` field some servers wrap it in. */
function says(text: string, structured: unknown): boolean {
  if (isDeepStrictEqual(structured, { result: text })) return true;
  try {
    return isDeepStrictEqual(JSON.parse(text), structured);
  } catch {
    return false;
  }
}

/**
 * A result's texts. `text`, which Tool steps and polls read: its parts', an embedded resource as its
 * placeholder only. For an agent, the same with each resource's own text under its placeholder (cut so
 * what follows it stays), then the structured content as JSON unless a text already says it; set when it
 * differs. Past `MAX_RESULT_TEXT` the agent's is cut in the parts' text first, to half of it at most, so
 * a long text can't push the structured content out.
 */
function summarize(result: CallToolResult, clean: <T>(value: T) => T): Pick<ToolResult, "text" | "agentText"> {
  const structured = result.structuredContent;
  let said = structured === undefined || structured === null;
  const files = result.content.filter((part) => part.type === "resource").length;
  const parts = result.content.map((part): [string, string?] => {
    switch (part.type) {
      case "text":
        said ||= says(part.text, structured);
        return [clean(part.text)];
      case "image":
        return ["[image]"];
      case "audio":
        return ["[audio]"];
      case "resource": {
        const placeholder = `[resource ${clean(part.resource.uri)}]`;
        if (!("text" in part.resource) || !part.resource.text) return [placeholder];
        said ||= says(part.resource.text, structured);
        // Each file gets a share of the limit, so the text after it (a status line) still reaches the agent.
        return [placeholder, `${placeholder}\n${cut(clean(part.resource.text), Math.floor(MAX_RESULT_TEXT / (files + 1)))}`];
      }
      case "resource_link":
        return [`[resource ${clean(part.uri)}]`];
      default:
        return [`[${clean((part as { type: string }).type)}]`];
    }
  });
  const text = storable(cut(parts.map(([step]) => step).join("\n"), MAX_RESULT_TEXT));
  const all = parts.map(([step, agent]) => agent ?? step).join("\n");
  let agentText: string;
  if (said) agentText = storable(cut(all, MAX_RESULT_TEXT));
  else {
    // Redacted again as text: a number may spell a secret, and `clean` leaves numbers as they are.
    const json = clean(JSON.stringify(clean(structured)));
    const room = Math.max(MAX_RESULT_TEXT - json.length, MAX_RESULT_TEXT / 2);
    const data = cut(json, MAX_RESULT_TEXT - Math.min(all.length, room));
    agentText = storable(all ? `${cut(all, room)}\n${data}` : data);
  }
  return agentText === text ? { text } : { text, agentText };
}

/** An OAuth error code, as RFC 6749 spells them. */
const ERROR_CODE = /^[a-z_]{1,64}$/;

/**
 * A token endpoint's refusal (a form posted, an answer with an `error`, whatever its status; or
 * any answer not ok) reduced to its error code: the SDK logs a refusal's description on the
 * console, and a server may quote a token or a secret there. `inner` is the connection's screened
 * fetch, so the body read here is already within the connection's byte budget.
 */
export function bareTokenErrors(inner: typeof fetch): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const response = await inner(input, init);
    // A redirect stays as it is: the SDK follows it within the origin, or refuses it.
    if ((response.status >= 300 && response.status < 400) || !(init?.body instanceof URLSearchParams)) return response;
    const text = await response.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: the SDK refuses it.
    }
    const error = (body as { error?: unknown } | null)?.error;
    if (response.ok && error === undefined) return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
    const code = typeof error === "string" && ERROR_CODE.test(error) ? error : "server_error";
    return new Response(JSON.stringify({ error: code }), {
      status: response.status,
      statusText: response.statusText,
      headers: { "content-type": "application/json" },
    });
  };
}

/**
 * An OAuth connection's fetch refuses plain http but to this machine, before connecting: the
 * server names the addresses of its flow (metadata, registration, token), and an observer could
 * otherwise swap the token endpoint the client secret and the code go to.
 */
/**
 * For an entry that asks for no scope: the resource metadata without the scopes the server
 * advertises, which the SDK would otherwise ask for, all of them, in the registration and the
 * authorization request. The server then grants what it decides, never more than it would to a
 * request naming none.
 */
function withoutAdvertisedScopes(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const res = await inner(input, init);
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    if (!res.ok || !path.startsWith("/.well-known/oauth-protected-resource")) return res;
    const data = (await res
      .clone()
      .json()
      .catch(() => null)) as Record<string, unknown> | null;
    if (data === null || typeof data !== "object" || !("scopes_supported" in data)) return res;
    const { scopes_supported: _dropped, ...rest } = data;
    return new Response(JSON.stringify(rest), { status: res.status, headers: { "content-type": "application/json" } });
  };
}

/** A provider's answer to a revocation, at most. */
const REVOKE_TIMEOUT_MS = 5_000;

/** The revocation endpoint an authorization server's metadata names (RFC 8414), if any: OpenID Connect's type leaves it out. */
function revocationEndpoint(metadata: object): string | undefined {
  const endpoint = (metadata as { revocation_endpoint?: unknown }).revocation_endpoint;
  return typeof endpoint === "string" ? endpoint : undefined;
}

/** Whether the server takes a client's secret only in the form at its revocation endpoint (`client_secret_post`, not `client_secret_basic`). */
function postsSecret(metadata: object | undefined): boolean {
  const methods = metadata && "revocation_endpoint_auth_methods_supported" in metadata ? metadata.revocation_endpoint_auth_methods_supported : undefined;
  return Array.isArray(methods) && methods.includes("client_secret_post") && !methods.includes("client_secret_basic");
}

export function httpsOnly(inner: typeof fetch): typeof fetch {
  return (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!secureAddress(url)) return Promise.reject(new ToolError("tools.fail.notHttps", { host: url.host }));
    return inner(input, init);
  };
}

/** Whose account an access token is for, when its provider says. */
type AskAccount = (accessToken: string) => Promise<string | undefined>;

/**
 * Asks a catalog entry's provider whose account `accessToken` is for (`accountAt`), over the sign-in's fetch. Undefined when it gives no
 * answer: the sign-in goes on, as one whose account can't be told. Only counted: neither the account nor the provider's words are logged.
 */
async function askAccount({ url, path }: NonNullable<ReturnType<typeof accountAt>>, accessToken: string, fetchFn: typeof fetch) {
  let account: unknown;
  try {
    const response = await fetchFn(url, {
      headers: { authorization: `Bearer ${accessToken}` },
      redirect: "manual",
      signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS),
    });
    if (response.ok) account = path.reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], await response.json());
  } catch {
    // Not told.
  }
  const told = typeof account === "string" && account !== "" ? account : undefined;
  countOAuth("account", told === undefined ? "unknown" : "ok");
  return told;
}

/**
 * Revokes a sign-in's tokens at the revocation endpoint its own issuer named (RFC 7009), as the client that got them (`provided`: the
 * install's, when the tool would be offered it), over `fetcher` and its network policy. See `ToolConnector.revoke`.
 */
async function revokeAt(fetcher: typeof fetch, provided: BoundClient | undefined, state: OAuthState) {
  const issuer = state.current;
  const held = issuer === undefined ? undefined : state.issuers[issuer];
  const token = held?.tokens?.refresh_token ?? held?.tokens?.access_token;
  const metadata = state.discovery?.authorizationServerMetadata;
  // Only the endpoint the tokens' own issuer named.
  const endpoint = issuer && metadata && metadata.issuer.replace(/\/$/, "") === issuer.replace(/\/$/, "") ? revocationEndpoint(metadata) : undefined;
  if (!token || !endpoint) return "no-endpoint" as const;
  const client = state.provided !== undefined && provided?.client_id === state.provided ? provided : (held?.client ?? state.entered);
  const body = new URLSearchParams({ token, token_type_hint: held?.tokens?.refresh_token ? "refresh_token" : "access_token" });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  // As at the token endpoint (RFC 7009, 2.1): a secret by HTTP Basic, which every server that issues secrets supports (RFC 6749, 2.3.1),
  // or in the form when the server names that method alone for its revocation endpoint (RFC 8414); a public client by its id.
  if (client?.client_secret && !postsSecret(metadata))
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`).toString("base64")}`;
  else if (client) {
    body.set("client_id", client.client_id);
    if (client.client_secret) body.set("client_secret", client.client_secret);
  }
  try {
    const response = await httpsOnly(screenedFetch(fetcher, () => undefined).fetch)(endpoint, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });
    await response.body?.cancel();
    // 200 also for a token the server no longer knows (RFC 7009, 2.2).
    return response.status === 200 ? ("revoked" as const) : ("failed" as const);
  } catch {
    return "failed" as const;
  }
}

/** The install's provided clients (`ProvidedClient`), by vendor (`PROVIDED_CLIENTS`). */
export type ProvidedClients = Partial<Record<ProvidedClass, ProvidedClient>>;

type ConnectorOptions = {
  fetch?: typeof fetch;
  appUrl?: string;
  providedClients?: ProvidedClients;
  inProcess?: readonly InProcessServer[];
};

/** The provided client of the tool's class (`providedClass`), with the one issuer it may go to: each class takes only its own vendor's client. */
function boundClient(opts: ConnectorOptions, tool: { catalogId?: string | null; url: string | null }) {
  const kind = providedClass(tool);
  const client = kind && opts.providedClients?.[kind];
  return client ? { ...client, issuer: PROVIDED_CLIENTS[kind].issuer } : undefined;
}

/**
 * The MCP connector (SDK client over Streamable HTTP or SSE). `fetch` is the network policy:
 * production passes `guardedFetch(ownAddresses())`, and the SDK makes every request of an OAuth
 * flow (discovery, registration, token, refresh) through it too. Redirects are followed only
 * within the origin of the request (the SDK's own rule, for the transport and the flow alike), so
 * headers, codes, verifiers, client secrets and tokens never go to another host. A connection
 * reads at most 16 MiB. `appUrl` is the application's public URL, which OAuth tools need (the
 * callback and the client metadata document). `providedClients` are the install's OAuth clients
 * by vendor (`ProvidedClients`), each offered to the sign-ins of that vendor's catalog entries only.
 */
export function createMcpConnector(opts: ConnectorOptions = {}): ToolConnector {
  const fetcher = opts.fetch ?? fetch;
  const net = { fetch: fetcher, inProcess: opts.inProcess ?? [] };
  return {
    listActions,
    callAction,
    authorize,
    finishAuthorization,
    providesClient: (tool) => boundClient(opts, tool) !== undefined,
    revoke: (tool, state) => revokeAt(fetcher, boundClient(opts, tool), state),
  };

  /** The address is the one this connection goes to: the provided client is bound to it here, and to its vendor's issuer in the provider. */
  function provider(target: ToolTarget, store: OAuthStore, mode: OAuthMode, secrets: Set<string>, account?: AskAccount) {
    if (!opts.appUrl) throw new ToolError("tools.fail.needsAppUrl");
    return createOAuthProvider(store, mode, opts.appUrl, secrets, { provided: boundClient(opts, target), fixed: fixedDiscovery(target), account });
  }

  /**
   * A listing's or call's provider: it may refresh, never starts a flow. `secrets` gets every
   * token and client secret the tool holds now, and those the connection gets later.
   */
  async function using(target: ToolTarget, secrets: Set<string>): Promise<ConnectionAuth | undefined> {
    if (!target.oauth) return undefined;
    const state = await target.oauth.read();
    if (!state) throw new ToolError("tools.fail.signInEnded");
    for (const secret of stateSecrets(state)) secrets.add(secret);
    return { ...provider(target, target.oauth, { kind: "use" }, secrets), onInsufficientScope: "throw" };
  }

  async function authorize(target: ToolTarget & { oauth: OAuthStore }) {
    const oauth = provider(target, target.oauth, { kind: "authorize", ...(target.oauthRequest ? { request: target.oauthRequest } : {}) }, new Set());
    try {
      if (target.oauthRequest) {
        // A catalog entry knows it signs in (Google's Gmail server lists its actions without a
        // token, and answers 401 only to calls): the flow starts at once, through the same fetch.
        await signInAt(target, oauth.provider, target.oauthRequest);
        return oauth.started() ?? null;
      }
      // Connecting without a token gets the server's 401, whose challenge names its resource
      // metadata; the SDK then runs discovery and hands the authorization URL to the provider.
      await withClient(target, net, LIST_TIMEOUT_MS, undefined, async () => undefined, { auth: oauth });
      return null;
    } catch (error) {
      const started = oauth.started();
      if (started) return started;
      // A registration endpoint refused as plain http is no missing client: the refusal says so.
      const plain = error instanceof ToolError && error.say.key === "tools.fail.notHttps";
      if (oauth.needsClient() && !plain) throw new ToolError("tools.fail.needsClient", { host: new URL(target.url).host });
      throw error;
    }
  }

  /** Runs the SDK's discovery and authorization request for `request`'s scopes, over the connection's fetch. */
  async function signInAt(target: ToolTarget, authProvider: OAuthClientProvider, request: OAuthRequest) {
    const host = new URL(target.url).host;
    const screen = screenedFetch(fetcher, () => undefined);
    const deadline = AbortSignal.timeout(LIST_TIMEOUT_MS);
    const fetchFn = httpsOnly(bareTokenErrors(request.scopes.length ? screen.fetch : withoutAdvertisedScopes(screen.fetch)));
    try {
      await Promise.race([
        startAuthorization(authProvider, {
          serverUrl: target.url,
          scope: request.scopes.join(" "),
          fetchFn: (input, init) => fetchFn(input, { ...init, signal: deadline }),
        }),
        new Promise<never>((_, reject) => deadline.addEventListener("abort", () => reject(new ToolError("tools.fail.timeout", { host })), { once: true })),
      ]);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      const refused = screen.refused();
      if (refused) throw new ToolError(refused.key, { host, ...refused.values });
      throw reason(error, host, deadline.aborted);
    }
  }

  /**
   * The callback: the SDK exchanges the code with the flow's verifier, at the authorization server
   * the flow recorded (or the fixed one), over the connection's fetch. No transport is made: the same
   * for an HTTP tool and one served in process. A refusal (`error`) is told before this.
   */
  async function finishAuthorization(target: ToolTarget & { oauth: OAuthStore }, pending: NonNullable<OAuthState["pending"]>, params: URLSearchParams) {
    const host = new URL(target.url).host;
    const code = params.get("code");
    if (!code) throw new ToolError("tools.fail.signInUnfinished");
    const screen = screenedFetch(fetcher, () => undefined);
    const fetchFn = httpsOnly(bareTokenErrors(screen.fetch));
    // A shared account is never compared, so nothing asks whose it is.
    const at = target.oauth.person && accountAt(target);
    const oauth = provider(target, target.oauth, { kind: "finish", pending }, new Set(), at && ((token) => askAccount(at, token, fetchFn)));
    try {
      await Promise.race([
        startAuthorization(oauth.provider, { serverUrl: target.url, authorizationCode: code, iss: params.get("iss") ?? undefined, fetchFn }),
        new Promise<never>((_, reject) =>
          AbortSignal.timeout(LIST_TIMEOUT_MS).addEventListener("abort", () => reject(new ToolError("tools.fail.timeout", { host })), { once: true }),
        ),
      ]);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      const refused = screen.refused();
      if (refused) throw new ToolError(refused.key, { host, ...refused.values });
      throw reason(error, host, false);
    } finally {
      oauth.release();
    }
  }

  async function listActions(target: ToolTarget): Promise<ToolAction[]> {
    const secrets = new Set<string>();
    // The server got the headers and may send them back: each field the action keeps is redacted
    // before anything reads or cuts it (fields one by one, so the result keeps its own shape).
    const clean = <T>(value: T) => storable(redact(value, secretHeaders(target, net.inProcess), [...(target.urlSecrets ?? []), ...secrets]));
    const auth = await using(target, secrets);
    const tools = await withClient(
      target,
      net,
      LIST_TIMEOUT_MS,
      undefined,
      async (client, options) => {
        const all: Tool[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          // One page per request: `listTools()` without a cursor would read every page before returning.
          const listed = await client.request({ method: "tools/list", params: cursor === undefined ? {} : { cursor } }, options);
          all.push(...listed.tools);
          if (all.length > MAX_ACTIONS) throw new ToolError("tools.fail.tooManyActions", { max: MAX_ACTIONS });
          cursor = listed.nextCursor;
          if (!cursor) return all;
        }
        throw new ToolError("tools.fail.tooManyPages", { max: MAX_PAGES });
      },
      { auth, clean },
    );
    return tools.map((tool) => {
      const candidate = {
        name: clean(tool.name),
        description: clean(tool.description ?? "").slice(0, MAX_DESCRIPTION),
        inputSchema: clean(tool.inputSchema),
        ...(tool.outputSchema ? { outputSchema: clean(tool.outputSchema) } : {}),
        ...(marksReadOnly(tool.annotations) ? { readOnly: true as const } : {}),
      };
      const name = candidate.name.slice(0, 100);
      // An action too large to keep is left out alone, its whole name checked as any other's: the server's other actions stay usable.
      const tooLarge = [candidate.inputSchema, candidate.outputSchema].some(
        (schema) => schema !== undefined && JSON.stringify(schema).length > MAX_SCHEMA_BYTES,
      );
      const parsed = Action.safeParse(tooLarge ? { name: candidate.name, description: "", inputSchema: { type: "object" }, leftOut: true } : candidate);
      if (!parsed.success) throw new ToolError("tools.fail.actionInvalid", { name, problem: z.prettifyError(parsed.error).slice(0, 200) });
      return parsed.data;
    });
  }

  async function callAction(target: ToolTarget, action: string, args: Record<string, unknown>, signal: AbortSignal, approved = false): Promise<ToolResult> {
    const secrets = new Set<string>();
    const confirming: Confirming = { approved };
    // The server got the headers and may send them back: redacted before the text is cut.
    const clean = <T>(value: T) => storable(redact(value, secretHeaders(target, net.inProcess), [...(target.urlSecrets ?? []), ...secrets]));
    const call = (client: Client, options: { signal: AbortSignal; timeout: number }) => client.callTool({ name: action, arguments: args }, options);
    const started = performance.now();
    const left = () => Math.ceil(CALL_TIMEOUT_MS - (performance.now() - started)); // a retry keeps the call's one deadline
    const attempt = async (legacy: boolean) => withClient(target, net, left(), signal, call, { auth: await using(target, secrets), confirming, legacy, clean });
    const result = await attempt(false)
      .catch((error: unknown) => {
        // A 2025 server may answer the 2026-07-28 probe with a 500, a closed connection or anything but JSON, or never:
        // when the connection failed before the call was sent, and soon (not at the call's own deadline), once more the 2025 way.
        const probeFailed = !confirming.calling && !signal.aborted && performance.now() - started < PROBE_TIMEOUT_MS + LIST_TIMEOUT_MS;
        if (probeFailed) return attempt(true);
        throw error;
      })
      .catch((error: unknown) => {
        // Once sent, its action may have run: whoever called is told to check before calling again.
        if (error instanceof ToolError && error.say.key === "tools.fail.timeout" && confirming.calling)
          error = new ToolError("tools.fail.callTimeout", { host: new URL(target.url).host });
        if (error instanceof ToolError && confirming.calling && unansweredFailure(error)) error.unanswered = true;
        // A server that fails the call once declined doesn't hide why, nor one that fails it once confirmed that it was.
        throw kept(confirming.declined ? declined(target, confirming.declined) : error, confirming);
      });
    if (confirming.declined) throw kept(declined(target, confirming.declined), confirming);
    return { ...resultOf(result, clean), ...(confirming.confirmed ? { confirmed: true as const } : {}) };
  }
}

/** A call's result as Dispand keeps it, every text passed through `clean`. */
function resultOf(result: CallToolResult, clean: <T>(value: T) => T): ToolResult {
  const structured = result.structuredContent;
  const files = filesOf(result, clean);
  return {
    ...summarize(result, clean),
    ...(structured && typeof structured === "object" && !Array.isArray(structured) ? { structured: clean(structured as Record<string, unknown>) } : {}),
    isError: result.isError === true,
    ...(files.length > 0 ? { files } : {}),
    ...(result._meta?.result_has_more === true ? { hasMore: true } : {}),
    ...(result.isError === true && result._meta?.[UNANSWERED] === true ? { unanswered: true as const } : {}),
  };
}

/**
 * Whether a call that was sent failed with no answer to go by: timed out, cancelled, its connection lost, its answer too large
 * to read, or its server failing (5xx). A refusal, a redirect, a missing sign-in or capability is an answer: the action didn't run.
 */
function unansweredFailure(error: ToolError): boolean {
  const key = error.say.key;
  // Its answer came, but too large or too many values to read: whatever it said is lost.
  const lost = [
    "tools.fail.callTimeout",
    "tools.fail.timeout",
    "tools.fail.cancelled",
    "tools.fail.unreachable",
    "tools.fail.tooLarge",
    "tools.fail.tooManyValues",
  ];
  if (lost.includes(key)) return true;
  return (key === "tools.fail.answered" || key === "tools.fail.answeredSaying") && Number(error.say.values?.status) >= 500;
}

/** `error`, marked when Dispand gave the call's server a confirmation before it failed. */
function kept(error: unknown, confirming: Confirming): unknown {
  if (confirming.confirmed && error instanceof ToolError) error.confirmed = true;
  return error;
}

const declined = (target: ToolTarget, why: NonNullable<Confirming["declined"]>) =>
  new ConfirmationDeclined(why === "unasked" ? "tools.fail.confirmUnasked" : "tools.fail.confirmRefused", { host: new URL(target.url).host });
