import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
  getCodexUsage: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: mocks.getCodexUsage,
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
  getUsageForProvider: vi.fn(),
}));

const MODEL = "gpt-6.2-sol";
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";

function lockedConnection(overrides = {}) {
  return {
    id: "codex-1",
    provider: "codex",
    authType: "oauth",
    accessToken: "token",
    isActive: true,
    testStatus: "unavailable",
    errorCode: 429,
    lastError: "[429]: The usage limit has been reached",
    lastErrorAt: "2026-11-30T12:07:11.717Z",
    providerSpecificData: {},
    [`modelLock_${MODEL}`]: LOCK_UNTIL,
    ...overrides,
  };
}

function clearedConnection(connection) {
  return {
    ...connection,
    testStatus: "active",
    errorCode: null,
    lastError: null,
    [`modelLock_${MODEL}`]: null,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.refreshAndUpdateCredentials.mockImplementation(async (connection) => ({ connection, refreshed: false }));
  mocks.updateProviderConnection.mockResolvedValue({ id: "codex-1" });
});

describe("Codex usage lock recovery", () => {
  it("clears a stale lock when upstream reports the limit is gone", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections.mockResolvedValue([locked]);
    mocks.resolveConnectionProxyConfig.mockResolvedValue({ strictProxy: true });
    mocks.getCodexUsage.mockResolvedValue({ limitReached: false, quotas: { session: { used: 10 } } });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(true);
    expect(mocks.getCodexUsage).toHaveBeenCalledWith("token", expect.objectContaining({ strictProxy: true }));
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", expect.objectContaining({
      testStatus: "active",
      [`modelLock_${MODEL}`]: null,
    }), null, locked);
  });

  it("skips both legacy route limits and mixed model route/billing locks", async () => {
    const legacy = lockedConnection({ lastError: "route_rate_limit_exceeded" });
    const mixed = lockedConnection({
      id: "codex-mixed", modelLock_other: LOCK_UNTIL, "codexRouteUntil:modelLock_other": LOCK_UNTIL,
    });
    mocks.getProviderConnections.mockResolvedValue([legacy, mixed]);
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.getCodexUsage).not.toHaveBeenCalled();
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not re-query for a synchronous usage probe when every Codex account has a non-quota lock", async () => {
    mocks.getProviderConnections.mockResolvedValue([
      lockedConnection({ lastError: "route_rate_limit_exceeded" }),
      lockedConnection({
        id: "codex-mixed-auth", modelLock_other: LOCK_UNTIL, "codexLockStatus:modelLock_other": 401,
      }),
    ]);
    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    await expect(getProviderCredentials("codex", null, MODEL)).resolves.toMatchObject({ allRateLimited: true });
    expect(mocks.getProviderConnections).toHaveBeenCalledTimes(1);
    expect(mocks.getCodexUsage).not.toHaveBeenCalled();
  });

  it("does not report recovery when a rejection lands during the quota probe", async () => {
    const before = lockedConnection();
    const after = { ...before, errorCode: 429, lastErrorAt: new Date().toISOString(), modelLock_other: LOCK_UNTIL };
    let releaseUsage;
    const usageRead = new Promise(resolve => { releaseUsage = resolve; });
    mocks.getProviderConnections.mockResolvedValue([before]);
    mocks.getCodexUsage.mockReturnValue(usageRead);
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");
    const pending = recoverCodexRateLimitLocks("codex", MODEL);
    await vi.waitFor(() => expect(mocks.getCodexUsage).toHaveBeenCalledTimes(1));
    mocks.getProviderConnections.mockResolvedValue([after]);
    mocks.updateProviderConnection.mockResolvedValueOnce(null);
    releaseUsage({ limitReached: false });
    await expect(pending).resolves.toBe(false);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", {
      testStatus: "active", [`modelLock_${MODEL}`]: null,
    }, null, before);
  });

  it("keeps the lock while upstream still reports the limit", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("keeps the lock when the usage endpoint cannot answer", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ message: "Codex connected. Usage API temporarily unavailable (503)." });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("does not probe the same connection more than once per minute", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await recoverCodexRateLimitLocks("codex", MODEL);
    await recoverCodexRateLimitLocks("codex", MODEL);

    expect(mocks.getCodexUsage).toHaveBeenCalledTimes(1);
  });

  it("fails open when the probe throws", async () => {
    mocks.getProviderConnections.mockResolvedValue([lockedConnection()]);
    mocks.getCodexUsage.mockRejectedValue(new Error("network down"));

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });

  it("ignores providers other than Codex", async () => {
    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("claude", MODEL)).resolves.toBe(false);
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();
  });

  it("retries account selection after clearing the stale lock", async () => {
    const locked = lockedConnection();
    mocks.getProviderConnections
      .mockResolvedValueOnce([locked])            // first selection: all locked
      .mockResolvedValueOnce([locked])            // recovery reads the lock
      .mockResolvedValue([clearedConnection(locked)]); // second selection: unlocked
    mocks.getCodexUsage.mockResolvedValue({ limitReached: false });

    const { getProviderCredentials } = await import("@/sse/services/auth.js");
    const credentials = await getProviderCredentials("codex", null, MODEL);

    expect(credentials).toMatchObject({ connectionId: "codex-1", availableAccountCount: 1 });
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", expect.objectContaining({
      testStatus: "active",
    }), null, locked);
  });
});
