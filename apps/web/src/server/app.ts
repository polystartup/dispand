import { readFileSync } from "node:fs";
import { BlockList } from "node:net";
import {
  auditPerson,
  closeDb,
  closeInterruptedItems,
  createAuth,
  createDb,
  createEngine,
  createMcpConnector,
  graphCalendarServer,
  graphMailServer,
  createSecretBox,
  clearExports,
  DatabaseLocked,
  DataEvents,
  exportsDirIn,
  guardedFetch,
  imapServer,
  type MailServerOptions,
  inScope,
  type InitialContext,
  InstalledTools,
  localFiles,
  lockDatabase,
  logError,
  memoryRateLimits,
  openUpgradeNotices,
  ownAddresses,
  platformToolCaller,
  pollCaller,
  providerNames,
  PushSender,
  pushVia,
  resealSecrets,
  markOAuthGrants,
  resealToolHeaders,
  sealToolUrls,
  RunnerHub,
  starterHop,
  takeOverAfter,
  Scheduler,
  startTelemetry,
  stopTelemetry,
  sweepAttachments,
  sweepAudit,
  sweepContent,
  sweepConversations,
  sweepGrants,
  sweepImports,
  purgeArchivedPeople,
  followPlugins,
  syncPlatformSkills,
  setGuideEdition,
  SYSTEM,
  type Auth,
  type AuthOptions,
  type NoticeEmail,
  type DatabaseLock,
  type Edition,
  type Db,
  type Engine,
  type FileStore,
  type PlaceGate,
  type RunnerAdmission,
  type SecretBox,
  type SkillsDirectory,
  type PluginScans,
  type ToolConnector,
} from "@dispand/domain";
import type { BetterAuthRateLimitStorage } from "better-auth";
import { COMMIT } from "./build-id.ts";
import { loadServerConfig, type ServerConfig } from "./config.ts";

export type App = {
  db: Db;
  /** Better Auth's tables: `db` itself unless the entry gave another login (`buildApp`'s `authDb`). */
  authDb: Db;
  auth: Auth;
  hub: RunnerHub;
  engine: Engine;
  dataEvents: DataEvents;
  secrets: SecretBox;
  tools: ToolConnector;
  setupCode: string;
  setup: boolean;
  /** Whether the organization's owner may delete one of its workspaces (`buildApp`'s `deleteWorkspaces`). */
  deleteWorkspaces: boolean;
  /** Sends an invitation by e-mail (`buildApp`'s `inviteEmail`); absent, the inviter hands the link over. */
  inviteEmail?: InitialContext["inviteEmail"];
  /** The identity providers people may sign in with (`config.providers`), by id and name. */
  providers: ReturnType<typeof providerNames>;
  /** Where `/mcp`'s sign-in answers and `profile.linkProvider`'s password guesses are counted: `buildApp`'s `rateLimitStorage`, or this process's memory. */
  rateLimits: BetterAuthRateLimitStorage;
  /** Where attachment files' bytes live: `buildApp`'s `files`, or `DISPAND_FILES_DIR` on local disk. */
  files: FileStore;
  /** Where an export's pieces wait, encrypted, while it is made (`exports/start.ts` of the domain). */
  exportsDir: string;
  gitFileUrls: boolean;
  traceUrl?: string;
  /** The skill directory Stem searches, with the fetch that reaches it; absent when the setting turns it off. */
  skillsDirectory?: SkillsDirectory;
  /** What plugin content was found to do (`buildApp`'s `pluginScans`); absent, plugins install as without scans. */
  pluginScans?: PluginScans;
  /** The commit this build was made from, if it recorded one: Settings names the runner image built from it. */
  commit?: string;
  /** The app's public URL: OAuth tools' callback and client metadata document are there. */
  appUrl: string;
  /** Fires schedules and polls (`engine/scheduler.ts`). */
  scheduler: Scheduler;
  /** Sends Web Push for new Inbox items (`push/sender.ts`), and notices by e-mail where `noticeEmail` is given. */
  push: PushSender;
  /** How a notice goes by e-mail (`buildApp`'s `noticeEmail`); absent, Your profile offers no e-mail. */
  noticeEmail?: NoticeEmail;
};

const SWEEP_EVERY_MS = 3600_000;
/** How long `startOwnApp` waits before trying a failed start again. */
const START_RETRY_MS = 5_000;
/** The hour of the server's clock the purge runs at, once a day. */
const PURGE_HOUR = 3;

/** How long from `now` until the next `PURGE_HOUR`:00 of the server's clock. */
export function untilPurge(now: Date): number {
  const next = new Date(now);
  next.setHours(PURGE_HOUR, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
}

/** What an entry may give `buildApp` in place of its defaults. */
export type BuildOptions = {
  /** Better Auth's tables on their own login; by default on `db`. */
  authDb?: Db;
  /** `false` turns off first-run setup and the password reset with the setup code: another flow creates the people and resets passwords. */
  setup?: boolean;
  /**
   * `true` lets the organization's owner delete one of its workspaces (`organization.deleteWorkspace`), for an edition
   * where an organization holds several. Off by default: an install of one workspace never offers it.
   */
  deleteWorkspaces?: boolean;
  /**
   * Scans of plugin content: previews show the scan of what they read, and installs, updates and native approvals check the
   * scan of what they store (`plugins/scans.ts`). By default none: plugins install as they always have.
   */
  pluginScans?: PluginScans;
  /** Where sign-in throttling counts attempts, for processes that share them; by default Better Auth's memory store. */
  rateLimitStorage?: BetterAuthRateLimitStorage;
  /** Password reset by e-mail, for an edition that sends mail (`AuthOptions.resetEmail`); by default reset requests are refused. */
  resetEmail?: AuthOptions["resetEmail"];
  /** Which edition of the user guide the Help page and Stem read (`setGuideEdition`); by default the self-hosted one. */
  guideEdition?: Edition;
  /** Notices by e-mail (an Inbox item waits, a Job failed), for an edition that sends mail; by default none is sent nor offered. */
  noticeEmail?: NoticeEmail;
  /** Sends an invitation by e-mail once it is made, for an edition that sends mail; by default none is sent and the inviter hands the link over. */
  inviteEmail?: InitialContext["inviteEmail"];
  /** Asked before the engine works on a step's place, for processes that share one database; by default nothing is asked. */
  gate?: PlaceGate;
  /** Asked before a runner's connection is upgraded, for processes that share one database; by default every runner is admitted. */
  runnerAdmission?: RunnerAdmission;
  /** Where attachment files' bytes live, for processes on several hosts; by default `DISPAND_FILES_DIR` on local disk. */
  files?: FileStore;
  /** How mailboxes connected by IMAP reach their SMTP server, for an install whose network blocks SMTP's ports (`MailServerOptions.openSmtp`); by default directly. */
  openSmtp?: MailServerOptions["openSmtp"];
  /**
   * The cloud runner's connection, which its calls reserve on (a process's lease, for processes that share one
   * database): once that process is gone, `releaseReservationsOf` frees what it held. By default a new one.
   */
  connection?: string;
};

const globalForApp = globalThis as { __dispandApp?: Promise<App>; __dispandBuilt?: Promise<App>; __dispandLock?: Promise<DatabaseLock> };

/**
 * The app around an open, migrated database: auth, the runner hub, the engine, the scheduler and
 * the push sender, none of them started. `setup: false` turns off first-run setup (another flow creates the people). A database adapter may give Better Auth's tables their own
 * login (`authDb`); by default they are on `db`. Nothing here migrates, recovers or starts a timer.
 */
export function buildApp(db: Db, config: ServerConfig, options: BuildOptions = {}): App {
  if (options.guideEdition) setGuideEdition(options.guideEdition);
  const authDb = options.authDb ?? db;
  const auth = createAuth(authDb, {
    // `providers` with it: the identity providers people may sign in with.
    ...config,
    rateLimitStorage: options.rateLimitStorage,
    resetEmail: options.resetEmail,
    // On the domain database, whichever login Better Auth has.
    audit: (...did) => auditPerson(db, ...did),
  });
  const hub = new RunnerHub(db, options.runnerAdmission);
  try {
    const manifest = JSON.parse(
      readFileSync(config.mode === "production" ? new URL("../../client/runner/build.json", import.meta.url) : "public/runner/build.json", "utf8"),
    ) as { buildId: string };
    hub.updates.buildId = manifest.buildId;
  } catch {
    // Development before the runner has been built: no downloadable update yet.
  }
  const secrets = createSecretBox(config.secretKey, config.previousSecretKey);
  const dataEvents = new DataEvents();
  // Tool calls never reach the app's own addresses in production; development reaches local fakes (e2e).
  // Their OAuth flows too (discovery, registration, token, refresh), through the same fetch.
  const tools = createMcpConnector({
    ...(config.mode === "production" ? { fetch: guardedFetch(ownAddresses()) } : {}),
    appUrl: config.baseURL,
    providedClients: config.providedClients,
    // The catalog entries Dispand serves itself; IMAP's connections are held to the same addresses as `fetch`.
    inProcess: [
      graphMailServer(),
      graphCalendarServer(),
      imapServer({
        blocked: config.mode === "production" ? ownAddresses() : new BlockList(),
        smtp: config.mailSmtp,
        ...(options.openSmtp ? { openSmtp: options.openSmtp } : {}),
      }),
    ],
  });
  // Tool steps call installed tools through the same connector as Settings → Tools. A cloud
  // Job's session gets Dispand's own tools, called in process (the app is read at call time).
  const app = {} as App;
  const files = options.files ?? localFiles(config.filesDir);
  if (config.starterHopMs) starterHop.ms = config.starterHopMs;
  if (config.takeOverMs) takeOverAfter.ms = config.takeOverMs;
  const engine = createEngine(db, hub, secrets, dataEvents, {
    connector: tools,
    tools: platformToolCaller(() => app),
    files,
    gate: options.gate,
    ...(options.connection ? { connection: options.connection } : {}),
    ...(options.pluginScans ? { pluginScans: options.pluginScans } : {}),
  });
  // Filled before anything can call a tool: recovery in `startApp` may already need it.
  return Object.assign(app, {
    db,
    authDb,
    auth,
    hub,
    engine,
    dataEvents,
    secrets,
    tools,
    setupCode: config.setupCode,
    setup: options.setup ?? true,
    deleteWorkspaces: options.deleteWorkspaces ?? false,
    ...(options.pluginScans ? { pluginScans: options.pluginScans } : {}),
    inviteEmail: options.inviteEmail,
    providers: providerNames(config.providers),
    rateLimits: options.rateLimitStorage ?? memoryRateLimits(),
    files,
    exportsDir: exportsDirIn(config.filesDir),
    gitFileUrls: config.gitFileUrls,
    traceUrl: config.traceUrl,
    // Like tool calls, never the app's own addresses in production; no redirect is followed (`plugins/skills-directory.ts`).
    ...(config.skillsDirectory
      ? { skillsDirectory: { url: config.skillsDirectory, fetch: config.mode === "production" ? guardedFetch(ownAddresses()) : fetch } }
      : {}),
    commit: COMMIT,
    appUrl: config.baseURL,
    // Polls call HTTP tools through the same connector, and runner tools through their runner.
    scheduler: new Scheduler(db, engine, { polls: pollCaller(new InstalledTools(db, secrets, tools), hub), files }),
    // Never pushes to the app's own addresses in production (like tool calls). Push services take
    // only an https or mailto subject: a development app on http names none of its own.
    push: new PushSender(db, engine, secrets, {
      subject: config.baseURL.startsWith("https:") ? config.baseURL : "mailto:dispand@localhost",
      send: pushVia(config.mode === "production" ? guardedFetch(ownAddresses()) : fetch),
      ...(options.noticeEmail ? { email: { send: options.noticeEmail, appUrl: config.baseURL } } : {}),
    }),
    ...(options.noticeEmail ? { noticeEmail: options.noticeEmail } : {}),
  });
}

/**
 * The app's background work, in this order. `getApp` runs it after `buildApp`. It spans every
 * workspace, so it runs under SYSTEM (timers started here inherit it).
 */
export function startApp(app: App): Promise<void> {
  return inScope(SYSTEM, () => startBackground(app));
}

async function startBackground(app: App): Promise<void> {
  const { db, secrets, engine, files } = app;
  // Every owner's platform skill holds this build's files, before anything starts a Job that reads it.
  await syncPlatformSkills(db);
  // Headers sealed before they were bound to their tool's origin, sealed again before any tool call.
  await resealToolHeaders(db, secrets);
  // Tool URLs saved with their secrets in plain, sealed before any listing or tool call shows or uses them.
  await sealToolUrls(db, secrets);
  // While a previous key is set, what it sealed is sealed again under the current key, before anything opens it.
  await resealSecrets(db, secrets);
  // Which grant at its provider each sign-in is, for those that don't say yet: until then, none that may share it is revoked.
  await markOAuthGrants(db, secrets);
  // Settle overdue chats before recovery or a runner reconnect can restart their sessions.
  await engine.settleIdleChats();
  // Before any runner can connect (the upgrade handler waits for this app); cloud sessions go on.
  await engine.recover();
  // What a stopped process left of an export: pieces whose key went with it.
  await clearExports(app.exportsDir).catch((err: unknown) => logError("exports.clear failed", err));
  // Each workspace that got its monthly budget with an upgrade is told so once, in its Inbox.
  await openUpgradeNotices(db).catch((err: unknown) => logError("spending.upgradeNotices failed", err));
  // Fires what fell due while the app was down (once per schedule, for the latest time), then every 15 s.
  // Runs fired now start their sessions when their runner says hello (the engine's reconcile).
  app.scheduler.start();
  // Removes files no cell uses any more, Audit rows past their retention and content past its own, ends connector grants gone stale and their conversations, uploaded archives nobody loaded, and follows installed plugins' new versions (each at most daily): on boot, then hourly. The timer never keeps the process alive.
  const sweep = () => {
    void sweepAttachments(db, files, new Date()).catch((err: unknown) => logError("files.sweep failed", err));
    // Approved items still being made longer than any call takes are closed first: their Audit rows say whether they were
    // made, so the Audit sweep waits for this hour's closing to succeed.
    void closeInterruptedItems(db, new Date()).then(
      () => sweepAudit(db, new Date()).catch((err: unknown) => logError("audit.sweep failed", err)),
      (err: unknown) => logError("proposals.closeInterrupted failed", err),
    );
    void sweepContent(db, new Date()).catch((err: unknown) => logError("retention.sweep failed", err));
    // Conversations end after their grant, in the same pass.
    void sweepGrants(app, new Date())
      .then(() => sweepConversations(app, new Date()))
      .catch((err: unknown) => logError("connector.sweep failed", err));
    void sweepImports(app, new Date()).catch((err: unknown) => logError("imports.sweep failed", err));
    void followPlugins(app, new Date()).catch((err: unknown) => logError("plugins.follow failed", err));
  };
  sweep();
  setInterval(sweep, SWEEP_EVERY_MS).unref();
  // Deletes for good the people archived longer than their organization's retention: once a day,
  // at a fixed hour of the server's clock. The timers never keep the process alive.
  // Each run sets the next from the clock again, so the hour holds across a daylight saving change.
  const purge = () => {
    void purgeArchivedPeople(app, new Date()).catch((err: unknown) => logError("people.purge failed", err));
    setTimeout(purge, untilPurge(new Date())).unref();
  };
  setTimeout(purge, untilPurge(new Date())).unref();
  // Pushes what waited while the app was down, then each new Inbox item.
  app.push.start();
}

async function start(): Promise<App> {
  const config = loadServerConfig();
  // First: what starts below is traced. Logs go to the output; OTLP only where OTEL_EXPORTER_OTLP_* says.
  startTelemetry();
  // Before anything migrates: one process per database runs the engine. Taken once, kept by a
  // start that fails after it, released by `closeApp`. Once it is lost with its connection, no start
  // runs on it.
  const lock = await (globalForApp.__dispandLock ??= lockDatabase(config.databaseUrl).catch((error: unknown) => {
    delete globalForApp.__dispandLock;
    throw error;
  }));
  if (lock.refusal) throw lock.refusal;
  // Built once per process: a retry after a failed start reruns only `startApp`, on the same engine,
  // so a cloud session the failed start's recovery took up never gets a second driver.
  const app = await (globalForApp.__dispandBuilt ??= createDb(config.databaseUrl)
    .then(async (db) => {
      // Development only (`DISPAND_UNLIMITED_WORKSPACES`): e2e tests of several workspaces.
      if (config.unlimitedWorkspaces) await db.execute("alter table workspaces disable trigger workspaces_limit");
      // Development only (`DISPAND_DEV_PLUGIN_SCANS`): a stand-in scanner, never loaded otherwise.
      return buildApp(db, config, config.devPluginScans ? { pluginScans: (await import("./dev-plugin-scans.ts")).devPluginScans() } : {});
    })
    .catch((error: unknown) => {
      delete globalForApp.__dispandBuilt;
      throw error;
    }));
  // Refused while it migrated: nothing recovers or starts. (TypeScript keeps the check above's
  // narrowing across the awaits, and takes this one for dead code.)
  if (lock.refusal) throw lock.refusal as DatabaseLocked;
  await startApp(app);
  return app;
}

/**
 * The app the routes and the runner hub use: the one `setApp` supplied, else this server's own,
 * its database held for this process (`lockDatabase`), opened, migrated and built once per
 * process, then started. A failed start is retried on the next call, on the same lock and built app.
 */
export function getApp(): Promise<App> {
  return (globalForApp.__dispandApp ??= start().catch((error: unknown) => {
    delete globalForApp.__dispandApp;
    throw error;
  }));
}

/**
 * `serve`'s own app, started now rather than at the first request: a start that fails is tried
 * again every 5 s (and by any request meanwhile). `stop` ends the process at once, without waiting
 * for telemetry's export, as soon as this one may not run the engine: another process holds the database at boot, or
 * this one's lock was lost with its connection, whether the app runs, starts or waits to
 * start again.
 */
export async function startOwnApp(stop: () => void): Promise<void> {
  let stopped = false;
  const refuse = (refusal: DatabaseLocked) => {
    if (stopped) return;
    stopped = true;
    logError("another Dispand process runs on this database: this one stops", refusal);
    // At once, without waiting for telemetry's export: another process may hold the lock already
    // while this one's engine still writes. The line above is in the output all the same.
    stop();
  };
  let watched: Promise<DatabaseLock> | undefined;
  for (;;) {
    const started = getApp();
    // The lock that start holds or takes, watched once: refused, it stops the process at once.
    if (globalForApp.__dispandLock !== watched) {
      watched = globalForApp.__dispandLock;
      void watched?.then(
        (lock) => lock.refused.then(refuse),
        () => {},
      );
    }
    try {
      await started;
      return;
    } catch (error) {
      // At boot, or since its lock was lost (`start` then refuses every start).
      if (error instanceof DatabaseLocked) return refuse(error);
      logError("app.start failed", error);
      await new Promise((resolve) => setTimeout(resolve, START_RETRY_MS));
    }
  }
}

/**
 * Supplies the app `getApp` gives, for an entry with its own database and startup (it builds the
 * app with `buildApp` and starts it with `startApp` or its own steps): call it before taking requests.
 */
export function setApp(app: App | Promise<App>): void {
  globalForApp.__dispandApp = Promise.resolve(app);
}

/** Closes the runners' WebSockets on shutdown, if the app was started; they would keep the process alive. */
export async function closeHub(): Promise<void> {
  const app = await globalForApp.__dispandApp?.catch(() => undefined);
  await app?.hub.close();
}

/**
 * Server shutdown, before `closeApp`: no scheduled run starts any more, then the engine drains until `until` (`Engine.drain`):
 * what it lets go is taken up after the restart. Its runners' sockets and the HTTP server stay open meanwhile.
 */
export async function drainApp(until: Date): Promise<void> {
  const app = await globalForApp.__dispandApp?.catch(() => undefined);
  if (!app) return;
  // Together: a slow tick or poll walk mustn't let the engine start more meanwhile. The deadline bounds the scheduler's
  // wait (`closeApp` waits for what is left of it); the engine's drain bounds itself, the calls it cuts at the deadline included.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, until.getTime() - Date.now()))));
  await Promise.all([Promise.race([app.scheduler.stop(), late]), app.engine.drain(until)]);
  clearTimeout(timer);
  // Again once the scheduler is done: a call a CLI session started meanwhile is waited for, or cut at the deadline, too.
  await app.engine.drain(until, { last: true });
}

/** Closes the database and releases its lock if the app was started, so a stopped server exits at once. */
export async function closeApp(): Promise<void> {
  const app = await globalForApp.__dispandApp?.catch(() => undefined);
  if (!app) return;
  await app.push.stop();
  await app.scheduler.stop();
  await app.engine.stop();
  await closeDb(app.db);
  // Once nothing of this engine writes: another process may take the database then.
  await (await globalForApp.__dispandLock?.catch(() => undefined))?.release();
  // What is still buffered goes before the process ends.
  await stopTelemetry();
}
