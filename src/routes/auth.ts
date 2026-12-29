import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import {
  createRequireAuth,
  evictCachedToken,
  extractBearerToken,
  parseSupabaseUser,
  supabaseAuthFetch,
  verifySupabaseAccessToken,
  type AuthedRequest,
  type TokenVerifier,
} from "../auth.js";
import { CONFIG, isSupabaseAuthConfigured } from "../config.js";

const signupBodySchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(6, "Password must be at least 6 characters").max(128),
  displayName: z.string().trim().min(1).max(80).optional(),
});

const loginBodySchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});

const refreshBodySchema = z.object({
  refreshToken: z.string().trim().min(1).max(1024),
});

function readSupabaseAuthError(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== "object") return fallback;
  const obj = payload as Record<string, unknown>;
  for (const key of ["msg", "error_description", "message", "error"]) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim().slice(0, 200);
  }
  return fallback;
}

function extractSessionTokens(payload: unknown): {
  token: string | null;
  refreshToken: string | null;
  user: ReturnType<typeof parseSupabaseUser>;
} {
  if (!payload || typeof payload !== "object") {
    return { token: null, refreshToken: null, user: null };
  }
  const obj = payload as Record<string, unknown>;
  const nested =
    obj.session && typeof obj.session === "object"
      ? (obj.session as Record<string, unknown>)
      : obj;
  const token =
    typeof nested.access_token === "string" && nested.access_token.trim()
      ? nested.access_token.trim()
      : null;
  const refreshToken =
    typeof nested.refresh_token === "string" && nested.refresh_token.trim()
      ? nested.refresh_token.trim()
      : null;
  const user = parseSupabaseUser(obj.user ?? obj);
  return { token, refreshToken, user };
}

export function createAuthRouter(options?: {
  verifyToken?: TokenVerifier;
  isConfigured?: () => boolean;
  authFetch?: typeof supabaseAuthFetch;
}): Router {
  const router = Router();
  const verifyToken = options?.verifyToken ?? verifySupabaseAccessToken;
  const isConfigured = options?.isConfigured ?? isSupabaseAuthConfigured;
  const authFetch = options?.authFetch ?? supabaseAuthFetch;
  const requireAuth = createRequireAuth(verifyToken);

  const strictAuthLimit = rateLimit({
    windowMs: CONFIG.rateLimitWindowMs,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many authentication requests" },
  });
  const sessionAuthLimit = rateLimit({
    windowMs: CONFIG.rateLimitWindowMs,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many session checks" },
  });

  router.use((_req, res, next) => {
    if (!isConfigured()) {
      res.status(503).json({
        error: "Accounts are not configured on this server yet",
        code: "ACCOUNTS_UNAVAILABLE",
      });
      return;
    }
    next();
  });

  router.post("/signup", strictAuthLimit, async (req, res) => {
    const parsed = signupBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid signup payload",
      });
      return;
    }

    try {
      const upstream = await authFetch("/auth/v1/signup", {
        method: "POST",
        body: {
          email: parsed.data.email.toLowerCase(),
          password: parsed.data.password,
          ...(parsed.data.displayName
            ? { data: { display_name: parsed.data.displayName } }
            : {}),
        },
      });
      const json = (await upstream.json().catch(() => null)) as unknown;
      if (!upstream.ok) {
        const status =
          upstream.status === 429
            ? 429
            : upstream.status >= 400 && upstream.status < 500
              ? upstream.status
              : 502;
        res.status(status).json({
          error: readSupabaseAuthError(json, "Could not create account"),
        });
        return;
      }

      const { token, refreshToken, user } = extractSessionTokens(json);
      if (!user) {
        res.status(502).json({ error: "Authentication provider returned no user" });
        return;
      }
      if (!token) {
        res.status(202).json({
          needsEmailConfirmation: true,
          user,
          message:
            "Account created. Confirm your email before signing in (or disable Confirm email in Supabase).",
        });
        return;
      }

      res.status(201).json({ token, refreshToken, user });
    } catch {
      res.status(502).json({ error: "Could not reach authentication provider" });
    }
  });

  router.post("/login", strictAuthLimit, async (req, res) => {
    const parsed = loginBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message ?? "Invalid login payload",
      });
      return;
    }

    try {
      const upstream = await authFetch("/auth/v1/token?grant_type=password", {
        method: "POST",
        body: {
          email: parsed.data.email.toLowerCase(),
          password: parsed.data.password,
        },
      });
      const json = (await upstream.json().catch(() => null)) as unknown;
      if (!upstream.ok) {
        const status =
          upstream.status === 429
            ? 429
            : upstream.status === 400 || upstream.status === 401
              ? 401
              : 502;
        res.status(status).json({
          error: readSupabaseAuthError(json, "Invalid email or password"),
        });
        return;
      }

      const { token, refreshToken, user } = extractSessionTokens(json);
      if (!token || !user) {
        res.status(502).json({ error: "Authentication provider returned no session" });
        return;
      }
      res.status(200).json({ token, refreshToken, user });
    } catch {
      res.status(502).json({ error: "Could not reach authentication provider" });
    }
  });

  router.post("/refresh", sessionAuthLimit, async (req, res) => {
    const parsed = refreshBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Refresh token is required" });
      return;
    }

    try {
      const upstream = await authFetch(
        "/auth/v1/token?grant_type=refresh_token",
        {
          method: "POST",
          body: { refresh_token: parsed.data.refreshToken },
        }
      );
      const json = (await upstream.json().catch(() => null)) as unknown;
      if (!upstream.ok) {
        const status =
          upstream.status === 429
            ? 429
            : upstream.status === 400 || upstream.status === 401
              ? 401
              : 502;
        res.status(status).json({
          error: readSupabaseAuthError(json, "Session expired. Please sign in again."),
        });
        return;
      }

      const { token, refreshToken, user } = extractSessionTokens(json);
      if (!token || !user) {
        res.status(502).json({ error: "Authentication provider returned no session" });
        return;
      }
      res.status(200).json({ token, refreshToken, user });
    } catch {
      res.status(502).json({ error: "Could not reach authentication provider" });
    }
  });

  router.get("/me", sessionAuthLimit, requireAuth, (req, res) => {
    res.status(200).json({ user: (req as AuthedRequest).authUser });
  });

  router.post("/logout", async (req, res) => {
    const token = extractBearerToken(req);
    if (token) {
      evictCachedToken(token);
      try {
        await authFetch("/auth/v1/logout?scope=local", {
          method: "POST",
          accessToken: token,
        });
      } catch {
        // Local sign-out always succeeds even if upstream logout fails.
      }
    }
    res.status(204).send();
  });

  return router;
}

export const authRouter = createAuthRouter();
