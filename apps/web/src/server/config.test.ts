import { expect, test } from "vitest";
import { PROVIDED_CLIENTS } from "@dispand/domain/tools/provided";
import { loadServerConfig } from "./config.ts";

const full = {
  DATABASE_URL: "postgres://x",
  BETTER_AUTH_URL: "https://app.example",
  BETTER_AUTH_SECRET: "s".repeat(40),
  DISPAND_SETUP_CODE: "c".repeat(20),
  DISPAND_FILES_DIR: "/data/files",
  DISPAND_SECRET_KEY: Buffer.alloc(32, 7).toString("base64"),
};

test("production loads every setting and turns the rate limit on", () => {
  expect(loadServerConfig(full, "production")).toEqual({
    mode: "production",
    databaseUrl: "postgres://x",
    baseURL: "https://app.example",
    secret: "s".repeat(40),
    setupCode: "c".repeat(20),
    rateLimit: true,
    secretKey: Buffer.alloc(32, 7),
    port: 3000,
    filesDir: "/data/files",
    gitFileUrls: false,
    skillsDirectory: "https://skills.sh",
    mailSmtp: true,
    providedClients: {},
  });
  expect(loadServerConfig({ ...full, PORT: "8080", HOST: "0.0.0.0" }, "production")).toMatchObject({
    port: 8080,
    host: "0.0.0.0",
  });
});

test.each(Object.keys(full))("production throws when %s is missing", (name) => {
  const env = { ...full, [name]: undefined };
  expect(() => loadServerConfig(env, "production")).toThrow(name);
});

test("production lists all missing settings", () => {
  expect(() => loadServerConfig({}, "production")).toThrow(
    "Missing settings: DATABASE_URL, BETTER_AUTH_URL, BETTER_AUTH_SECRET, DISPAND_SETUP_CODE, DISPAND_SECRET_KEY, DISPAND_FILES_DIR",
  );
});

test("production refuses a setup code shorter than 16 characters", () => {
  expect(() => loadServerConfig({ ...full, DISPAND_SETUP_CODE: "short" }, "production")).toThrow("DISPAND_SETUP_CODE");
});

test("production without DISPAND_SECRET_KEY throws", () => {
  expect(() => loadServerConfig({ ...full, DISPAND_SECRET_KEY: undefined }, "production")).toThrow("Missing settings: DISPAND_SECRET_KEY");
});

test.each([
  ["16 bytes", Buffer.alloc(16, 1).toString("base64")],
  ["33 bytes", Buffer.alloc(33, 1).toString("base64")],
  ["hex", Buffer.alloc(32, 1).toString("hex")],
  ["base64url", Buffer.alloc(32, 0xff).toString("base64url")],
  ["not base64", "!".repeat(43) + "="],
])("a key that isn't 32 bytes of base64 is refused (%s)", (_, key) => {
  expect(() => loadServerConfig({ ...full, DISPAND_SECRET_KEY: key }, "production")).toThrow("DISPAND_SECRET_KEY must be 32 bytes, base64");
});

test("a previous secret key is optional, empty is unset, and it must be 32 bytes, base64 too", () => {
  expect(loadServerConfig(full, "production")).not.toHaveProperty("previousSecretKey");
  expect(loadServerConfig({ ...full, DISPAND_SECRET_KEY_PREVIOUS: "" }, "production")).not.toHaveProperty("previousSecretKey");
  const previous = Buffer.alloc(32, 9);
  expect(loadServerConfig({ ...full, DISPAND_SECRET_KEY_PREVIOUS: `${previous.toString("base64")}\n` }, "production").previousSecretKey).toEqual(previous);
  expect(() => loadServerConfig({ ...full, DISPAND_SECRET_KEY_PREVIOUS: Buffer.alloc(16).toString("base64") }, "production")).toThrow(
    "DISPAND_SECRET_KEY_PREVIOUS must be 32 bytes, base64",
  );
});

test("a key with a trailing newline is accepted", () => {
  const key = Buffer.alloc(32, 9);
  expect(loadServerConfig({ ...full, DISPAND_SECRET_KEY: `${key.toString("base64")}\n` }, "production").secretKey).toEqual(key);
});

test("development fills the dev defaults, but still needs a database", () => {
  const config = loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development");
  expect(config).toMatchObject({ mode: "development", baseURL: "http://localhost:3000", rateLimit: false });
  expect(config.secretKey).toHaveLength(32);
  expect(loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development").secretKey).toEqual(config.secretKey);
  expect(() => loadServerConfig({}, "development")).toThrow("DATABASE_URL");
});

test("production requires DISPAND_FILES_DIR; development keeps files under .data/files", () => {
  expect(() => loadServerConfig({ ...full, DISPAND_FILES_DIR: undefined }, "production")).toThrow("DISPAND_FILES_DIR");
  expect(loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development").filesDir).toMatch(/\/\.data\/files$/);
});

test("file:// marketplaces only in development, and only when asked", () => {
  expect(loadServerConfig({ ...full, DISPAND_GIT_FILE_URLS: "1" }, "production").gitFileUrls).toBe(false);
  expect(loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development").gitFileUrls).toBe(false);
  expect(loadServerConfig({ DATABASE_URL: "pglite://memory", DISPAND_GIT_FILE_URLS: "1" }, "development").gitFileUrls).toBe(true);
});

test("the one-workspace limit is lifted only in development, on an in-memory database, and only when asked", () => {
  expect(loadServerConfig({ ...full, DATABASE_URL: "pglite://memory", DISPAND_UNLIMITED_WORKSPACES: "1" }, "production").unlimitedWorkspaces).toBeUndefined();
  expect(loadServerConfig({ DATABASE_URL: "pglite://./.data/db", DISPAND_UNLIMITED_WORKSPACES: "1" }, "development").unlimitedWorkspaces).toBeUndefined();
  expect(loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development").unlimitedWorkspaces).toBeUndefined();
  expect(loadServerConfig({ DATABASE_URL: "pglite://memory", DISPAND_UNLIMITED_WORKSPACES: "1" }, "development").unlimitedWorkspaces).toBe(true);
});

test("a shorter first hop only in development, as a number of milliseconds", () => {
  expect(loadServerConfig({ ...full, DISPAND_STARTER_HOP_MS: "1000" }, "production").starterHopMs).toBeUndefined();
  expect(loadServerConfig({ DATABASE_URL: "pglite://memory" }, "development").starterHopMs).toBeUndefined();
  expect(loadServerConfig({ DATABASE_URL: "pglite://memory", DISPAND_STARTER_HOP_MS: "1000" }, "development").starterHopMs).toBe(1000);
  for (const bad of ["0", "-5", "1e3", "soon"])
    expect(() => loadServerConfig({ DATABASE_URL: "pglite://memory", DISPAND_STARTER_HOP_MS: bad }, "development")).toThrow("DISPAND_STARTER_HOP_MS");
});

test("a shorter wait before a take over only in development, as a number of milliseconds", () => {
  expect(loadServerConfig({ ...full, DISPAND_TAKE_OVER_MS: "1000" }, "production").takeOverMs).toBeUndefined();
  expect(loadServerConfig({ DATABASE_URL: "pglite://memory", DISPAND_TAKE_OVER_MS: "1000" }, "development").takeOverMs).toBe(1000);
  for (const bad of ["0", "-5", "soon"])
    expect(() => loadServerConfig({ DATABASE_URL: "pglite://memory", DISPAND_TAKE_OVER_MS: bad }, "development")).toThrow("DISPAND_TAKE_OVER_MS");
});

test("DISPAND_TRACE_URL is optional, and an http(s) URL with {traceId} when set", () => {
  expect(loadServerConfig(full, "production").traceUrl).toBeUndefined();
  expect(loadServerConfig({ ...full, DISPAND_TRACE_URL: "https://traces.example.com/trace/{traceId}" }, "production").traceUrl).toBe(
    "https://traces.example.com/trace/{traceId}",
  );
  expect(() => loadServerConfig({ ...full, DISPAND_TRACE_URL: "https://traces.example.com/trace" }, "production")).toThrow("DISPAND_TRACE_URL");
  expect(() => loadServerConfig({ ...full, DISPAND_TRACE_URL: "javascript:alert({traceId})" }, "production")).toThrow("DISPAND_TRACE_URL");
});

test("DISPAND_SKILLS_DIRECTORY is skills.sh when unset, off when empty, and an https address without credentials when set", () => {
  expect(loadServerConfig(full, "production").skillsDirectory).toBe("https://skills.sh");
  expect(loadServerConfig({ ...full, DISPAND_SKILLS_DIRECTORY: "" }, "production").skillsDirectory).toBeNull();
  expect(loadServerConfig({ ...full, DISPAND_SKILLS_DIRECTORY: " https://skills.example/dir/ " }, "production").skillsDirectory).toBe(
    "https://skills.example/dir",
  );
  for (const bad of ["http://skills.example", "https://user:pass@skills.example", "https://skills.example/?q=1", "skills.example"])
    expect(() => loadServerConfig({ ...full, DISPAND_SKILLS_DIRECTORY: bad }, "production"), bad).toThrow("DISPAND_SKILLS_DIRECTORY");
});

test("DISPAND_MAIL_SMTP is on by default, off when set so, and nothing else", () => {
  expect(loadServerConfig(full, "production").mailSmtp).toBe(true);
  expect(loadServerConfig({ ...full, DISPAND_MAIL_SMTP: " off " }, "production").mailSmtp).toBe(false);
  expect(loadServerConfig({ ...full, DISPAND_MAIL_SMTP: "on" }, "production").mailSmtp).toBe(true);
  expect(() => loadServerConfig({ ...full, DISPAND_MAIL_SMTP: "no" }, "production")).toThrow("DISPAND_MAIL_SMTP");
});

test("an OpenID Connect provider is optional, its four settings together, at an https issuer", () => {
  const oidc = { OIDC_ISSUER: "https://id.example.com", OIDC_CLIENT_ID: "dispand", OIDC_CLIENT_SECRET: "made-up-secret", OIDC_NAME: "Example ID" };
  const none = Object.fromEntries(Object.keys(oidc).map((name) => [name, ""]));
  expect(loadServerConfig({ ...full, ...none }, "production").providers).toBeUndefined();
  expect(loadServerConfig({ ...full, ...oidc, OIDC_CLIENT_SECRET: "made-up-secret\n" }, "production").providers).toEqual({
    oidc: { issuer: "https://id.example.com", clientId: "dispand", clientSecret: "made-up-secret", name: "Example ID" },
  });
  // The error names the settings, never a value.
  for (const name of Object.keys(oidc))
    expect(() => loadServerConfig({ ...full, ...oidc, [name]: "" }, "production")).toThrow(
      "OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and OIDC_NAME must be set together, or none of them",
    );
  for (const issuer of ["http://id.example.com", "id.example.com"])
    expect(() => loadServerConfig({ ...full, ...oidc, OIDC_ISSUER: issuer }, "production")).toThrow("OIDC_ISSUER must be an https URL");
});

test("each provided OAuth client is optional, both or neither, and empty is unset", () => {
  expect(loadServerConfig(full, "production").providedClients).toEqual({});
  // The documented names of the first vendors stay pinned, apart from the list the loop reads.
  const pinned = { GOOGLE_OAUTH_CLIENT_ID: "g", GOOGLE_OAUTH_CLIENT_SECRET: "gs", MICROSOFT_OAUTH_CLIENT_ID: "m", MICROSOFT_OAUTH_CLIENT_SECRET: "ms" };
  expect(loadServerConfig({ ...full, ...pinned }, "production").providedClients).toEqual({
    google: { client_id: "g", client_secret: "gs" },
    microsoft: { client_id: "m", client_secret: "ms" },
  });
  for (const [vendor, { settings: prefix }] of Object.entries(PROVIDED_CLIENTS)) {
    const [id, secret] = [`${prefix}_OAUTH_CLIENT_ID`, `${prefix}_OAUTH_CLIENT_SECRET`];
    expect(loadServerConfig({ ...full, [id]: "", [secret]: "" }, "production").providedClients).toEqual({});
    expect(loadServerConfig({ ...full, [id]: " made-up-id ", [secret]: "made-up-secret\n" }, "production").providedClients).toEqual({
      [vendor]: { client_id: "made-up-id", client_secret: "made-up-secret" },
    });
    for (const one of [{ [id]: "made-up-id" }, { [secret]: "made-up-secret" }]) {
      // The error names the settings, never a value.
      expect(() => loadServerConfig({ ...full, ...one }, "production")).toThrow(`${id} and ${secret} must be set together, or neither`);
      expect(() => loadServerConfig({ ...full, ...one }, "production")).not.toThrow(/made-up/);
    }
  }
});
