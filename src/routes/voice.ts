import { Router } from "express";
import multer from "multer";
import { audioFileFilter, isLikelyAudioBuffer } from "../audio.js";
import { CONFIG } from "../config.js";
import {
  createVoiceBodySchema,
  previewVoiceBodySchema,
  voiceIdParamSchema,
} from "../schemas.js";
import { BULBUL_VOICES, getPreviewLine, speakWithBulbul } from "../sarvam/bulbul.js";
import { SarvamApiError } from "../sarvam/client.js";
import { createVoice, deleteVoice } from "../sarvam/voice.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CONFIG.maxUploadBytes, files: 1 },
  fileFilter: audioFileFilter,
});

export const voiceRouter = Router();

voiceRouter.get("/defaults", (_req, res) => {
  res.json({
    model: CONFIG.models.tts,
    voices: BULBUL_VOICES,
  });
});

voiceRouter.post("/preview", async (req, res) => {
  const parsed = previewVoiceBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: parsed.error.issues[0]?.message ?? "Invalid voice preview request",
    });
    return;
  }

  const voice = BULBUL_VOICES.find((v) => v.id === parsed.data.speaker);
  const text = parsed.data.text ?? getPreviewLine(parsed.data.language, voice?.name);

  try {
    const speech = await speakWithBulbul({
      speaker: parsed.data.speaker,
      text,
      language: parsed.data.language,
      outputAudioCodec: "wav",
    });
    res.json({ text, audioB64: speech.audioB64 });
  } catch (err) {
    if (err instanceof SarvamApiError) {
      res
        .status(err.status === 429 ? 429 : err.status >= 400 && err.status < 600 ? err.status : 502)
        .json({ error: err.message, code: err.code });
      return;
    }
    const msg = err instanceof Error ? err.message : "Failed to preview voice";
    res.status(503).json({ error: msg });
  }
});

voiceRouter.post("/", upload.single("file"), async (req, res) => {
  const parsedBody = createVoiceBodySchema.safeParse(req.body);
  if (!parsedBody.success) {
    res.status(400).json({
      error: parsedBody.error.issues[0]?.message ?? "Invalid voice creation request",
    });
    return;
  }

  if (!req.file || req.file.size === 0) {
    res.status(400).json({ error: "Voice audio file is required" });
    return;
  }
  if (!isLikelyAudioBuffer(req.file.buffer)) {
    res.status(400).json({ error: "Unsupported audio format", code: "UNSUPPORTED_AUDIO" });
    return;
  }

  try {
    const result = await createVoice({
      buffer: req.file.buffer,
      filename: req.file.originalname || "voice.wav",
      mimeType: req.file.mimetype || "audio/wav",
      language: parsedBody.data.language,
      name: parsedBody.data.name,
      removeBackgroundNoise: parsedBody.data.removeBackgroundNoise,
    });

    res.status(201).json({
      voiceId: result.voiceId,
      referenceText: result.referenceText,
      backgroundNoiseRemoved: result.backgroundNoiseRemoved,
    });
  } catch (err) {
    if (err instanceof SarvamApiError) {
      res.status(err.status === 429 ? 429 : err.status >= 400 && err.status < 600 ? err.status : 502).json({
        error: err.message,
        code: err.code,
        failureReasons: err.details,
      });
      return;
    }
    const msg = err instanceof Error ? err.message : "Failed to create voice";
    res.status(503).json({ error: msg });
  }
});

voiceRouter.delete("/:id", async (req, res) => {
  const parsedParams = voiceIdParamSchema.safeParse(req.params);
  if (!parsedParams.success) {
    res.status(400).json({ error: "Invalid voice ID" });
    return;
  }

  try {
    await deleteVoice(parsedParams.data.id);
    res.status(204).send();
  } catch (err) {
    if (err instanceof SarvamApiError) {
      res.status(err.status === 429 ? 429 : err.status >= 400 && err.status < 600 ? err.status : 502).json({
        error: err.message,
        code: err.code,
      });
      return;
    }
    const msg = err instanceof Error ? err.message : "Failed to delete voice";
    res.status(503).json({ error: msg });
  }
});
