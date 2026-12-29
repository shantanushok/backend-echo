import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import express from "express";
import {
  evictCachedToken,
  extractBearerToken,
  parseSupabaseUser,
  verifySupabaseAccessToken,
  verifySupabaseAccessTokenDetailed,
  type AuthUser,
} from "../src/auth.js";
import { CONFIG } from "../src/config.js";
import { pgSyncDb, type SyncDb, type UserStateRow } from "../src/db.js";
import { createAuthRouter } from "../src/routes/auth.js";
import { createSyncRouter, sanitizeSyncedSettings } from "../src/routes/sync.js";

function makeInMemorySyncDb(): SyncDb {
  const states = new Map<string, UserStateRow>();
  const recaps = new Map<string, Map<string, { endedAt: string; recap: Record<string, unknown> }>>();

  return {
    async getState(userId) {
      return states.get(userId) ?? null;
    },
    async upsertSettings(userId, settings) {
      const prev = states.get(userId);
      const next: UserStateRow = {
        user_id: userId,
        settings_json: { ...(prev?.settings_json ?? {}), ...settings },
        settings_revision: (prev?.settings_revision ?? 0) + 1,
        active_session_json: prev?.active_session_json ?? null,
        active_device_id: prev?.active_device_id ?? null,
        active_call_device_id: prev?.active_call_device_id ?? null,
        revision: prev?.revision ?? 0,
        updated_at: new Date().toISOString(),
      };
      states.set(userId, next);
      return next;
    },
    async upsertSession(input) {
      const prev = states.get(input.userId);
      const currentRev = prev?.revision ?? 0;
      if (currentRev !== input.expectedRevision) {
        return { ok: false, current: prev ?? null };
      }
      const next: UserStateRow = {
        user_id: input.userId,
        settings_json: prev?.settings_json ?? {},
        settings_revision: prev?.settings_revision ?? 0,
        active_session_json: input.activeSession,
        active_device_id: input.activeSession ? input.activeDeviceId : null,
        active_call_device_id: input.activeSession ? input.activeCallDeviceId : null,
        revision: currentRev + 1,
        updated_at: new Date().toISOString(),
      };
      states.set(input.userId, next);
      return { ok: true, state: next };
    },
    async listRecaps(userId, limit) {
      const bucket = recaps.get(userId);
      if (!bucket) return [];
      return [...bucket.values()]
        .sort((a, b) => b.endedAt.localeCompare(a.endedAt))
        .slice(0, limit)
        .map((e) => e.recap);
    },
    async upsertRecaps(userId, items) {
      let bucket = recaps.get(userId);
      if (!bucket) {
        bucket = new Map();
        recaps.set(userId, bucket);
      }
      for (const item of items) {
        bucket.set(item.sessionId, { endedAt: item.endedAtIso, recap: item.recap });
      }
    },
    async clearRecaps(userId) {
      recaps.delete(userId);
    },
  };
}

async function withServer<T>(
  app: express.Express,
  fn: (baseUrl: string) => Promise<T>
): Promise<T> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("Supabase auth and sync routes", () => {
  test("sanitizeSyncedSettings strips device-local fields", () => {
    const cleaned = sanitizeSyncedSettings({
      defaultDurationMinutes: 50,
      languageMode: "hinglish",
      voiceProfile: { source: "bulbul", speakerId: "priya" },
      retainHistory: false,
      protectedAppRequests: [],
      backendBaseUrl: "http://127.0.0.1:8787",
      useLiveBackend: true,
      microphoneEnabled: false,
      onboardingCompleted: true,
      extraJunk: "nope",
    });

    assert.deepEqual(Object.keys(cleaned).sort(), [
      "defaultDurationMinutes",
      "languageMode",
      "protectedAppRequests",
      "retainHistory",
      "voiceProfile",
    ]);
  });

  test("auth and sync return 503 when Supabase is not configured", async () => {
    const app = express();
    app.use(express.json());
    app.use("/api/auth", createAuthRouter({ isConfigured: () => false }));
    app.use(
      "/api/sync",
      createSyncRouter({ db: makeInMemorySyncDb(), isConfigured: () => false })
    );

    await withServer(app, async (base) => {
      const authRes = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "a@b.com", password: "password123" }),
      });
      assert.equal(authRes.status, 503);

      const syncRes = await fetch(`${base}/api/sync/state`);
      assert.equal(syncRes.status, 503);
    });
  });

  test("auth router proxies signup, login, refresh, me, and logout", async () => {
    const fakeUser: AuthUser = { id: "11111111-1111-4111-8111-111111111111", email: "dev@echo.test", displayName: "Dev" };
    let signupConfirmMode = false;

    const app = express();
    app.use(express.json());
    app.use(
      "/api/auth",
      createAuthRouter({
        isConfigured: () => true,
        verifyToken: async (tok) => (tok === "good-token" ? fakeUser : null),
        authFetch: async (path, init) => {
          if (path === "/auth/v1/signup") {
            return new Response(
              JSON.stringify(
                signupConfirmMode
                  ? { user: { id: fakeUser.id, email: fakeUser.email } }
                  : {
                      access_token: "good-token",
                      refresh_token: "ref-1",
                      user: {
                        id: fakeUser.id,
                        email: fakeUser.email,
                        user_metadata: { display_name: "Dev" },
                      },
                    }
              ),
              { status: 200 }
            );
          }
          if (path === "/auth/v1/token?grant_type=password") {
            const body = init.body as { password?: string };
            if (body.password !== "secret123") {
              return new Response(JSON.stringify({ error_description: "Bad credentials" }), { status: 400 });
            }
            return new Response(
              JSON.stringify({
                access_token: "good-token",
                refresh_token: "ref-2",
                user: { id: fakeUser.id, email: fakeUser.email },
              }),
              { status: 200 }
            );
          }
          if (path === "/auth/v1/token?grant_type=refresh_token") {
            return new Response(
              JSON.stringify({
                access_token: "good-token-2",
                refresh_token: "ref-3",
                user: { id: fakeUser.id, email: fakeUser.email },
              }),
              { status: 200 }
            );
          }
          return new Response(null, { status: 204 });
        },
      })
    );

    await withServer(app, async (base) => {
      const signup = await fetch(`${base}/api/auth/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "dev@echo.test", password: "secret123", displayName: "Dev" }),
      });
      assert.equal(signup.status, 201);
      const signupJson = (await signup.json()) as { token: string; user: AuthUser };
      assert.equal(signupJson.token, "good-token");
      assert.equal(signupJson.user.displayName, "Dev");

      signupConfirmMode = true;
      const signupConfirm = await fetch(`${base}/api/auth/signup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "dev@echo.test", password: "secret123" }),
      });
      assert.equal(signupConfirm.status, 202);

      const badLogin = await fetch(`${base}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "dev@echo.test", password: "wrong" }),
      });
      assert.equal(badLogin.status, 401);

      const meNoAuth = await fetch(`${base}/api/auth/me`);
      assert.equal(meNoAuth.status, 401);

      const meOk = await fetch(`${base}/api/auth/me`, {
        headers: { Authorization: "Bearer good-token" },
      });
      assert.equal(meOk.status, 200);
      assert.equal(((await meOk.json()) as { user: AuthUser }).user.email, "dev@echo.test");

      const refresh = await fetch(`${base}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: "ref-2" }),
      });
      assert.equal(refresh.status, 200);

      const logout = await fetch(`${base}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: "Bearer good-token" },
      });
      assert.equal(logout.status, 204);
    });
  });

  test("sync router handles conditional poll, settings strip, 409 call lock, and recaps", async () => {
    const user: AuthUser = { id: "22222222-2222-4222-8222-222222222222", email: "sync@echo.test" };
    const db = makeInMemorySyncDb();
    const app = express();
    app.use(express.json());
    app.use(
      "/api/sync",
      createSyncRouter({
        db,
        isConfigured: () => true,
        verifyToken: async (tok) => (tok === "tok-sync" ? user : null),
      })
    );

    const authHeaders = {
      Authorization: "Bearer tok-sync",
      "Content-Type": "application/json",
    };

    await withServer(app, async (base) => {
      assert.equal((await fetch(`${base}/api/sync/state`)).status, 401);

      const initial = (await (
        await fetch(`${base}/api/sync/state?sinceRev=0`, { headers: authHeaders })
      ).json()) as { unchanged: boolean; revision: number };
      assert.equal(initial.unchanged, true);
      assert.equal(initial.revision, 0);

      // Settings write strips local-only keys and bumps settingsRevision (not session revision).
      const putSettings = await fetch(`${base}/api/sync/settings`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          settings: {
            defaultDurationMinutes: 45,
            backendBaseUrl: "http://evil.local",
            microphoneEnabled: false,
          },
        }),
      });
      assert.equal(putSettings.status, 200);
      const settingsJson = (await putSettings.json()) as {
        revision: number;
        settingsRevision: number;
        settings: Record<string, unknown>;
      };
      assert.equal(settingsJson.revision, 0);
      assert.equal(settingsJson.settingsRevision, 1);
      assert.equal("backendBaseUrl" in settingsJson.settings, false);
      assert.equal("microphoneEnabled" in settingsJson.settings, false);

      // Partial update merges instead of dropping defaultDurationMinutes.
      const mergeSettings = await fetch(`${base}/api/sync/settings`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          settings: { languageMode: "hinglish" },
        }),
      });
      assert.equal(mergeSettings.status, 200);
      const mergedJson = (await mergeSettings.json()) as {
        revision: number;
        settingsRevision: number;
        settings: Record<string, unknown>;
      };
      assert.equal(mergedJson.revision, 0);
      assert.equal(mergedJson.settingsRevision, 2);
      assert.equal(mergedJson.settings.defaultDurationMinutes, 45);
      assert.equal(mergedJson.settings.languageMode, "hinglish");

      // Conditional poll detects settingsRevision bump even when session revision is unchanged.
      const staleSettingsPoll = (await (
        await fetch(`${base}/api/sync/state?sinceRev=0&sinceSettingsRev=1`, {
          headers: authHeaders,
        })
      ).json()) as { unchanged?: boolean; settingsRevision: number };
      assert.equal(staleSettingsPoll.unchanged, undefined);
      assert.equal(staleSettingsPoll.settingsRevision, 2);

      // Device win-1 starts session at rev 0 -> rev 1.
      const startSession = await fetch(`${base}/api/sync/session`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          expectedRevision: 0,
          activeSession: { sessionId: "s1", state: "watching" },
          activeDeviceId: "win-1",
          activeCallDeviceId: null,
        }),
      });
      assert.equal(startSession.status, 200);
      assert.equal(((await startSession.json()) as { revision: number }).revision, 1);

      // Android claims culprit call lock (rev 1 -> rev 2).
      const claimCall = await fetch(`${base}/api/sync/session`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          expectedRevision: 1,
          activeSession: { sessionId: "s1", state: "ringing" },
          activeDeviceId: "win-1",
          activeCallDeviceId: "and-2",
        }),
      });
      assert.equal(claimCall.status, 200);

      // Windows tries stale claim at expectedRevision=1 -> 409 with Android's lock.
      const staleClaim = await fetch(`${base}/api/sync/session`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          expectedRevision: 1,
          activeSession: { sessionId: "s1", state: "ringing" },
          activeDeviceId: "win-1",
          activeCallDeviceId: "win-1",
        }),
      });
      assert.equal(staleClaim.status, 409);
      const conflictJson = (await staleClaim.json()) as {
        revision: number;
        activeCallDeviceId: string;
      };
      assert.equal(conflictJson.revision, 2);
      assert.equal(conflictJson.activeCallDeviceId, "and-2");

      // Clearing active session clears device + call lock fields automatically.
      const endSession = await fetch(`${base}/api/sync/session`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          expectedRevision: 2,
          activeSession: null,
          activeDeviceId: "win-1",
          activeCallDeviceId: "and-2",
        }),
      });
      assert.equal(endSession.status, 200);
      const ended = (await endSession.json()) as {
        activeSession: unknown;
        activeDeviceId: string | null;
        activeCallDeviceId: string | null;
      };
      assert.equal(ended.activeSession, null);
      assert.equal(ended.activeDeviceId, null);
      assert.equal(ended.activeCallDeviceId, null);

      // Batch import + dedupe + list + clear recaps.
      const postRecaps = await fetch(`${base}/api/sync/recaps`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          recaps: [
            { sessionId: "s1", endedAt: "2026-12-29T08:00:00.000Z", taskDescription: "A" },
            { sessionId: "s2", endedAt: "2026-12-29T09:00:00.000Z", taskDescription: "B" },
          ],
        }),
      });
      assert.equal(postRecaps.status, 201);

      const listJson = (await (
        await fetch(`${base}/api/sync/recaps?limit=10`, { headers: authHeaders })
      ).json()) as { recaps: Array<{ sessionId: string }> };
      assert.deepEqual(
        listJson.recaps.map((r) => r.sessionId),
        ["s2", "s1"]
      );

      assert.equal(
        (await fetch(`${base}/api/sync/recaps`, { method: "DELETE", headers: authHeaders })).status,
        204
      );
      const afterClear = (await (
        await fetch(`${base}/api/sync/recaps`, { headers: authHeaders })
      ).json()) as { recaps: unknown[] };
      assert.equal(afterClear.recaps.length, 0);
    });
  });

  test("auth helpers handle case-insensitive Bearer, blank display_name, JWT exp, and logout tombstone race", async () => {
    assert.equal(
      extractBearerToken({ headers: { authorization: "bEaReR  tok-abc " } } as express.Request),
      "tok-abc"
    );
    assert.deepEqual(
      parseSupabaseUser({
        id: "u1",
        email: "u1@echo.test",
        user_metadata: { display_name: "   ", name: "Fallback Name" },
      }),
      { id: "u1", email: "u1@echo.test", displayName: "Fallback Name" }
    );

    const makeJwt = (expSec: number) => {
      const hdr = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
      const pay = Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url");
      return `${hdr}.${pay}.sig`;
    };
    const prevUrl = CONFIG.supabaseUrl;
    const prevKey = CONFIG.supabaseAnonKey;
    const prevFetch = globalThis.fetch;
    let resolveFetch!: (res: Response) => void;
    let fetchCalls = 0;

    CONFIG.supabaseUrl = "https://supabase.test";
    CONFIG.supabaseAnonKey = "anon-test";
    try {
      // Already-expired JWT is rejected without hitting upstream.
      globalThis.fetch = async () => {
        fetchCalls++;
        return new Response("{}", { status: 200 });
      };
      const expired = makeJwt(Math.floor(Date.now() / 1000) - 10);
      assert.equal(await verifySupabaseAccessToken(expired), null);
      assert.equal(fetchCalls, 0);

      // Logout arriving while GET /auth/v1/user is in flight prevents re-caching.
      const valid = makeJwt(Math.floor(Date.now() / 1000) + 60);
      globalThis.fetch = () =>
        new Promise<Response>((r) => {
          resolveFetch = r;
        });
      const pending = verifySupabaseAccessToken(valid);
      evictCachedToken(valid);
      resolveFetch(
        new Response(JSON.stringify({ id: "u2", email: "u2@echo.test" }), { status: 200 })
      );
      assert.equal(await pending, null);
      let postEvictCalls = 0;
      globalThis.fetch = async () => {
        postEvictCalls++;
        return new Response(JSON.stringify({ id: "u2", email: "u2@echo.test" }), { status: 200 });
      };
      assert.equal(await verifySupabaseAccessToken(valid), null);
      assert.equal(postEvictCalls, 0);
    } finally {
      CONFIG.supabaseUrl = prevUrl;
      CONFIG.supabaseAnonKey = prevKey;
      globalThis.fetch = prevFetch;
    }
  });

  test("sync validation rejects bad revision, missing activeDeviceId, invalid endedAt, and normalizes empty settings & duplicate count", async () => {
    const user: AuthUser = { id: "33333333-3333-4333-8333-333333333333", email: "val@echo.test" };
    const db = makeInMemorySyncDb();
    const app = express();
    app.use(express.json());
    app.use(
      "/api/sync",
      createSyncRouter({
        db,
        isConfigured: () => true,
        verifyToken: async (tok) => (tok === "tok-val" ? user : null),
      })
    );
    const headers = { Authorization: "Bearer tok-val", "Content-Type": "application/json" };

    await withServer(app, async (base) => {
      const emptySettings = await fetch(`${base}/api/sync/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ settings: { backendBaseUrl: "http://local-only" } }),
      });
      assert.equal(emptySettings.status, 400);

      const bigRev = await fetch(`${base}/api/sync/session`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          expectedRevision: 2_147_483_648,
          activeSession: null,
        }),
      });
      assert.equal(bigRev.status, 400);

      const missingDevice = await fetch(`${base}/api/sync/session`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          expectedRevision: 1,
          activeSession: { sessionId: "s1" },
          activeDeviceId: null,
        }),
      });
      assert.equal(missingDevice.status, 400);

      for (const badDate of ["2099-01-01T00:00:00.000Z", "2026-02-31T00:00:00.000Z", "not-a-date"]) {
        const res = await fetch(`${base}/api/sync/recaps`, {
          method: "POST",
          headers,
          body: JSON.stringify({ recap: { sessionId: "bad", endedAt: badDate } }),
        });
        assert.equal(res.status, 400);
      }

      const dup = await fetch(`${base}/api/sync/recaps`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          recaps: [
            { sessionId: "dup-1", endedAt: "2026-12-29T08:00:00.000Z", taskDescription: "A" },
            { sessionId: "dup-1", endedAt: "2026-12-29T08:05:00.000Z", taskDescription: "B" },
          ],
        }),
      });
      assert.equal(dup.status, 201);
      assert.equal(((await dup.json()) as { count: number }).count, 1);
    });
  });

  test("index.ts applies case-insensitive CORS and ECHO_API_TOKEN bypass rules", async () => {
    const port = 18895;
    const url = `http://127.0.0.1:${port}`;
    const proc = spawn(
      process.execPath,
      [resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs"), resolve(process.cwd(), "src/index.ts")],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          HOST: "127.0.0.1",
          PORT: String(port),
          ECHO_API_TOKEN: "secret-case-token",
          EXTENSION_ORIGIN: "",
          DATABASE_URL: "",
          SUPABASE_URL: "",
          SUPABASE_ANON_KEY: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    try {
      for (let i = 0; i < 40; i++) {
        try {
          if ((await fetch(`${url}/api/health`)).ok) break;
        } catch {
          // Wait for startup.
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const mixedVoice = await fetch(`${url}/api/Voice/abc123`, {
        method: "DELETE",
        headers: { Origin: "http://localhost" },
      });
      assert.equal(mixedVoice.status, 403);

      const authOrigin = await fetch(`${url}/api/auth/login`, {
        method: "POST",
        headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(authOrigin.status, 403);

      const extAuthPreflight = await fetch(`${url}/api/auth/login`, {
        method: "OPTIONS",
        headers: { Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      });
      assert.equal(extAuthPreflight.status, 204);

      const extSyncPreflight = await fetch(`${url}/api/sync/state`, {
        method: "OPTIONS",
        headers: { Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      });
      assert.equal(extSyncPreflight.status, 204);

      // Case-insensitive /api/Auth and /api/Sync bypass ECHO_API_TOKEN (503 when unconfigured, not 401).
      const mixedAuth = await fetch(`${url}/api/Auth/login`, { method: "POST" });
      assert.notEqual(mixedAuth.status, 401);
      const mixedSync = await fetch(`${url}/api/Sync/state`);
      assert.notEqual(mixedSync.status, 401);
    } finally {
      proc.kill();
    }
  });

  test("auth logout uses scope=local, refresh maps 429/5xx cleanly, and verifier preserves cache on 5xx", async () => {
    const calledPaths: string[] = [];
    let refreshMode: "429" | "500" | "malformed" = "429";
    const app = express();
    app.use(express.json());
    app.use(
      "/api/auth",
      createAuthRouter({
        isConfigured: () => true,
        authFetch: async (path) => {
          calledPaths.push(path);
          if (path.startsWith("/auth/v1/logout")) return new Response(null, { status: 204 });
          if (refreshMode === "429") {
            return new Response(JSON.stringify({ error: "rate limited" }), { status: 429 });
          }
          if (refreshMode === "500") {
            return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
          }
          return new Response(JSON.stringify({ access_token: null }), { status: 200 });
        },
      })
    );

    await withServer(app, async (base) => {
      const r429 = await fetch(`${base}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: "rt" }),
      });
      assert.equal(r429.status, 429);

      refreshMode = "500";
      const r500 = await fetch(`${base}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: "rt" }),
      });
      assert.equal(r500.status, 502);

      refreshMode = "malformed";
      const rBad = await fetch(`${base}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: "rt" }),
      });
      assert.equal(rBad.status, 502);

      const logout = await fetch(`${base}/api/auth/logout`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-local-logout" },
      });
      assert.equal(logout.status, 204);
      assert.equal(calledPaths.includes("/auth/v1/logout?scope=local"), true);
    });

    const prevUrl = CONFIG.supabaseUrl;
    const prevKey = CONFIG.supabaseAnonKey;
    const prevFetch = globalThis.fetch;
    CONFIG.supabaseUrl = "https://supabase.test";
    CONFIG.supabaseAnonKey = "anon-test";
    try {
      globalThis.fetch = async () => new Response("server down", { status: 503 });
      assert.deepEqual(await verifySupabaseAccessTokenDetailed("tok-503"), {
        status: "unavailable",
      });
      globalThis.fetch = async () => new Response("bad token", { status: 401 });
      assert.deepEqual(await verifySupabaseAccessTokenDetailed("tok-401"), {
        status: "invalid",
      });
    } finally {
      CONFIG.supabaseUrl = prevUrl;
      CONFIG.supabaseAnonKey = prevKey;
      globalThis.fetch = prevFetch;
    }
    assert.equal(typeof pgSyncDb.upsertSettings, "function");
  });
});
