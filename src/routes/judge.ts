import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { audioFileFilter, isLikelyAudioBuffer } from "../audio.js";
import { CONFIG } from "../config.js";
import { getLine } from "../lines.js";
import {
  excuseHistoryItemSchema,
  judgeFieldsSchema,
  parseJsonField,
  tabContextSchema,
} from "../schemas.js";
import { synthesizeSpeechWithFallback } from "../sarvam/bulbul.js";
import { generateVerdictReply } from "../sarvam/chat.js";
import { SarvamApiError } from "../sarvam/client.js";
import { judgeExcuseWithPrism } from "../sarvam/prism.js";
import { transcribeAudio } from "../sarvam/stt.js";
import {
  isLanguageCode,
  type ExcuseHistoryItem,
  type JudgeResponse,
  type LanguageCode,
  type TabContext,
  type Verdict,
  type VoiceSource,
} from "../types.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: CONFIG.maxUploadBytes, files: 1 },
  fileFilter: audioFileFilter,
});

export const judgeRouter = Router();

type VoiceTarget = {
  voiceSource?: VoiceSource;
  voiceId?: string;
  speaker?: string;
};

function normalizeSttLanguage(raw: string | undefined): LanguageCode | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "or-IN") return "od-IN";
  return isLanguageCode(trimmed) ? trimmed : undefined;
}

function resolveReplyLanguage(
  sessionLang: LanguageCode,
  detectedLang: LanguageCode | undefined
): LanguageCode {
  if (!detectedLang || detectedLang === sessionLang) return sessionLang;
  if (sessionLang === "hinglish" && (detectedLang === "hi-IN" || detectedLang === "en-IN")) {
    return sessionLang;
  }
  if (sessionLang !== "en-IN" && detectedLang === "en-IN") {
    return sessionLang;
  }
  return detectedLang;
}

async function synthesizeSafe(voice: VoiceTarget, text: string, language: LanguageCode) {
  try {
    const speech = await synthesizeSpeechWithFallback({
      voiceSource: voice.voiceSource,
      voiceId: voice.voiceId,
      speaker: voice.speaker,
      text,
      language,
      outputAudioCodec: "wav",
    });
    return {
      text,
      audioB64: speech.audioB64,
      fallback: false,
      ...(speech.fallbackVoice ? { fallbackVoice: true } : {}),
    };
  } catch {
    return { text, audioB64: "", fallback: true };
  }
}

export function decideVerdict(params: {
  pSolid: number;
  pWeak: number;
  pRepeated: number;
  round: 1 | 2;
}): { verdict: Verdict; repeated: boolean } {
  // Repeat detection runs independently of pSolid so recycled solid-sounding
  // excuses cannot earn endless 5-minute grace windows.
  const isRepeated = params.pRepeated >= CONFIG.thresholds.repeatedReject;

  if (isRepeated) {
    return { verdict: "reject", repeated: true };
  }
  if (params.pSolid >= CONFIG.thresholds.solidAccept) {
    return { verdict: "accept", repeated: false };
  }
  if (params.pWeak >= CONFIG.thresholds.weakReject || params.round === 2) {
    return { verdict: "reject", repeated: false };
  }
  return { verdict: "probe", repeated: false };
}

judgeRouter.post("/", upload.single("file"), async (req, res) => {
  const parsedFields = judgeFieldsSchema.safeParse(req.body);
  if (!parsedFields.success) {
    res.status(400).json({
      error: parsedFields.error.issues[0]?.message ?? "Invalid judge request",
    });
    return;
  }

  let tab: TabContext;
  let history: ExcuseHistoryItem[];
  try {
    tab = parseJsonField(parsedFields.data.tab, tabContextSchema, "tab");
    history = parseJsonField(
      parsedFields.data.history,
      z.array(excuseHistoryItemSchema).max(50),
      "history"
    );
  } catch (err) {
    if (err instanceof z.ZodError) {
      res.status(400).json({ error: err.issues[0]?.message ?? "Invalid JSON fields" });
      return;
    }
    res.status(400).json({ error: err instanceof Error ? err.message : "Invalid JSON fields" });
    return;
  }

  const {
    task,
    language,
    voiceSource,
    voiceId,
    speaker,
    typedExcuse,
    emptyRetry,
    firstExcuse,
    probeQuestion,
  } = parsedFields.data;
  const voice: VoiceTarget = { voiceSource, voiceId, speaker };
  const round = (parsedFields.data.round === 2 ? 2 : 1) as 1 | 2;
  const round2FirstExcuse = round === 2 ? firstExcuse : undefined;
  const round2ProbeQuestion = round === 2 ? probeQuestion : undefined;

  let transcript = (typedExcuse ?? "").trim();
  let detectedLanguage: LanguageCode | undefined;

  // 1. Transcribe audio if no typed excuse was supplied.
  if (!transcript) {
    if (!req.file) {
      res.status(400).json({ error: "Either audio file or typedExcuse is required" });
      return;
    }

    // A 0-byte upload means the user stopped recording before capturing audio:
    // fall through to the empty-transcript handler (ask once to repeat, then reject)
    // instead of returning 400 (which would fail open and grant free grace).
    if (req.file.size > 0) {
      if (!isLikelyAudioBuffer(req.file.buffer)) {
        res.status(400).json({ error: "Unsupported audio format", code: "UNSUPPORTED_AUDIO" });
        return;
      }
      try {
        const originalName = (req.file.originalname || "excuse.wav").toLowerCase();
        const inferredMime =
          req.file.mimetype && req.file.mimetype !== "application/octet-stream"
            ? req.file.mimetype
            : originalName.endsWith(".wav")
              ? "audio/wav"
              : "audio/webm";
        const stt = await transcribeAudio({
          buffer: req.file.buffer,
          filename: req.file.originalname || "excuse.wav",
          mimeType: inferredMime,
        });
        transcript = stt.transcript.trim();
        detectedLanguage = normalizeSttLanguage(stt.languageCode);
      } catch (err) {
        if (err instanceof SarvamApiError && err.status === 429) {
          res.status(429).json({ error: "Rate limited" });
          return;
        }
        // Fail open on STT error: mark fallback=true so clients never grant
        // a 5-minute grace pass or pollute repeat history on outages.
        const reply = await synthesizeSafe(voice, getLine("judgeFailed", language), language);
        const payload: JudgeResponse = {
          transcript: "",
          verdict: "accept",
          repeated: false,
          fallback: true,
          reply,
        };
        res.json(payload);
        return;
      }
    }
  }

  const replyLanguage = resolveReplyLanguage(language, detectedLanguage);

  // 2. Empty transcript: ask once to repeat, then reject.
  if (!transcript) {
    if (!emptyRetry) {
      const reply = await synthesizeSafe(voice, getLine("emptyRetry", language), language);
      const payload: JudgeResponse = {
        transcript: "",
        verdict: "probe",
        repeated: false,
        needsRepeat: true,
        reply,
      };
      res.json(payload);
      return;
    }
    const reply = await synthesizeSafe(voice, getLine("reject", language), language);
    const payload: JudgeResponse = {
      transcript: "",
      verdict: "reject",
      repeated: false,
      reply,
    };
    res.json(payload);
    return;
  }

  // 3. Judge with Sarvam Prism.
  let scores: { pSolid: number; pVague: number; pWeak: number; pRepeated: number };
  try {
    scores = await judgeExcuseWithPrism({
      task,
      tab,
      excuse: transcript,
      previousExcuses: history,
      round,
      firstExcuse: round2FirstExcuse,
      probeQuestion: round2ProbeQuestion,
    });
  } catch (err) {
    if (err instanceof SarvamApiError && err.status === 429) {
      res.status(429).json({ error: "Rate limited" });
      return;
    }
    // Fail open: mark fallback=true when Prism judge fails.
    const reply = await synthesizeSafe(voice, getLine("judgeFailed", language), language);
    const payload: JudgeResponse = {
      transcript,
      verdict: "accept",
      repeated: false,
      fallback: true,
      reply,
    };
    res.json(payload);
    return;
  }

  const { verdict, repeated } = decideVerdict({
    pSolid: scores.pSolid,
    pWeak: scores.pWeak,
    pRepeated: scores.pRepeated,
    round,
  });

  // 4. Generate a fresh, excuse-specific reply with sarvam-105b-conversations.
  // Prewritten lines in lines.ts are strictly fallbacks if generation fails or times out.
  const moment = repeated ? "repeat" : verdict;
  const fallbackMoment = repeated ? "repeat" : verdict === "probe" ? "fallbackProbe" : verdict;
  let replyText = "";
  try {
    replyText = await generateVerdictReply({
      moment,
      task,
      tab,
      excuse: transcript,
      previousExcuses: history,
      round,
      firstExcuse: round2FirstExcuse,
      probeQuestion: round2ProbeQuestion,
      language: replyLanguage,
    });
  } catch {
    replyText = "";
  }

  if (!replyText) {
    replyText = getLine(fallbackMoment, replyLanguage);
  }

  const reply = await synthesizeSafe(voice, replyText, replyLanguage);

  const payload: JudgeResponse = {
    transcript,
    verdict,
    repeated,
    ...(detectedLanguage ? { detectedLanguage } : {}),
    reply,
    debug: {
      pSolid: scores.pSolid,
      pVague: scores.pVague,
      pWeak: scores.pWeak,
      pRepeated: scores.pRepeated,
    },
  };
  res.json(payload);
});
