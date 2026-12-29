import crypto from "node:crypto";
import express from "express";
import rateLimit from "express-rate-limit";
import multer from "multer";
import { UnsupportedAudioError } from "./audio.js";
import {
  extractBearerToken,
  verifySupabaseAccessToken,
  type AuthedRequest,
} from "./auth.js";
import {
  CONFIG,
  isSarvamConfigured,
  isSupabaseAuthConfigured,
  isSupabaseConfigured,
} from "./config.js";
import { ensureSchema, getPool } from "./db.js";
import { authRouter } from "./routes/auth.js";
import { classifyRouter } from "./routes/classify.js";
import { healthRouter } from "./routes/health.js";
import { judgeRouter } from "./routes/judge.js";
import { openingRouter } from "./routes/opening.js";
import { syncRouter } from "./routes/sync.js";
import { voiceRouter } from "./routes/voice.js";

const app = express();

// Security: disable Express signature header
app.disable("x-powered-by");

// Behind reverse proxies (e.g. Render), trust configured proxy hops so req.ip
// and express-rate-limit handle X-Forwarded-For accurately.
if (CONFIG.trustProxy !== false) {
  app.set("trust proxy", CONFIG.trustProxy);
}

// CORS & Origin guard: reject disallowed browser origins before any route or upload parsing.
// Requests with no Origin header (e.g. eval runner, curl) are allowed.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    const lowerPath = req.path.toLowerCase();
    const isMutatingVoiceRoute =
      (lowerPath === "/api/voice" || lowerPath.startsWith("/api/voice/")) &&
      (req.method === "POST" || req.method === "DELETE") &&
      lowerPath !== "/api/voice/preview";
    const isAccountOrSyncRoute =
      lowerPath === "/api/auth" ||
      lowerPath.startsWith("/api/auth/") ||
      lowerPath === "/api/sync" ||
      lowerPath.startsWith("/api/sync/");
    let isExtensionOrigin = false;
    let isLocalhostOrigin = false;
    try {
      const parsedOrigin = new URL(origin);
      isExtensionOrigin = parsedOrigin.protocol === "chrome-extension:";
      isLocalhostOrigin =
        parsedOrigin.protocol === "http:" &&
        (parsedOrigin.hostname === "localhost" ||
          parsedOrigin.hostname === "127.0.0.1");
    } catch {
      // Malformed Origin header stays disallowed.
    }

    const allowOrigin = CONFIG.extensionOrigin
      ? origin === CONFIG.extensionOrigin
      : !isAccountOrSyncRoute &&
        (isExtensionOrigin || (isLocalhostOrigin && !isMutatingVoiceRoute));

    if (!allowOrigin) {
      res.status(403).json({ error: "Origin not allowed" });
      return;
    }

    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  if (req.method === "OPTIONS") {
    res.status(204).send();
    return;
  }
  next();
});

// Rate limit per IP (runs before auth so unauthenticated 401 requests are also rate-limited)
app.use(
  "/api",
  rateLimit({
    windowMs: CONFIG.rateLimitWindowMs,
    max: CONFIG.rateLimitMaxRequests,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests" },
  })
);

// Optional bearer auth when ECHO_API_TOKEN is configured in .env.
// `/api/health`, `/api/auth/*`, and `/api/sync/*` enforce their own auth rules,
// and valid Supabase user tokens are accepted alongside ECHO_API_TOKEN.
app.use("/api", async (req, res, next) => {
  const lowerSubPath = req.path.toLowerCase();
  if (
    !CONFIG.apiToken ||
    /^\/health\/?$/.test(lowerSubPath) ||
    lowerSubPath === "/auth" ||
    lowerSubPath.startsWith("/auth/") ||
    lowerSubPath === "/sync" ||
    lowerSubPath.startsWith("/sync/")
  ) {
    next();
    return;
  }
  const supplied = extractBearerToken(req);
  const expectedBuf = Buffer.from(CONFIG.apiToken, "utf8");
  const suppliedBuf = Buffer.from(supplied, "utf8");
  if (
    expectedBuf.length > 0 &&
    expectedBuf.length === suppliedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, suppliedBuf)
  ) {
    next();
    return;
  }
  if (supplied && isSupabaseAuthConfigured()) {
    const user = await verifySupabaseAccessToken(supplied);
    if (user) {
      (req as AuthedRequest).authUser = user;
      next();
      return;
    }
  }
  res.status(401).json({ error: "Unauthorized" });
});

app.use(express.json({ limit: "256kb" }));

app.use("/api/health", healthRouter);
app.use("/api/auth", authRouter);
app.use("/api/sync", syncRouter);
app.use("/api/voice", voiceRouter);
app.use("/api/classify", classifyRouter);
app.use("/api/opening", openingRouter);
app.use("/api/judge", judgeRouter);

// Error handler (body-parser, upload validation, and multer errors)
app.use(
  (
    err: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    if (err instanceof UnsupportedAudioError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        res.status(413).json({ error: "Audio file exceeds 10 MB limit" });
        return;
      }
      res.status(400).json({ error: "Upload error" });
      return;
    }
    const bodyErr = err as { status?: number; type?: string } | null;
    if (bodyErr?.type === "entity.parse.failed" || bodyErr?.status === 400) {
      res.status(400).json({ error: "Invalid JSON body" });
      return;
    }
    if (bodyErr?.type === "entity.too.large" || bodyErr?.status === 413) {
      res.status(413).json({ error: "Request body exceeds 256 KB limit" });
      return;
    }
    res.status(500).json({ error: "Internal server error" });
  }
);

const server = app.listen(CONFIG.port, CONFIG.host, () => {
  console.info(
    `[echo-server] listening on http://${CONFIG.host}:${CONFIG.port} (sarvamConfigured=${isSarvamConfigured()}, syncConfigured=${isSupabaseConfigured()})`
  );
  if (CONFIG.databaseUrl) {
    void ensureSchema().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[echo-db] initial schema setup failed (will retry on request): ${msg}`);
    });
  }
  if (!CONFIG.extensionOrigin) {
    console.warn(
      "[echo-server] EXTENSION_ORIGIN is not set; allowing any chrome-extension:// origin. Set EXTENSION_ORIGIN in .env to lock down access."
    );
  }
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close(() => {
      const closePool = getPool()?.end();
      if (closePool) {
        void closePool.finally(() => process.exit(0));
      } else {
        process.exit(0);
      }
    });
  });
}
