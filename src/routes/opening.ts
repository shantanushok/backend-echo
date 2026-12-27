import { Router } from "express";
import { getOpeningLine } from "../lines.js";
import { openingBodySchema } from "../schemas.js";
import { synthesizeSpeechWithFallback } from "../sarvam/bulbul.js";
import { generateOpeningReply } from "../sarvam/chat.js";
import { SarvamApiError } from "../sarvam/client.js";

export const openingRouter = Router();

openingRouter.post("/", async (req, res) => {
  const parsed = openingBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message ?? "Invalid opening request",
    });
    return;
  }

  // Generate a fresh, context-aware opening line with sarvam-105b-conversations;
  // fall back to lines.ts only if the chat model fails or times out.
  let text = "";
  try {
    text = await generateOpeningReply({
      task: parsed.data.task,
      tab: parsed.data.tab,
      callNumber: parsed.data.callNumber,
      previousExcuses: parsed.data.history,
      language: parsed.data.language,
    });
  } catch {
    text = "";
  }

  if (!text) {
    text = getOpeningLine(parsed.data.language, parsed.data.task, parsed.data.callNumber);
  }

  try {
    const speech = await synthesizeSpeechWithFallback({
      voiceSource: parsed.data.voiceSource,
      voiceId: parsed.data.voiceId,
      speaker: parsed.data.speaker,
      text,
      language: parsed.data.language,
      outputAudioCodec: "wav",
    });

    res.json({
      text,
      audioB64: speech.audioB64,
      fallback: false,
      ...(speech.fallbackVoice ? { fallbackVoice: true } : {}),
    });
  } catch (err) {
    if (err instanceof SarvamApiError && err.status === 429) {
      res.status(429).json({ error: "Rate limited", text });
      return;
    }
    res.json({
      text,
      audioB64: "",
      fallback: true,
    });
  }
});
