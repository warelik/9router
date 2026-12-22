import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => globalThis.fetch(...args),
}));
vi.mock("../../src/sse/services/codexQuotaRecovery.js", () => ({ recoverCodexRateLimitLocks: async () => false }));
vi.mock("../../open-sse/index.js", () => ({}));

let db;
let dir;
let refresh;
let fetchMock;
let getProviderCredentials;
let refreshUsage;
let sequence = 0;

async function openDb() {
  vi.resetModules();
  const { getAdapter } = await import("../../src/lib/db/driver.js");
  await getAdapter();
  db = await import("../../src/lib/db/repos/connectionsRepo.js");
  ({ checkAndRefreshToken: refresh } = await import("../../src/sse/services/tokenRefresh.js"));
  ({ getProviderCredentials } = await import("../../src/sse/services/auth.js"));
  ({ refreshAndUpdateCredentials: refreshUsage } = await import("../../src/app/api/usage/[connectionId]/route.js"));
  vi.stubGlobal("fetch", fetchMock);
}

function closeDb() {
  globalThis._dbAdapter?.instance?.close();
  delete globalThis._dbAdapter;
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-codex-reauth-"));
  vi.stubEnv("DATA_DIR", dir);
  fetchMock = vi.fn();
  await openDb();
});

beforeEach(async () => {
  fetchMock.mockReset().mockRejectedValue(new Error("unexpected fixture request"));
  await db.deleteProviderConnectionsByProvider("codex");
});

afterAll(() => {
  closeDb();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const recent = () => new Date().toISOString();
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();
const invalidated = () => Response.json({ error: { code: "refresh_token_invalidated" } }, { status: 401 });
const rotated = () => Response.json({ access_token: "access-rotated", refresh_token: "refresh-rotated", expires_in: 3600 });

function seed(overrides = {}) {
  const id = ++sequence;
  return db.createProviderConnection({
    provider: "codex", authType: "oauth", email: "fixture@example.test",
    accessToken: `access-original-${id}`, refreshToken: `refresh-original-${id}`, expiresAt: tomorrow(),
    lastRefreshAt: new Date(Date.now() - 9 * 86_400_000).toISOString(),
    providerSpecificData: { chatgptAccountId: "fixture-account" }, ...overrides,
  });
}

function deferredFetch(response) {
  let release, started;
  const ready = new Promise(resolve => { started = resolve; });
  fetchMock.mockImplementationOnce(async () => {
    await new Promise(resolve => { release = resolve; started(); });
    return response();
  });
  return { ready, release: () => release() };
}

describe("persisted Codex reauthorization state", () => {
  it("records one rejection across concurrent refreshes and keeps serving valid access after restart", async () => {
    const account = await seed({ expiresAt: new Date(Date.now() + 20 * 60_000).toISOString() });
    fetchMock.mockResolvedValueOnce(invalidated());
    const [first, second] = await Promise.all([refresh("codex", account), refresh("codex", account)]);
    for (const result of [first, second]) {
      expect(result).toMatchObject({ codexReauthRequired: true, codexAccessRejected: false, accessToken: account.accessToken });
      expect(result.refreshToken).toBeUndefined();
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await db.updateProviderConnection(account.id, { testStatus: "active" });
    closeDb();
    await openDb();
    const saved = await db.getProviderConnectionById(account.id);
    expect(saved).toMatchObject({ codexReauthRequired: true, accessToken: account.accessToken, refreshToken: account.refreshToken });
    expect(await refresh("codex", account, { force: true })).toMatchObject({ codexReauthRequired: true, refreshToken: undefined });
    const { runBackgroundTokenRefreshTick } = await import("../../src/sse/services/backgroundTokenRefresh.js");
    await runBackgroundTokenRefreshTick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([invalidated, rotated])("does not overwrite a new login with a stale in-flight refresh (%s)", async (reply) => {
    const account = await seed();
    const pending = deferredFetch(reply);
    const oldAttempt = refresh("codex", account);
    await pending.ready;
    const freshLogin = {
      accessToken: "access-new-login", refreshToken: "refresh-new-login", lastRefreshAt: account.lastRefreshAt,
    };
    await db.updateProviderConnection(account.id, freshLogin);
    pending.release();
    const result = await oldAttempt;
    expect(result).toMatchObject({ ...freshLogin, codexReauthRequired: false });
    expect(await db.getProviderConnectionById(account.id)).toMatchObject(freshLogin);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps in-flight grants separate across logins with the same timestamp", async () => {
    const account = await seed();
    const pending = deferredFetch(invalidated);
    const oldAttempt = refresh("codex", account);
    await pending.ready;
    try {
      await db.updateProviderConnection(account.id, { accessToken: "access-new", refreshToken: "refresh-new" });
      fetchMock.mockImplementationOnce(async () => rotated());
      expect(await refresh("codex", account, { force: true })).toMatchObject({ accessToken: "access-rotated", codexReauthRequired: false });
    } finally {
      pending.release();
      await oldAttempt;
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("excludes expired or rejected marked access, keeps valid access, and clears markers on duplicate login", async () => {
    const account = await seed({ priority: 1 });
    const backup = await seed({ email: "backup@example.test", priority: 2, lastRefreshAt: recent() });
    fetchMock.mockResolvedValueOnce(invalidated());
    const marked = await refresh("codex", account);
    expect((await getProviderCredentials("codex")).connectionId).toBe(account.id);
    await db.updateProviderConnection(account.id, { expiresAt: "2000-01-01T00:00:00.000Z" });
    expect((await getProviderCredentials("codex")).connectionId).toBe(backup.id);
    await db.updateProviderConnection(account.id, { expiresAt: tomorrow() });
    const forbidden = await refresh("codex", marked, { force: true, reactive: true });
    expect(forbidden.codexAccessRejected).toBe(false);
    await refresh("codex", { ...marked, accessToken: "access-from-different-request" }, { force: true, accessRejected: true });
    expect((await db.getProviderConnectionById(account.id)).codexAccessRejected).toBeFalsy();
    const rejected = await refresh("codex", marked, { force: true, accessRejected: true });
    expect(rejected.codexAccessRejected).toBe(true);
    expect((await getProviderCredentials("codex")).connectionId).toBe(backup.id);
    await db.updateProviderConnection(account.id, { accessToken: "access-replaced-alone" });
    expect(await db.getProviderConnectionById(account.id)).toMatchObject({ codexReauthRequired: true, codexAccessRejected: false });
    const loggedIn = await seed({ priority: 1, accessToken: "access-fresh", refreshToken: "refresh-fresh", lastRefreshAt: recent() });
    expect(loggedIn).toMatchObject({ id: account.id, codexReauthRequired: false, codexAccessRejected: false });
    expect((await getProviderCredentials("codex")).connectionId).toBe(account.id);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["network", "rate limit"])("does not persist a permanent rejection on %s", async (failure) => {
    const account = await seed();
    if (failure === "network") fetchMock.mockRejectedValueOnce(new Error("fixture network error"));
    else fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "refresh_token_invalidated" } }, { status: 429 }));
    expect(await refresh("codex", account)).toMatchObject({ codexReauthRequired: false, accessToken: account.accessToken });
    expect((await db.getProviderConnectionById(account.id)).codexReauthRequired).toBeFalsy();
  });

  it("only reports permanently unavailable accounts to opting-in callers", async () => {
    const account = await seed({ expiresAt: "2000-01-01T00:00:00.000Z" });
    fetchMock.mockResolvedValueOnce(invalidated());
    await refresh("codex", account);
    expect(await getProviderCredentials("codex")).toBeNull();
    expect(await getProviderCredentials("codex", null, null, { reportReauth: true }))
      .toEqual({ codexReauthRequired: true });
    await refresh("codex", account, { force: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps settings on duplicate Codex sign-in without sharing them across workspaces", async () => {
    const settings = { name: "Custom account", priority: 3, isActive: false, globalPriority: 4, defaultModel: "fixture-model" };
    const account = await seed({
      ...settings,
      providerSpecificData: { chatgptAccountId: "fixture-account", proxyPoolId: "fixture-proxy", planType: "plus" },
    });
    const login = {
      name: "Provider name", priority: 1, isActive: true,
      accessToken: "access-relogin", refreshToken: "refresh-relogin", testStatus: "active",
      providerSpecificData: { chatgptAccountId: "fixture-account", planType: "pro" },
    };
    const relogged = await seed(login);
    expect(relogged.id).toBe(account.id);
    expect(await db.getProviderConnectionById(account.id)).toMatchObject({
      ...settings, accessToken: login.accessToken, refreshToken: login.refreshToken,
      providerSpecificData: { chatgptAccountId: "fixture-account", proxyPoolId: "fixture-proxy", planType: "pro" },
    });
    const other = await seed({ providerSpecificData: { chatgptAccountId: "other-workspace", planType: "team" } });
    expect(other.id).not.toBe(account.id);
    expect(other.isActive).toBe(true);
    expect(other.name).not.toBe(settings.name);
    expect(other.providerSpecificData).not.toHaveProperty("proxyPoolId");
  });

  it("uses current account binding and retains resolved proxy fields for a stale request", async () => {
    const account = await seed();
    const caller = {
      ...account, _connection: account,
      providerSpecificData: { ...account.providerSpecificData, workspaceId: "stale", connectionProxyUrl: "http://proxy.example.test", strictProxy: true },
    };
    await db.updateProviderConnection(account.id, {
      accessToken: "fresh-access", refreshToken: "fresh-refresh",
      providerSpecificData: { chatgptAccountId: "fresh-account", workspaceId: "fresh-workspace" },
    });
    const adopted = await refresh("codex", caller, { force: true, accessRejected: true });
    expect(adopted.accessToken).toBe("fresh-access");
    expect(adopted.providerSpecificData).toEqual({
      chatgptAccountId: "fresh-account", workspaceId: "fresh-workspace",
      connectionProxyUrl: "http://proxy.example.test", strictProxy: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses persisted Codex state for usage and distinguishes an upstream 401 from other forced reads", async () => {
    const account = await seed();
    fetchMock.mockResolvedValueOnce(invalidated());
    const { connection, refreshed } = await refreshUsage(account);
    expect(refreshed).toBe(false);
    expect(connection).toMatchObject({ codexReauthRequired: true, refreshToken: undefined, accessToken: account.accessToken });
    await expect(refreshUsage(connection, true)).rejects.toThrow("requires sign-in again");
    expect((await db.getProviderConnectionById(account.id)).codexAccessRejected).toBeFalsy();
    await expect(refreshUsage(connection, true, null, true)).rejects.toThrow("requires sign-in again");
    expect((await db.getProviderConnectionById(account.id)).codexAccessRejected).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
