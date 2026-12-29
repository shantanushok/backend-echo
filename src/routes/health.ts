import { Router } from "express";
import {
  isSarvamConfigured,
  isSupabaseAuthConfigured,
  isSupabaseConfigured,
} from "../config.js";

export const healthRouter = Router();

healthRouter.get("/", (_req, res) => {
  const authConfigured = isSupabaseAuthConfigured();
  const syncConfigured = isSupabaseConfigured();
  res.json({
    ok: true,
    sarvamConfigured: isSarvamConfigured(),
    authConfigured,
    syncConfigured,
    capabilities: [
      "granularity",
      "windowTitle",
      "judgeFallbackFlag",
      "cloneFallback",
      "sttLanguageAdapt",
      "audioValidation",
      ...(authConfigured ? ["accounts"] : []),
      ...(syncConfigured ? ["sync"] : []),
    ],
  });
});
