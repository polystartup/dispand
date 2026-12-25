import { afterEach, expect, test, vi } from "vitest";
import { createOAuthProvider, GOOGLE_ISSUER, REFRESH_LIMIT_MS, refreshTurns, setRefreshLock, type OAuthState, type OAuthStore } from "./oauth-provider.ts";

afterEach(() => setRefreshLock(undefined));

const ISSUER = "https://auth.example";
const ctx = { issuer: ISSUER };
const tokens = (n: number) => ({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: "Bearer" });

/** A tool's sign-in in memory, as `tools/oauth.ts` keeps it sealed; each save logged. */
function memoryStore(key: string, log: string[]): OAuthStore & { state: OAuthState } {
  const state: OAuthState = { issuers: { [ISSUER]: { tokens: tokens(1) } }, current: ISSUER };
  return {
    key,
    state,
    read: async () => structuredClone(state),
    claim: async () => async () => {},
    change: async (edit) => {
      edit(state);
      log.push(`save ${state.issuers[ISSUER]?.tokens?.refresh_token}`);
      return true;
    },
    reauthorize: async () => {},
  };
}

/** A connection that may refresh, as a listing or a call opens one. */
const connection = (store: OAuthStore) => createOAuthProvider(store, { kind: "use" }, "https://dispand.test", new Set());

/** One holder at a time, as processes sharing the lock would see it; each step logged. */
function sharedLock(log: string[]) {
  let tail = Promise.resolve();
  return async (key: string) => {
    const before = tail;
    let free!: () => void;
    tail = new Promise<void>((resolve) => (free = resolve));
    await before;
    log.push(`lock ${key}`);
    return () => {
      log.push(`unlock ${key}`);
      free();
    };
  };
}

test("oauth-provider: a set lock is held across the refresh and released after", async () => {
  const log: string[] = [];
  setRefreshLock(sharedLock(log));
  const store = memoryStore("tool-locked", log);
  const { provider } = connection(store);
  // The SDK reads the tokens it refreshes with, asks the server, then saves what it got.
  expect(await provider.tokens(ctx)).toMatchObject({ refresh_token: "refresh-1" });
  log.push("refresh");
  await provider.saveTokens(tokens(2), ctx);
  expect(log).toEqual(["lock tool-locked", "refresh", "save refresh-2", "unlock tool-locked"]);
  // A connection that ends before saving gives it back too.
  const ended = connection(store);
  await ended.provider.tokens(ctx);
  ended.release();
  expect(log.slice(4)).toEqual(["lock tool-locked", "unlock tool-locked"]);
  expect(refreshTurns()).toBe(0);
});

const refreshForm = () => ({ method: "POST", body: new URLSearchParams({ grant_type: "refresh_token" }) });

test("oauth-provider: a refresh that never ends holds the turn of an ended connection for a limited time", async () => {
  vi.useFakeTimers();
  try {
    const { provider, refreshing, release } = connection(memoryStore("tool-stuck", []));
    await provider.tokens(ctx);
    void refreshing(() => new Promise(() => {}))(`${ISSUER}/token`, refreshForm());
    release();
    vi.advanceTimersByTime(REFRESH_LIMIT_MS - 1);
    expect(refreshTurns()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(refreshTurns()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("oauth-provider: a refresh not sent when its connection ends is never sent", async () => {
  const { provider, refreshing, release } = connection(memoryStore("tool-unsent", []));
  await provider.tokens(ctx);
  release();
  expect(refreshTurns()).toBe(0);
  const inner = vi.fn<typeof fetch>();
  await expect(refreshing(inner)(`${ISSUER}/token`, refreshForm())).rejects.toMatchObject({ say: { key: "tools.fail.callEnded" } });
  expect(inner).not.toHaveBeenCalled();
});

test("oauth-provider: a refresh that failed, refused or unanswered, holds nothing once its connection ends", async () => {
  for (const answer of [async () => Response.json({ error: "invalid_scope" }), async () => Promise.reject(new TypeError("fetch failed"))]) {
    const { provider, refreshing, release } = connection(memoryStore("tool-refused", []));
    await provider.tokens(ctx);
    await refreshing(answer)(`${ISSUER}/token`, refreshForm()).catch(() => undefined);
    release();
    expect(refreshTurns()).toBe(0);
  }
});

test("oauth-provider: a callback told as failed saves nothing once its deadline passed", async () => {
  const log: string[] = [];
  const store = memoryStore("tool-late", log);
  const callback = createOAuthProvider(store, { kind: "finish", pending: { state: "s", expiresAt: 0 } }, "https://dispand.test", new Set());
  // The deadline passes while the save waits for the tool's row.
  const change = store.change;
  store.change = async (edit) => {
    callback.release();
    return change(edit);
  };
  await callback.provider.saveTokens(tokens(2), ctx);
  expect(store.state).toEqual({ issuers: { [ISSUER]: { tokens: tokens(1) } }, current: ISSUER });
});

test("oauth-provider: a waiter uses the tokens the first refresh saved", async () => {
  const log: string[] = [];
  const lock = sharedLock(log);
  setRefreshLock(lock);
  const store = memoryStore("tool-shared", log);
  // Another process holds the tool's lock while it refreshes.
  const other = await lock("tool-shared");
  const { provider } = connection(store);
  const read = provider.tokens(ctx);
  // Without the lock, this connection would have read the tokens by now.
  await new Promise((resolve) => setImmediate(resolve));
  await store.change((state) => (state.issuers[ISSUER]!.tokens = tokens(2)));
  other();
  expect(await read).toMatchObject({ refresh_token: "refresh-2" });
  await provider.saveTokens(tokens(3), ctx);
  expect(log).toEqual(["lock tool-shared", "save refresh-2", "unlock tool-shared", "lock tool-shared", "save refresh-3", "unlock tool-shared"]);
  expect(refreshTurns()).toBe(0);
});

test("oauth-provider: a lock that fails gives the turn back, and the tool's next refresh still runs", async () => {
  setRefreshLock(async () => {
    throw new Error("lock lost");
  });
  const store = memoryStore("tool-failing", []);
  await expect(connection(store).provider.tokens(ctx)).rejects.toThrow("lock lost");
  expect(refreshTurns()).toBe(0);
  // One that throws before it returns a promise too.
  setRefreshLock(() => {
    throw new Error("no lock");
  });
  await expect(connection(store).provider.tokens(ctx)).rejects.toThrow("no lock");
  expect(refreshTurns()).toBe(0);
  setRefreshLock(undefined);
  const next = connection(store);
  expect(await next.provider.tokens(ctx)).toMatchObject({ refresh_token: "refresh-1" });
  next.release();
  expect(refreshTurns()).toBe(0);
});

test("oauth-provider: the install's client goes to Google's issuer only, is never kept, and a refresh elsewhere is refused", async () => {
  const provided = { client_id: "operator-id", client_secret: "operator-s3cret-value", issuer: GOOGLE_ISSUER };
  const store = memoryStore("tool-provided", []);
  // Signing in: offered to Google, not to another issuer.
  const signIn = createOAuthProvider(store, { kind: "authorize" }, "https://dispand.test", new Set(), { provided });
  expect(await signIn.provider.clientInformation({ issuer: ISSUER })).toBeUndefined();
  expect(await signIn.provider.clientInformation({ issuer: GOOGLE_ISSUER })).toEqual({ ...provided, issuer: GOOGLE_ISSUER });
  // Handed back by the SDK to save, it is never stored in the tool's state.
  await signIn.provider.saveClientInformation!({ ...provided, issuer: GOOGLE_ISSUER }, { issuer: GOOGLE_ISSUER });
  expect(JSON.stringify(store.state)).not.toContain(provided.client_secret);
  // A refresh of tokens it obtained, at another issuer: refused, nothing handed.
  store.state.provided = provided.client_id;
  const use = createOAuthProvider(store, { kind: "use" }, "https://dispand.test", new Set(), { provided });
  await expect(use.provider.clientInformation({ issuer: ISSUER })).rejects.toMatchObject({ say: { key: "tools.fail.otherAuthServer" } });
  expect(await use.provider.clientInformation({ issuer: `${GOOGLE_ISSUER}/` })).toMatchObject({ client_id: provided.client_id });
  // A callback whose flow started with another client finishes without it.
  const finish = createOAuthProvider(
    store,
    { kind: "finish", pending: { state: "s", expiresAt: 0, provided: "other-id" } },
    "https://dispand.test",
    new Set(),
    { provided },
  );
  expect(await finish.provider.clientInformation({ issuer: GOOGLE_ISSUER })).toBeUndefined();
});

test("a sign-in registers its entry's scopes, and no scope at all for an entry that asks for none", () => {
  const metadata = (scopes: string[]) =>
    createOAuthProvider(memoryStore("tool-scopes", []), { kind: "authorize", request: { scopes, params: {} } }, "https://dispand.test", new Set()).provider
      .clientMetadata;
  expect(metadata(["read", "write"]).scope).toBe("read write");
  expect(metadata([])).not.toHaveProperty("scope");
});

test("oauth-provider: a connection whose sign-in ended asks for no token and refreshes nothing: it fails", async () => {
  const gone: OAuthStore = { ...memoryStore("tool-gone", []), read: async () => undefined, change: async () => false };
  const { provider, release } = connection(gone);
  const ended = { say: { key: "tools.fail.signInEnded" } };
  await expect((async () => provider.tokens())()).rejects.toMatchObject(ended);
  await expect((async () => provider.tokens(ctx))()).rejects.toMatchObject(ended);
  await expect((async () => provider.clientInformation(ctx))()).rejects.toMatchObject(ended);
  release();
  expect(refreshTurns()).toBe(0);
});
