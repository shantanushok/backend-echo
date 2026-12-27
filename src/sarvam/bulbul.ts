import { CONFIG } from "../config.js";
import { toSarvamLanguageCode, type BulbulVoiceOption, type LanguageCode, type VoiceSource } from "../types.js";
import { readSarvamError, sarvamFetch, SarvamApiError } from "./client.js";
import { speakInClonedVoice } from "./voice.js";

/**
 * Curated Sarvam Bulbul v3 speakers (verified 2026-12-24 against POST /text-to-speech).
 * All IDs are lowercase and case-sensitive per Sarvam API docs.
 */
export const BULBUL_VOICES: readonly BulbulVoiceOption[] = [
  { id: "shubh", name: "Shubh", gender: "male", tone: "Warm, balanced", default: true },
  { id: "aditya", name: "Aditya", gender: "male", tone: "Calm & clear" },
  { id: "rahul", name: "Rahul", gender: "male", tone: "Deep & steady" },
  { id: "rohan", name: "Rohan", gender: "male", tone: "Confident & crisp" },
  { id: "priya", name: "Priya", gender: "female", tone: "Calm & firm" },
  { id: "ritu", name: "Ritu", gender: "female", tone: "Clear & natural" },
  { id: "neha", name: "Neha", gender: "female", tone: "Warm, expressive" },
  { id: "kavya", name: "Kavya", gender: "female", tone: "Bright & poised" },
] as const;

const BULBUL_SPEAKER_IDS = new Set<string>(BULBUL_VOICES.map((v) => v.id));

export function isValidBulbulSpeaker(speaker: string): boolean {
  return BULBUL_SPEAKER_IDS.has(speaker);
}

export function getPreviewLine(language: LanguageCode, speakerName?: string): string {
  const name = speakerName || "Echo";
  switch (language) {
    case "hi-IN":
      return `नमस्ते, मैं ${name} हूँ। एक छोटा सवाल — जो काम तय किया था, वो पूरा हुआ क्या?`;
    case "hinglish":
      return `अरे, मैं ${name} बोल रहा हूँ, three hours आगे से। Quick check — तुम्हारा task पूरा हुआ या नहीं?`;
    case "bn-IN":
      return `নমস্কার, আমি ${name}। একটা ছোট্ট প্রশ্ন — যে কাজটা ঠিক করেছিলে, সেটা কি শেষ হয়েছে?`;
    case "gu-IN":
      return `નમસ્તે, હું ${name} છું. એક નાનો સવાલ — જે કામ નક્કી કર્યું હતું, એ પૂરું થયું કે નહીં?`;
    case "kn-IN":
      return `ನಮಸ್ಕಾರ, ನಾನು ${name}. ಒಂದು ಸಣ್ಣ ಪ್ರಶ್ನೆ — ನೀನು ಮಾಡ್ಬೇಕಿದ್ದ ಕೆಲಸ ಮುಗಿದಿದೆಯಾ?`;
    case "ml-IN":
      return `നമസ്കാരം, ഞാൻ ${name} ആണ്. ഒരു ചെറിയ ചോദ്യം — നീ ചെയ്യാനിരുന്ന ജോലി തീർന്നോ?`;
    case "mr-IN":
      return `नमस्कार, मी ${name} बोलतोय. एक छोटा प्रश्न — ठरवलेलं काम पूर्ण झालं का?`;
    case "od-IN":
      return `ନମସ୍କାର, ମୁଁ ${name}। ଗୋଟେ ଛୋଟ ପ୍ରଶ୍ନ — ଯେଉଁ କାମ ଠିକ୍ କରିଥିଲ, ସେଇଟା ସରିଲା କି?`;
    case "pa-IN":
      return `ਸਤ ਸ੍ਰੀ ਅਕਾਲ, ਮੈਂ ${name} ਹਾਂ। ਇੱਕ ਛੋਟਾ ਸਵਾਲ — ਜਿਹੜਾ ਕੰਮ ਤੈਅ ਕੀਤਾ ਸੀ, ਉਹ ਪੂਰਾ ਹੋਇਆ?`;
    case "ta-IN":
      return `வணக்கம், நான் ${name}. ஒரு சின்ன கேள்வி — நீ முடிச்சிடணும்னு நினைச்ச வேலை முடிஞ்சுதா?`;
    case "te-IN":
      return `నమస్కారం, నేను ${name}. ఒక చిన్న ప్రశ్న — నువ్వు చేయాల్సిన పని పూర్తయిందా?`;
    default:
      return `Hey, it's ${name}, calling from three hours ahead. Quick check — is your task done yet?`;
  }
}

export async function speakWithBulbul(params: {
  speaker: string;
  text: string;
  language: LanguageCode;
  outputAudioCodec?: "wav" | "mp3" | "opus" | "flac";
}): Promise<{ audioB64: string; requestId?: string }> {
  const trimmedText = params.text.trim().slice(0, 2500);
  if (!trimmedText) {
    throw new SarvamApiError("Cannot synthesize empty text", 400, { code: "EMPTY_TEXT" });
  }

  const speaker = params.speaker.trim().toLowerCase();
  if (!isValidBulbulSpeaker(speaker)) {
    throw new SarvamApiError("Unsupported Bulbul speaker", 400, { code: "INVALID_SPEAKER" });
  }

  // Verified 2026-12-24 against live POST /text-to-speech with model=bulbul:v3.
  // Note: pitch/loudness/enable_preprocessing are not supported on bulbul:v3.
  const payload = {
    text: trimmedText,
    language_code: toSarvamLanguageCode(params.language),
    model: CONFIG.models.tts,
    speaker,
    speech_sample_rate: 24000,
    output_audio_codec: params.outputAudioCodec ?? "wav",
  };

  const { response, requestId } = await sarvamFetch("/text-to-speech", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    timeoutMs: CONFIG.timeouts.tts,
    label: "tts.bulbul",
  });

  if (!response.ok) {
    throw await readSarvamError(response, "Failed to synthesize speech with Bulbul", requestId);
  }

  const json = (await response.json()) as {
    audios?: string[];
    request_id?: string;
  };

  const audioB64 = Array.isArray(json.audios) ? json.audios[0] : undefined;
  if (!audioB64 || typeof audioB64 !== "string") {
    throw new SarvamApiError("Sarvam Bulbul did not return audio", 502, {
      code: "MISSING_AUDIO",
      requestId: json.request_id ?? requestId,
    });
  }

  return {
    audioB64,
    requestId: json.request_id ?? requestId,
  };
}

export async function synthesizeSpeech(params: {
  voiceSource?: VoiceSource;
  voiceId?: string;
  speaker?: string;
  text: string;
  language: LanguageCode;
  outputAudioCodec?: "wav" | "mp3" | "opus" | "flac";
}): Promise<{ audioB64: string; requestId?: string }> {
  const source: VoiceSource =
    params.voiceSource ?? (params.speaker && !params.voiceId ? "bulbul" : "clone");

  if (source === "bulbul") {
    if (!params.speaker) {
      throw new SarvamApiError("Bulbul speaker is required", 400, { code: "MISSING_SPEAKER" });
    }
    return speakWithBulbul({
      speaker: params.speaker,
      text: params.text,
      language: params.language,
      outputAudioCodec: params.outputAudioCodec,
    });
  }

  if (!params.voiceId) {
    throw new SarvamApiError("voiceId is required for cloned voice", 400, { code: "MISSING_VOICE_ID" });
  }
  return speakInClonedVoice({
    voiceId: params.voiceId,
    text: params.text,
    language: params.language,
    outputAudioCodec: params.outputAudioCodec,
  });
}

/**
 * Attempts the requested voice source; if a cloned voice fails (non-429, e.g. deleted/expired ID),
 * falls back to Bulbul v3 so the user still hears a spoken line instead of silence.
 */
export async function synthesizeSpeechWithFallback(params: {
  voiceSource?: VoiceSource;
  voiceId?: string;
  speaker?: string;
  text: string;
  language: LanguageCode;
  outputAudioCodec?: "wav" | "mp3" | "opus" | "flac";
}): Promise<{ audioB64: string; requestId?: string; fallbackVoice?: boolean }> {
  const source: VoiceSource =
    params.voiceSource ?? (params.speaker && !params.voiceId ? "bulbul" : "clone");
  try {
    return await synthesizeSpeech(params);
  } catch (err) {
    if (err instanceof SarvamApiError && err.status === 429) {
      throw err;
    }
    if (source === "clone") {
      const candidate = params.speaker?.trim().toLowerCase();
      const backupSpeaker = candidate && isValidBulbulSpeaker(candidate) ? candidate : "shubh";
      console.warn(`[tts] cloned voice failed; falling back to bulbul speaker=${backupSpeaker}`);
      const res = await speakWithBulbul({
        speaker: backupSpeaker,
        text: params.text,
        language: params.language,
        outputAudioCodec: params.outputAudioCodec,
      });
      return { ...res, fallbackVoice: true };
    }
    throw err;
  }
}
