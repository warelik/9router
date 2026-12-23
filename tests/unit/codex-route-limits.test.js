import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { CodexExecutor } from "../../open-sse/executors/codex.js";

vi.mock("../../open-sse/index.js", () => ({}));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: vi.fn(async () => { throw new Error("unexpected fixture fetch"); }),
}));

let db, auth, dir;
let seq = 0;
const model = "gpt-5.5";
const lock = `modelLock_${model}`;
const globalLock = "modelLock___all";
const marker = `codexRouteUntil:${lock}`;
const date = ms => new Date(ms).toISOString();
const routeError = "route_rate_limit_exceeded";

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-route-limits-"));
  vi.stubEnv("DATA_DIR", dir);
  const { getAdapter } = await import("../../src/lib/db/driver.js");
  await getAdapter();
  db = await import("../../src/lib/db/repos/connectionsRepo.js");
  auth = await import("../../src/sse/services/auth.js");
});
beforeEach(async () => {
  await db.deleteProviderConnectionsByProvider("codex");
});
afterAll(() => {
  globalThis._dbAdapter?.instance?.close();
  delete globalThis._dbAdapter;
  vi.unstubAllEnvs();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function seed(options = {}) {
  const id = ++seq;
  return db.createProviderConnection({
    provider: "codex", authType: "oauth", email: `fixture-${id}@example.test`,
    accessToken: `fixture-${id}`, providerSpecificData: { chatgptAccountId: `fixture-${id}` },
    ...options,
  });
}

it("keeps Codex route type and chooses the later valid reset", () => {
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const executor = new CodexExecutor();
  const parse = (header, error) => executor.parseError(
    new Response(null, { status: 429, headers: { "Retry-After": header } }),
    typeof error === "string" ? error : JSON.stringify({ error }),
  );
  try {
    expect(parse("7200", { code: routeError, message: "Try later", resets_in_seconds: 2400 })).toMatchObject({
      resetsAtMs: now + 7_200_000, message: expect.stringContaining(routeError),
    });
    expect(parse(new Date(now + 120_000).toUTCString(), { type: "usage_limit_reached", resets_at: now / 1000 + 3600 }).resetsAtMs).toBe(now + 3_600_000);
    expect(parse("120", "<invalid body>").resetsAtMs).toBe(now + 120_000);
    expect(parse(new Date(now + 180_000).toUTCString(), "{").resetsAtMs).toBe(now + 180_000);
    for (const bad of ["-1", "1.2", "tomorrow", "99999999999999999999", "Mon, 30 Feb 2099 01:00:00 GMT", new Date(now - 1_000).toUTCString()]) {
      expect(parse(bad, { type: routeError, resets_in_seconds: 1e30 }).resetsAtMs).toBeFalsy();
    }
  } finally {
    clock.mockRestore();
  }
});

it("does not clear a newer rejection in stale success or shorten it with a later short 429", async () => {
  const conn = await seed({ testStatus: "unavailable" });
  const snapshot = await db.updateProviderConnection(conn.id, { [lock]: date(Date.now() - 1000) });
  const until = Math.floor(Date.now() / 1000) * 1000 + 3_600_000;
  await auth.markAccountUnavailable(conn.id, 429, routeError, "codex", model, until);
  await auth.clearAccountError(conn.id, snapshot, model);
  expect(Date.parse((await db.getProviderConnectionById(conn.id))[lock])).toBeCloseTo(until, -1);
  await Promise.all([
    auth.markAccountUnavailable(conn.id, 429, "usage_limit_reached", "codex", model, Date.now() + 2000),
    auth.markAccountUnavailable(conn.id, 429, "usage_limit_reached", "codex", "gpt-other", Date.now() + 5000),
  ]);
  const saved = await db.getProviderConnectionById(conn.id);
  expect(saved).toMatchObject({ [lock]: expect.any(String), [marker]: expect.any(String), errorCode: 429 });
  expect(Date.parse(saved[lock])).toBeCloseTo(until, -1);
  expect(await auth.releaseRateLimitFromUsage(conn.id, { quotas: {}, limitReached: false }, Date.now())).toBe(false);
});

it("reports the earliest eligible account's effective model/global deadline, not an unrelated lock", async () => {
  const now = Date.now();
  const first = await seed();
  const second = await seed();
  const disabled = await seed({ providerSpecificData: { chatgptAccountId: "disabled-model", enabledModels: ["other"] } });
  await db.updateProviderConnection(first.id, {
    [lock]: date(now - 1000), [globalLock]: date(now + 15_000), modelLock_other: date(now + 1000),
    errorCode: 503, lastError: "first",
  });
  await db.updateProviderConnection(second.id, { [lock]: date(now + 8000), errorCode: 429, lastError: "second" });
  await db.updateProviderConnection(disabled.id, { [lock]: date(now + 100), errorCode: 429 });
  expect(await auth.getProviderCredentials("codex", new Set([second.id]), model)).toMatchObject({
    allRateLimited: true, retryAfter: date(now + 8000), lastError: "second", lastErrorCode: 429,
  });
  await db.updateProviderConnection(first.id, { isActive: false });
  await db.updateProviderConnection(second.id, { isActive: false });
  expect(await auth.getProviderCredentials("codex", null, model)).toBeNull();
});

it("keeps a legacy route lock through a newer billing error, then recovers real quota when no route lock applies", async () => {
  const conn = await seed();
  const now = Date.now();
  await db.updateProviderConnection(conn.id, { [lock]: date(now + 30_000), lastError: routeError, errorCode: 429 });
  await auth.markAccountUnavailable(conn.id, 429, "usage_limit_reached", "codex", "other", now + 60_000);
  expect(await auth.releaseRateLimitFromUsage(conn.id, { quotas: {}, limitReached: false }, Date.now())).toBe(false);
  const saved = await db.getProviderConnectionById(conn.id);
  expect(saved[marker]).toBe(date(now + 30_000));
  await db.updateProviderConnection(conn.id, { [lock]: date(now - 1000) });
  expect(await auth.releaseRateLimitFromUsage(conn.id, { quotas: {}, limitReached: null }, Date.now())).toBe(false);
  expect(await auth.releaseRateLimitFromUsage(conn.id, { quotas: {}, limitReached: false }, Date.now())).toBe(true);
  expect(await db.getProviderConnectionById(conn.id)).toMatchObject({ testStatus: "active", errorCode: null, modelLock_other: null });
});

it("keeps each model's status when another model is rejected and prefers a waitable account to a permanent lock", async () => {
  const now = Date.now();
  const waitable = await seed();
  const permanent = await seed();
  await auth.markAccountUnavailable(waitable.id, 429, "usage_limit_reached", "codex", model, now + 60_000);
  await auth.markAccountUnavailable(waitable.id, 401, "unauthorized", "codex", "other", now + 8000);
  await auth.markAccountUnavailable(permanent.id, 401, "unauthorized", "codex", model, now + 9000);
  expect(await auth.getProviderCredentials("codex", null, model)).toMatchObject({
    allRateLimited: true, retryAfter: date(now + 60_000), lastErrorCode: 429, lastError: null,
  });
});

it("does not release mixed live 401 and 429 locks or shorten a 429 with a different status", async () => {
  const conn = await seed();
  const now = Date.now();
  await auth.markAccountUnavailable(conn.id, 429, "usage_limit_reached", "codex", model, now + 60_000);
  await auth.markAccountUnavailable(conn.id, 503, "unavailable", "codex", model, now + 5000);
  expect(await db.getProviderConnectionById(conn.id)).toMatchObject({
    [lock]: date(now + 60_000), [`codexLockStatus:${lock}`]: 429,
  });
  await auth.markAccountUnavailable(conn.id, 401, "unauthorized", "codex", "other", now + 8000);
  await auth.markAccountUnavailable(conn.id, 429, "usage_limit_reached", "codex", model, now + 60_000);
  const usage = { quotas: {}, limitReached: false };
  expect(await auth.releaseRateLimitFromUsage(conn.id, usage, Date.now())).toBe(false);
  expect(await db.getProviderConnectionById(conn.id)).toMatchObject({
    [lock]: date(now + 60_000), modelLock_other: date(now + 8000), errorCode: 429,
  });
  await db.updateProviderConnection(conn.id, { modelLock_other: date(now - 1000) });
  expect(await auth.releaseRateLimitFromUsage(conn.id, usage, Date.now())).toBe(true);
  expect(await db.getProviderConnectionById(conn.id)).toMatchObject({ [lock]: null, errorCode: null });
});

it("recovers a preserved 429 usage-limit lock even after a concurrent late 503 overwrote errorCode", async () => {
  const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
  const { recoverCodexRateLimitLocks } = await import("../../src/sse/services/codexQuotaRecovery.js");
  const conn = await seed();
  const now = Date.now();
  await auth.markAccountUnavailable(conn.id, 429, "usage_limit_reached", "codex", model, now + 60_000);
  await auth.markAccountUnavailable(conn.id, 503, "unavailable", "codex", model, now + 5000);
  expect((await db.getProviderConnectionById(conn.id)).errorCode).toBe(503);

  proxyAwareFetch.mockReset();
  proxyAwareFetch.mockResolvedValueOnce(Response.json({
    plan_type: "pro",
    rate_limit: { limit_reached: false },
  }));
  await expect(recoverCodexRateLimitLocks("codex", model)).resolves.toBe(true);
  expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  expect(await db.getProviderConnectionById(conn.id)).toMatchObject({ testStatus: "active", [lock]: null });
});

it("bounds synchronous Codex quota probes by deadlineAt and client signal", async () => {
  const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
  const { recoverCodexRateLimitLocks } = await import("../../src/sse/services/codexQuotaRecovery.js");
  const conn = await seed();
  await auth.markAccountUnavailable(conn.id, 429, "usage_limit_reached", "codex", model, Date.now() + 60_000);

  let observedSignal = null;
  proxyAwareFetch.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
    observedSignal = options?.signal || null;
    observedSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));

  const started = Date.now();
  const recovered = await recoverCodexRateLimitLocks("codex", model, { deadlineAt: started + 80 });
  expect(recovered).toBe(false);
  expect(observedSignal?.aborted).toBe(true);
  expect(Date.now() - started).toBeLessThan(1500);

  // Already-aborted signal skips probing before hitting fetch
  proxyAwareFetch.mockClear();
  const ctrl = new AbortController();
  ctrl.abort("cancelled");
  await expect(recoverCodexRateLimitLocks("codex", model, { signal: ctrl.signal })).resolves.toBe(false);
  expect(proxyAwareFetch).not.toHaveBeenCalled();
});
