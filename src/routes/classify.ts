import { Router } from "express";
import { classifyBodySchema } from "../schemas.js";
import { SarvamApiError } from "../sarvam/client.js";
import { classifyTab } from "../sarvam/prism.js";
import type { ClassifyResponse } from "../types.js";

export const classifyRouter = Router();

classifyRouter.post("/", async (req, res) => {
  const parsed = classifyBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message ?? "Invalid classify request",
    });
    return;
  }

  try {
    const result = await classifyTab({
      task: parsed.data.task,
      tab: parsed.data.tab,
      granularity: parsed.data.granularity,
    });
    const payload: ClassifyResponse = {
      label: result.label,
      pDrift: result.pDrift,
      probabilities: result.probabilities,
    };
    res.json(payload);
  } catch (err) {
    // Propagate 429 so the extension backs off for 30 s.
    if (err instanceof SarvamApiError && err.status === 429) {
      res.status(429).json({ error: "Rate limited" });
      return;
    }
    // Fail open per TRD/AGENTS hard rules: treat as on_task.
    const fallback: ClassifyResponse = {
      label: "on_task",
      pDrift: 0,
      fallback: true,
    };
    res.json(fallback);
  }
});
