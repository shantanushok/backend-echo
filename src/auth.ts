import crypto from "node:crypto";
import type { NextFunction, Request, Response as ExpressResponse } from "express";
import { CONFIG } from "./config.js";

export type AuthUser = {
  id: string;
  email: string;
  displayName?: string;
};

export type AuthedRequest = Request & {
  authUser?: AuthUser;
  authToken?: string;
};

export type TokenVerifier = (token: string) => Promise<AuthUser | null>;
export type TokenVerifyOutcome =
  | { status: "ok"; user: AuthUser }
  | { status: "invalid" }
  | { status: "unavailable" };

type CacheEntry = { user: AuthUser; expiresAt: number };
const TOKEN_CACHE_TTL_MS = 30_000;
const TOKEN_CACHE_MAX = 200;
const tokenCache = new Map<string, CacheEntry>();
const revokedTokens = new Map<string, number>();

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function readJwtExpMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8")
    ) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

export function evictCachedToken(token: string): void {
  const key = hashToken(token);
  tokenCache.delete(key);
  const now = Date.now();
  for (const [k, exp] of revokedTokens) {
    if (exp <= now) revokedTokens.delete(k);
  }
  revokedTokens.set(key, now + TOKEN_CACHE_TTL_MS);
}

export function extractBearerToken(req: Request): string {
  const auth = req.headers.authorization ?? "";
  const match = /^bearer\s+(.+)$/i.exec(auth.trim());
  return match ? match[1]!.trim() : "";
}

export function parseSupabaseUser(raw: unknown): AuthUser | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as {
    id?: unknown;
    email?: unknown;
    user_metadata?: { display_name?: unknown; name?: unknown } | null;
  };
  if (typeof obj.id !== "string" || !obj.id.trim()) return null;
  if (typeof obj.email !== "string" || !obj.email.trim()) return null;
  const disp = obj.user_metadata?.display_name;
  const fallbackName = obj.user_metadata?.name;
  const rawName =
    typeof disp === "string" && disp.trim()
      ? disp.trim()
      : typeof fallbackName === "string" && fallbackName.trim()
        ? fallbackName.trim()
        : undefined;
  return {
    id: obj.id.trim(),
    email: obj.email.trim(),
    ...(rawName ? { displayName: rawName.slice(0, 80) } : {}),
  };
}

export async function supabaseAuthFetch(
  path: string,
  init: {
    method: "GET" | "POST";
    body?: Record<string, unknown>;
    accessToken?: string;
    supabaseUrl?: string;
    supabaseAnonKey?: string;
  }
): Promise<Response> {
  const baseUrl = (init.supabaseUrl ?? CONFIG.supabaseUrl).replace(/\/+$/, "");
  const anonKey = init.supabaseAnonKey ?? CONFIG.supabaseAnonKey;
  const headers: Record<string, string> = {
    apikey: anonKey,
    "Content-Type": "application/json",
  };
  if (init.accessToken) {
    headers.Authorization = `Bearer ${init.accessToken}`;
  }
  return fetch(`${baseUrl}${path}`, {
    method: init.method,
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(CONFIG.timeouts.supabase),
  });
}

export async function verifySupabaseAccessTokenDetailed(
  token: string
): Promise<TokenVerifyOutcome> {
  if (!token || !CONFIG.supabaseUrl || !CONFIG.supabaseAnonKey) {
    return { status: "invalid" };
  }
  const key = hashToken(token);
  const now = Date.now();
  const revokedUntil = revokedTokens.get(key);
  if (revokedUntil && revokedUntil > now) {
    return { status: "invalid" };
  }
  if (revokedUntil) revokedTokens.delete(key);
  const jwtExpMs = readJwtExpMs(token);
  if (jwtExpMs !== null && jwtExpMs <= now) {
    tokenCache.delete(key);
    return { status: "invalid" };
  }
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > now) {
    return { status: "ok", user: cached.user };
  }
  try {
    const res = await supabaseAuthFetch("/auth/v1/user", {
      method: "GET",
      accessToken: token,
    });
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        tokenCache.delete(key);
        return { status: "invalid" };
      }
      // Preserve cached entries on transient 429/5xx upstream blips.
      return { status: "unavailable" };
    }
    const json = (await res.json()) as unknown;
    const user = parseSupabaseUser(json);
    if (!user) return { status: "unavailable" };
    const postNow = Date.now();
    const stillRevoked = revokedTokens.get(key);
    if (stillRevoked && stillRevoked > postNow) {
      return { status: "invalid" };
    }
    const ttlCap =
      jwtExpMs !== null
        ? Math.min(postNow + TOKEN_CACHE_TTL_MS, jwtExpMs)
        : postNow + TOKEN_CACHE_TTL_MS;
    if (ttlCap > postNow) {
      if (tokenCache.size >= TOKEN_CACHE_MAX) {
        const oldestKey = tokenCache.keys().next().value;
        if (oldestKey) tokenCache.delete(oldestKey);
      }
      tokenCache.set(key, { user, expiresAt: ttlCap });
    }
    return { status: "ok", user };
  } catch {
    return { status: "unavailable" };
  }
}

export const verifySupabaseAccessToken: TokenVerifier = async (token) => {
  const outcome = await verifySupabaseAccessTokenDetailed(token);
  return outcome.status === "ok" ? outcome.user : null;
};

export function createRequireAuth(verifyToken: TokenVerifier = verifySupabaseAccessToken) {
  return async (req: Request, res: ExpressResponse, next: NextFunction): Promise<void> => {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    let user: AuthUser | null;
    if (verifyToken === verifySupabaseAccessToken) {
      const outcome = await verifySupabaseAccessTokenDetailed(token);
      if (outcome.status === "unavailable") {
        res.status(503).json({ error: "Authentication service temporarily unavailable" });
        return;
      }
      user = outcome.status === "ok" ? outcome.user : null;
    } else {
      user = await verifyToken(token);
    }
    if (!user) {
      res.status(401).json({ error: "Invalid or expired session token" });
      return;
    }
    const authed = req as AuthedRequest;
    authed.authUser = user;
    authed.authToken = token;
    next();
  };
}
