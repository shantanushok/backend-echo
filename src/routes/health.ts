import { Router } from "express";
import { isSarvamConfigured } from "../config.js";

export const healthRouter = Router();

healthRouter.get("/", (_req, res) => {
  res.json({
    ok: true,
    sarvamConfigured: isSarvamConfigured(),
    capabilities: [
      "granularity",
      "windowTitle",
      "judgeFallbackFlag",
      "cloneFallback",
      "sttLanguageAdapt",
      "audioValidation",
    ],
  });
});
