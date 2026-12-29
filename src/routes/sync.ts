import { Router } from "express";
import { z } from "zod";
import {
  createRequireAuth,
  verifySupabaseAccessToken,
  type AuthedRequest,
  type TokenVerifier,
} from "../auth.js";
import { isSupabaseConfigured } from "../config.js";
import { pgSyncDb, type SyncDb, type UserStateRow } from "../db.js";

const MAX_JSON_PAYLOAD_BYTES = 64 * 1024;
const MAX_RECAPS_BATCH = 50;

const deviceIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._:-]+$/, "Invalid device ID format");

const settingsPutSchema = z.object({
  settings: z.record(z.string(), z.unknown()),
});

const sessionPutSchema = z
  .object({
    expectedRevision: z.number().int().min(0).max(2_147_483_647),
    activeSession: z.record(z.string(), z.unknown()).nullable(),
    activeDeviceId: deviceIdSchema.nullish(),
    activeCallDeviceId: deviceIdSchema.nullish(),
  })
  .superRefine((data, ctx) => {
    if (data.activeSession !== null && !data.activeDeviceId) {
      ctx.addIssue({
        code: "custom",
        path: ["activeDeviceId"],
        message: "activeDeviceId is required when activeSession is non-null",
      });
    }
  });

const ISO_DATE_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

function parseStrictEndedAt(raw: string | undefined): string | null {
  if (!raw) return new Date().toISOString();
  if (!ISO_DATE_PATTERN.test(raw)) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (date.toISOString().slice(0, 10) !== raw.slice(0, 10) && raw.endsWith("Z")) {
    return null;
  }
  if (ms > Date.now() + MAX_FUTURE_SKEW_MS || ms < Date.UTC(2020, 0, 1)) {
    return null;
  }
  return date.toISOString();
}

const recapObjectSchema = z
  .object({
    sessionId: z.string().trim().min(1).max(160),
    endedAt: z.string().trim().min(1).max(64).optional(),
  })
  .passthrough();

const recapPostSchema = z.union([
  z.object({ recap: recapObjectSchema }),
  z.object({ recaps: z.array(recapObjectSchema).min(1).max(MAX_RECAPS_BATCH) }),
]);

// Explicitly strip device-local fields so one device never overwrites another's
// backend URL, live/mock toggle, microphone switch, or onboarding flag.
const ALLOWED_SYNCED_SETTINGS_KEYS = [
  "defaultDurationMinutes",
  "languageMode",
  "voiceProfile",
  "retainHistory",
  "protectedAppRequests",
] as const;

export function sanitizeSyncedSettings(
  raw: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ALLOWED_SYNCED_SETTINGS_KEYS) {
    if (key in raw) {
      out[key] = raw[key];
    }
  }
  return out;
}

function serializeState(row: UserStateRow | null) {
  const serverNow = new Date().toISOString();
  if (!row) {
    return {
      revision: 0,
      settingsRevision: 0,
      settings: null,
      activeSession: null,
      activeDeviceId: null,
      activeCallDeviceId: null,
      serverNow,
    };
  }
  return {
    revision: row.revision,
    settingsRevision: row.settings_revision ?? 0,
    settings:
      Object.keys(row.settings_json ?? {}).length > 0
        ? row.settings_json
        : null,
    activeSession: row.active_session_json ?? null,
    activeDeviceId: row.active_device_id ?? null,
    activeCallDeviceId: row.active_call_device_id ?? null,
    updatedAt: row.updated_at,
    serverNow,
  };
}

function exceedsSizeLimit(value: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_JSON_PAYLOAD_BYTES;
}

export function createSyncRouter(options?: {
  db?: SyncDb;
  verifyToken?: TokenVerifier;
  isConfigured?: () => boolean;
}): Router {
  const router = Router();
  const db = options?.db ?? pgSyncDb;
  const verifyToken = options?.verifyToken ?? verifySupabaseAccessToken;
  const isConfigured = options?.isConfigured ?? isSupabaseConfigured;
  const requireAuth = createRequireAuth(verifyToken);

  router.use((_req, res, next) => {
    if (!isConfigured()) {
      res.status(503).json({
        error: "Sync database is not configured on this server yet",
        code: "SYNC_UNAVAILABLE",
      });
      return;
    }
    next();
  });

  router.use(requireAuth);

  router.get("/state", async (req, res) => {
    const userId = (req as AuthedRequest).authUser!.id;
    const rawSince = req.query.sinceRev;
    const sinceRev =
      typeof rawSince === "string" && /^\d+$/.test(rawSince)
        ? Number(rawSince)
        : null;
    const rawSinceSettings = req.query.sinceSettingsRev;
    const sinceSettingsRev =
      typeof rawSinceSettings === "string" && /^\d+$/.test(rawSinceSettings)
        ? Number(rawSinceSettings)
        : null;

    try {
      const row = await db.getState(userId);
      const currentRev = row?.revision ?? 0;
      const currentSettingsRev = row?.settings_revision ?? 0;
      if (
        sinceRev !== null &&
        sinceRev === currentRev &&
        (sinceSettingsRev === null || sinceSettingsRev === currentSettingsRev)
      ) {
        res.status(200).json({
          unchanged: true,
          revision: currentRev,
          settingsRevision: currentSettingsRev,
          serverNow: new Date().toISOString(),
        });
        return;
      }
      res.status(200).json(serializeState(row));
    } catch {
      res.status(503).json({ error: "Could not load synced state" });
    }
  });

  router.put("/settings", async (req, res) => {
    const parsed = settingsPutSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid settings payload" });
      return;
    }
    const sanitized = sanitizeSyncedSettings(parsed.data.settings);
    if (Object.keys(sanitized).length === 0) {
      res.status(400).json({ error: "No syncable settings fields provided" });
      return;
    }
    if (exceedsSizeLimit(sanitized)) {
      res.status(413).json({ error: "Settings payload is too large" });
      return;
    }

    try {
      const userId = (req as AuthedRequest).authUser!.id;
      const row = await db.upsertSettings(userId, sanitized);
      res.status(200).json({
        revision: row.revision,
        settingsRevision: row.settings_revision ?? 0,
        settings:
          Object.keys(row.settings_json ?? {}).length > 0
            ? row.settings_json
            : null,
        serverNow: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({ error: "Could not save synced settings" });
    }
  });

  router.put("/session", async (req, res) => {
    const parsed = sessionPutSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid session payload",
      });
      return;
    }
    if (
      parsed.data.activeSession !== null &&
      exceedsSizeLimit(parsed.data.activeSession)
    ) {
      res.status(413).json({ error: "Active session payload is too large" });
      return;
    }

    try {
      const userId = (req as AuthedRequest).authUser!.id;
      const result = await db.upsertSession({
        userId,
        expectedRevision: parsed.data.expectedRevision,
        activeSession: parsed.data.activeSession,
        activeDeviceId: parsed.data.activeSession
          ? (parsed.data.activeDeviceId ?? null)
          : null,
        activeCallDeviceId: parsed.data.activeSession
          ? (parsed.data.activeCallDeviceId ?? null)
          : null,
      });

      if (!result.ok) {
        res.status(409).json({
          error: "Sync revision conflict",
          ...serializeState(result.current),
        });
        return;
      }

      res.status(200).json(serializeState(result.state));
    } catch {
      res.status(503).json({ error: "Could not update synced session" });
    }
  });

  router.get("/recaps", async (req, res) => {
    const rawLimit =
      typeof req.query.limit === "string" ? Number(req.query.limit) : 50;
    const limit = Number.isInteger(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 100)
      : 50;

    try {
      const userId = (req as AuthedRequest).authUser!.id;
      const recaps = await db.listRecaps(userId, limit);
      res.status(200).json({ recaps });
    } catch {
      res.status(503).json({ error: "Could not load synced recaps" });
    }
  });

  router.post("/recaps", async (req, res) => {
    const parsed = recapPostSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid recap payload",
      });
      return;
    }
    const rawList =
      "recaps" in parsed.data ? parsed.data.recaps : [parsed.data.recap];
    if (exceedsSizeLimit(rawList)) {
      res.status(413).json({ error: "Recaps payload is too large" });
      return;
    }

    const deduped = new Map<string, (typeof rawList)[number]>();
    for (const recap of rawList) {
      deduped.set(recap.sessionId, recap);
    }
    const items: Array<{
      sessionId: string;
      endedAtIso: string;
      recap: Record<string, unknown>;
    }> = [];
    for (const recap of deduped.values()) {
      const endedAtIso = parseStrictEndedAt(recap.endedAt);
      if (!endedAtIso) {
        res.status(400).json({ error: "Invalid endedAt timestamp on recap" });
        return;
      }
      items.push({
        sessionId: recap.sessionId,
        endedAtIso,
        recap: recap as Record<string, unknown>,
      });
    }

    try {
      const userId = (req as AuthedRequest).authUser!.id;
      await db.upsertRecaps(userId, items);
      res.status(201).json({ ok: true, count: items.length });
    } catch {
      res.status(503).json({ error: "Could not save synced recaps" });
    }
  });

  router.delete("/recaps", async (req, res) => {
    try {
      const userId = (req as AuthedRequest).authUser!.id;
      await db.clearRecaps(userId);
      res.status(204).send();
    } catch {
      res.status(503).json({ error: "Could not clear synced recaps" });
    }
  });

  return router;
}

export const syncRouter = createSyncRouter();
