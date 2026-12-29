import { Pool, type QueryResultRow } from "pg";
import { CONFIG } from "./config.js";

export type UserStateRow = {
  user_id: string;
  settings_json: Record<string, unknown>;
  settings_revision?: number;
  active_session_json: Record<string, unknown> | null;
  active_device_id: string | null;
  active_call_device_id: string | null;
  revision: number;
  updated_at: string;
};

export type UpsertSessionInput = {
  userId: string;
  expectedRevision: number;
  activeSession: Record<string, unknown> | null;
  activeDeviceId: string | null;
  activeCallDeviceId: string | null;
};

export type UpsertSessionResult =
  | { ok: true; state: UserStateRow }
  | { ok: false; current: UserStateRow | null };

export interface SyncDb {
  getState(userId: string): Promise<UserStateRow | null>;
  upsertSettings(
    userId: string,
    settings: Record<string, unknown>
  ): Promise<UserStateRow>;
  upsertSession(input: UpsertSessionInput): Promise<UpsertSessionResult>;
  listRecaps(userId: string, limit: number): Promise<Record<string, unknown>[]>;
  upsertRecaps(
    userId: string,
    items: Array<{
      sessionId: string;
      endedAtIso: string;
      recap: Record<string, unknown>;
    }>
  ): Promise<void>;
  clearRecaps(userId: string): Promise<void>;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_state (
  user_id UUID PRIMARY KEY,
  settings_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  settings_revision INTEGER NOT NULL DEFAULT 0,
  active_session_json JSONB,
  active_device_id TEXT,
  active_call_device_id TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE user_state
  ADD COLUMN IF NOT EXISTS settings_revision INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS session_recaps (
  user_id UUID NOT NULL,
  session_id TEXT NOT NULL,
  ended_at TIMESTAMPTZ NOT NULL,
  recap_json JSONB NOT NULL,
  PRIMARY KEY (user_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_session_recaps_user_ended
  ON session_recaps (user_id, ended_at DESC);

ALTER TABLE user_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE session_recaps ENABLE ROW LEVEL SECURITY;
`;

let pool: Pool | null = null;
let schemaReadyPromise: Promise<void> | null = null;

function isLoopbackDatabaseUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

export function getPool(): Pool | null {
  if (!CONFIG.databaseUrl) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: CONFIG.databaseUrl,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: CONFIG.timeouts.supabase,
      query_timeout: CONFIG.timeouts.supabase,
      statement_timeout: CONFIG.timeouts.supabase,
      ssl: isLoopbackDatabaseUrl(CONFIG.databaseUrl)
        ? false
        : {
            rejectUnauthorized: true,
            ...(CONFIG.databaseSslCa
              ? { ca: CONFIG.databaseSslCa.replace(/\\n/g, "\n") }
              : {}),
          },
    });
    pool.on("error", (err) => {
      console.warn(`[echo-db] pool error: ${err.message}`);
    });
  }
  return pool;
}

export async function ensureSchema(): Promise<void> {
  const activePool = getPool();
  if (!activePool) return;
  if (!schemaReadyPromise) {
    schemaReadyPromise = activePool
      .query(SCHEMA_SQL)
      .then(() => {
        console.info("[echo-db] schema ready");
      })
      .catch((err) => {
        schemaReadyPromise = null;
        throw err;
      });
  }
  await schemaReadyPromise;
}

async function query<T extends QueryResultRow>(
  sql: string,
  params: unknown[]
): Promise<T[]> {
  const activePool = getPool();
  if (!activePool) {
    throw new Error("DATABASE_URL is not configured");
  }
  await ensureSchema();
  const res = await activePool.query<T>(sql, params);
  return res.rows;
}

function normalizeStateRow(row: UserStateRow): UserStateRow {
  const rawUpdated: unknown = row.updated_at;
  return {
    ...row,
    updated_at:
      rawUpdated instanceof Date ? rawUpdated.toISOString() : String(rawUpdated),
  };
}

const USER_STATE_COLUMNS = `user_id, settings_json, settings_revision, active_session_json, active_device_id, active_call_device_id, revision, updated_at`;

export const pgSyncDb: SyncDb = {
  async getState(userId) {
    const rows = await query<UserStateRow>(
      `SELECT ${USER_STATE_COLUMNS}
       FROM user_state WHERE user_id = $1`,
      [userId]
    );
    return rows[0] ? normalizeStateRow(rows[0]) : null;
  },

  async upsertSettings(userId, settings) {
    const rows = await query<UserStateRow>(
      `INSERT INTO user_state (user_id, settings_json, settings_revision, revision, updated_at)
       VALUES ($1, $2::jsonb, 1, 0, NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         settings_json = user_state.settings_json || EXCLUDED.settings_json,
         settings_revision = user_state.settings_revision + 1,
         updated_at = NOW()
       RETURNING ${USER_STATE_COLUMNS}`,
      [userId, JSON.stringify(settings)]
    );
    return normalizeStateRow(rows[0]!);
  },

  async upsertSession(input) {
    if (input.expectedRevision === 0) {
      const inserted = await query<UserStateRow>(
        `INSERT INTO user_state (
           user_id, active_session_json, active_device_id,
           active_call_device_id, revision, updated_at
         )
         VALUES ($1, $2::jsonb, $3, $4, 1, NOW())
         ON CONFLICT (user_id) DO NOTHING
         RETURNING ${USER_STATE_COLUMNS}`,
        [
          input.userId,
          input.activeSession ? JSON.stringify(input.activeSession) : null,
          input.activeSession ? input.activeDeviceId : null,
          input.activeSession ? input.activeCallDeviceId : null,
        ]
      );
      if (inserted[0]) {
        return { ok: true, state: normalizeStateRow(inserted[0]) };
      }
      // Row already exists with revision >= 1 -> handle as conflict or matching update below.
      const existing = await this.getState(input.userId);
      if (existing && existing.revision === 0) {
        const updated = await query<UserStateRow>(
          `UPDATE user_state
           SET active_session_json = $2::jsonb,
               active_device_id = $3,
               active_call_device_id = $4,
               revision = revision + 1,
               updated_at = NOW()
           WHERE user_id = $1 AND revision = 0
           RETURNING ${USER_STATE_COLUMNS}`,
          [
            input.userId,
            input.activeSession ? JSON.stringify(input.activeSession) : null,
            input.activeSession ? input.activeDeviceId : null,
            input.activeSession ? input.activeCallDeviceId : null,
          ]
        );
        if (updated[0]) {
          return { ok: true, state: normalizeStateRow(updated[0]) };
        }
      }
      return { ok: false, current: await this.getState(input.userId) };
    }

    const updated = await query<UserStateRow>(
      `UPDATE user_state
       SET active_session_json = $2::jsonb,
           active_device_id = $3,
           active_call_device_id = $4,
           revision = revision + 1,
           updated_at = NOW()
       WHERE user_id = $1 AND revision = $5
       RETURNING ${USER_STATE_COLUMNS}`,
      [
        input.userId,
        input.activeSession ? JSON.stringify(input.activeSession) : null,
        input.activeSession ? input.activeDeviceId : null,
        input.activeSession ? input.activeCallDeviceId : null,
        input.expectedRevision,
      ]
    );
    if (updated[0]) {
      return { ok: true, state: normalizeStateRow(updated[0]) };
    }
    return { ok: false, current: await this.getState(input.userId) };
  },

  async listRecaps(userId, limit) {
    const rows = await query<{ recap_json: Record<string, unknown> }>(
      `SELECT recap_json FROM session_recaps
       WHERE user_id = $1
       ORDER BY ended_at DESC
       LIMIT $2`,
      [userId, limit]
    );
    return rows.map((r) => r.recap_json);
  },

  async upsertRecaps(userId, items) {
    if (items.length === 0) return;
    const deduped = new Map<string, (typeof items)[number]>();
    for (const item of items) {
      deduped.set(item.sessionId, item);
    }
    const list = [...deduped.values()];
    const activePool = getPool();
    if (!activePool) {
      throw new Error("DATABASE_URL is not configured");
    }
    await ensureSchema();
    const client = await activePool.connect();
    let failedErr: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO session_recaps (user_id, session_id, ended_at, recap_json)
         SELECT $1, s.session_id, s.ended_at, s.recap_json
         FROM UNNEST($2::text[], $3::timestamptz[], $4::jsonb[])
           AS s(session_id, ended_at, recap_json)
         ON CONFLICT (user_id, session_id) DO UPDATE SET
           ended_at = EXCLUDED.ended_at,
           recap_json = EXCLUDED.recap_json`,
        [
          userId,
          list.map((i) => i.sessionId),
          list.map((i) => i.endedAtIso),
          list.map((i) => JSON.stringify(i.recap)),
        ]
      );
      await client.query(
        `DELETE FROM session_recaps
         WHERE user_id = $1 AND session_id NOT IN (
           SELECT session_id FROM session_recaps
           WHERE user_id = $1
           ORDER BY ended_at DESC
           LIMIT 100
         )`,
        [userId]
      );
      await client.query("COMMIT");
    } catch (err) {
      failedErr = err instanceof Error ? err : new Error(String(err));
      try {
        await client.query("ROLLBACK");
      } catch {
        // Keep root error; pass failedErr to release so broken sockets are dropped.
      }
      throw err;
    } finally {
      client.release(failedErr);
    }
  },

  async clearRecaps(userId) {
    await query(`DELETE FROM session_recaps WHERE user_id = $1`, [userId]);
  },
};
