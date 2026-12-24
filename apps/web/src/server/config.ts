import { resolve } from "node:path";
import type { ProvidedClients, SignInProviders } from "@dispand/domain";
import { PROVIDED_CLIENTS } from "@dispand/domain/tools/provided";

/**
 * The only place the server reads `process.env`. The mode comes from the build
 * (`import.meta.env.PROD`), never from a runtime variable: a production bundle always behaves
 * as production, whatever NODE_ENV says. Everything below the config is passed explicitly.
 */
export type ServerConfig = {
  mode: "production" | "development";
  databaseUrl: string;
  /** Public URL of the app. */
  baseURL: string;
  secret: string;
  /** The setup code first-run `auth.setup` and `auth.resetPassword` require (min 16 characters). */
  setupCode: string;
  /** Throttle sign-in attempts. On in production; off in development so e2e runs are not throttled. */
  rateLimit: boolean;
  /** 32 bytes from `DISPAND_SECRET_KEY` (base64): seals API keys and tool headers at rest. */
  secretKey: Buffer;
  /** The key `DISPAND_SECRET_KEY` held before a rotation (`DISPAND_SECRET_KEY_PREVIOUS`, optional): still opens what it sealed. */
  previousSecretKey?: Buffer;
  /** Where the production entry (`server.ts`) listens; Vite's dev server has its own. */
  port: number;
  host?: string;
  /** Where attachment files are stored (`DISPAND_FILES_DIR`); `.data/files` in development. */
  filesDir: string;
  /** Development only: `DISPAND_GIT_FILE_URLS=1` lets marketplaces be `file://` Git URLs (e2e fixtures). */
  gitFileUrls: boolean;
  /** Development only: `DISPAND_STARTER_HOP_MS`, how long the person who started a run has before its question escalates, instead of 72 h (e2e). */
  starterHopMs?: number;
  /** Development only: `DISPAND_TAKE_OVER_MS`, how long an item waits for the same person before a manager may take it over, instead of 24 h (e2e). */
  takeOverMs?: number;
  /**
   * Development only, on an in-memory database: `DISPAND_UNLIMITED_WORKSPACES=1` lifts the one-workspace
   * limit (`dispand_workspace_limit()`) for e2e tests of several workspaces. Disabling its trigger lasts
   * as long as the database, so a database that outlives the process never gets it.
   */
  unlimitedWorkspaces?: boolean;
  /** Development only: `DISPAND_DEV_PLUGIN_SCANS=1` gives the app a stand-in plugin scanner (`server/dev-plugin-scans.ts`), for e2e tests. */
  devPluginScans?: boolean;
  /** Where a trace is opened (`DISPAND_TRACE_URL`, an http(s) URL with `{traceId}`): the Audit page links there. */
  traceUrl?: string;
  /** The skill directory Stem searches (`DISPAND_SKILLS_DIRECTORY`): skills.sh when unset, `null` (off) when set empty. */
  skillsDirectory: string | null;
  /**
   * The OAuth clients the install provides for the catalog's tools, by vendor (`<prefix>_OAUTH_CLIENT_ID`
   * and `_SECRET`, both or neither, `PROVIDED_CLIENTS`): used when a workspace entered none.
   */
  providedClients: ProvidedClients;
  /** Who may sign people in besides their password (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `OIDC_NAME`, all or none). */
  providers?: SignInProviders;
  /** Whether mailboxes connected by IMAP may send (`DISPAND_MAIL_SMTP`, `on` by default, `off` where the network blocks SMTP). */
  mailSmtp: boolean;
};

export const DEFAULT_SKILLS_DIRECTORY = "https://skills.sh";

const devDefaults = {
  baseURL: "http://localhost:3000",
  secret: "dev-only-secret-change-me-0123456789",
  setupCode: "dev-setup-code-0123456789",
  secretKey: "ZGV2LW9ubHktc2VjcmV0LWtleS0wMTIzNDU2Nzg5YWI=",
};

export function loadServerConfig(
  env: Record<string, string | undefined> = process.env,
  mode: ServerConfig["mode"] = import.meta.env.PROD ? "production" : "development",
): ServerConfig {
  const production = mode === "production";
  const settings = {
    DATABASE_URL: env.DATABASE_URL,
    BETTER_AUTH_URL: env.BETTER_AUTH_URL ?? (production ? undefined : devDefaults.baseURL),
    BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET ?? (production ? undefined : devDefaults.secret),
    DISPAND_SETUP_CODE: env.DISPAND_SETUP_CODE ?? (production ? undefined : devDefaults.setupCode),
    DISPAND_SECRET_KEY: env.DISPAND_SECRET_KEY ?? (production ? undefined : devDefaults.secretKey),
    DISPAND_FILES_DIR: env.DISPAND_FILES_DIR ?? (production ? undefined : resolve(".data/files")),
  };
  const missing = Object.entries(settings)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length) throw new Error(`Missing settings: ${missing.join(", ")}`);
  if (settings.DISPAND_SETUP_CODE!.length < 16) throw new Error("DISPAND_SETUP_CODE must be at least 16 characters");
  // Strict base64 of exactly 32 bytes, as `openssl rand -base64 32` prints it.
  const key32 = /^[A-Za-z0-9+/]{43}=$/;
  if (!key32.test(settings.DISPAND_SECRET_KEY!.trim())) throw new Error("DISPAND_SECRET_KEY must be 32 bytes, base64");
  // Optional: empty is unset (Compose passes it through empty when it isn't given).
  const previousKey = env.DISPAND_SECRET_KEY_PREVIOUS?.trim() || undefined;
  if (previousKey !== undefined && !key32.test(previousKey)) throw new Error("DISPAND_SECRET_KEY_PREVIOUS must be 32 bytes, base64");
  const hopMs = production ? undefined : env.DISPAND_STARTER_HOP_MS?.trim() || undefined;
  if (hopMs !== undefined && !/^[1-9][0-9]{0,8}$/.test(hopMs)) throw new Error("DISPAND_STARTER_HOP_MS must be a number of milliseconds");
  const takeOverMs = production ? undefined : env.DISPAND_TAKE_OVER_MS?.trim() || undefined;
  if (takeOverMs !== undefined && !/^[1-9][0-9]{0,8}$/.test(takeOverMs)) throw new Error("DISPAND_TAKE_OVER_MS must be a number of milliseconds");
  const traceUrl = env.DISPAND_TRACE_URL?.trim() || undefined;
  if (traceUrl && (!/^https?:\/\//.test(traceUrl) || !traceUrl.includes("{traceId}") || !URL.canParse(traceUrl.replaceAll("{traceId}", "0")))) {
    throw new Error("DISPAND_TRACE_URL must be an http(s) URL with {traceId} in it");
  }
  // Unset is the default directory; set empty, the search is off (compose passes it unset unless given).
  const directory = env.DISPAND_SKILLS_DIRECTORY === undefined ? DEFAULT_SKILLS_DIRECTORY : env.DISPAND_SKILLS_DIRECTORY.trim();
  const parsed = directory ? URL.parse(directory) : null;
  if (directory && (parsed?.protocol !== "https:" || !parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash))
    throw new Error("DISPAND_SKILLS_DIRECTORY must be an https address with no credentials, query or fragment, or empty to turn the skill search off");
  // Optional, both or neither: empty is unset (Compose passes them through empty when they aren't given).
  const providedClients: ProvidedClients = {};
  for (const [vendor, { settings: prefix }] of Object.entries(PROVIDED_CLIENTS)) {
    const id = env[`${prefix}_OAUTH_CLIENT_ID`]?.trim() || undefined;
    const secret = env[`${prefix}_OAUTH_CLIENT_SECRET`]?.trim() || undefined;
    if ((id === undefined) !== (secret === undefined))
      throw new Error(`${prefix}_OAUTH_CLIENT_ID and ${prefix}_OAUTH_CLIENT_SECRET must be set together, or neither`);
    if (id && secret) providedClients[vendor as keyof typeof PROVIDED_CLIENTS] = { client_id: id, client_secret: secret };
  }
  const [issuer, clientId, clientSecret, name] = [env.OIDC_ISSUER, env.OIDC_CLIENT_ID, env.OIDC_CLIENT_SECRET, env.OIDC_NAME].map(
    (value) => value?.trim() || undefined,
  );
  const oidc = issuer && clientId && clientSecret && name ? { issuer, clientId, clientSecret, name } : undefined;
  if (!oidc && (issuer || clientId || clientSecret || name))
    throw new Error("OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and OIDC_NAME must be set together, or none of them");
  if (oidc && URL.parse(oidc.issuer)?.protocol !== "https:") throw new Error("OIDC_ISSUER must be an https URL");
  const smtp = env.DISPAND_MAIL_SMTP?.trim() || "on";
  if (smtp !== "on" && smtp !== "off") throw new Error("DISPAND_MAIL_SMTP must be on or off");
  const skillsDirectory = parsed ? `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}` : null;
  return {
    mode,
    databaseUrl: settings.DATABASE_URL!,
    baseURL: settings.BETTER_AUTH_URL!,
    secret: settings.BETTER_AUTH_SECRET!,
    setupCode: settings.DISPAND_SETUP_CODE!,
    rateLimit: production,
    secretKey: Buffer.from(settings.DISPAND_SECRET_KEY!.trim(), "base64"),
    ...(previousKey ? { previousSecretKey: Buffer.from(previousKey, "base64") } : {}),
    port: Number(env.PORT ?? 3000),
    host: env.HOST,
    filesDir: settings.DISPAND_FILES_DIR!,
    gitFileUrls: !production && env.DISPAND_GIT_FILE_URLS === "1",
    ...(!production && env.DISPAND_UNLIMITED_WORKSPACES === "1" && settings.DATABASE_URL === "pglite://memory" ? { unlimitedWorkspaces: true } : {}),
    ...(!production && env.DISPAND_DEV_PLUGIN_SCANS === "1" ? { devPluginScans: true } : {}),
    ...(hopMs ? { starterHopMs: Number(hopMs) } : {}),
    ...(takeOverMs ? { takeOverMs: Number(takeOverMs) } : {}),
    ...(traceUrl ? { traceUrl } : {}),
    skillsDirectory,
    mailSmtp: smtp === "on",
    providedClients,
    ...(oidc ? { providers: { oidc } } : {}),
  };
}
