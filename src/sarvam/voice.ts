import { CONFIG } from "../config.js";
import { toSarvamLanguageCode, type LanguageCode } from "../types.js";
import { readSarvamError, sarvamFetch, SarvamApiError } from "./client.js";

export type CreateVoiceResult = {
  voiceId: string;
  referenceText?: string;
  backgroundNoiseRemoved?: boolean;
};

export async function createVoice(params: {
  buffer: Buffer;
  filename: string;
  mimeType: string;
  language: LanguageCode;
  name?: string;
  removeBackgroundNoise?: boolean;
}): Promise<CreateVoiceResult> {
  const form = new FormData();
  const blob = new Blob([new Uint8Array(params.buffer)], {
    type: params.mimeType || "audio/wav",
  });
  form.append("file", blob, params.filename || "voice.wav");
  form.append("name", params.name || `echo-${Date.now()}`);
  form.append("language", toSarvamLanguageCode(params.language));
  form.append(
    "remove_background_noise",
    String(params.removeBackgroundNoise ?? true)
  );

  const { response, requestId } = await sarvamFetch("/voices/create", {
    method: "POST",
    body: form,
    timeoutMs: CONFIG.timeouts.voiceCreate,
    label: "voices.create",
  });

  if (!response.ok) {
    throw await readSarvamError(response, "Failed to create cloned voice", requestId);
  }

  const json = (await response.json()) as {
    status?: string;
    data?: {
      voice_id?: string;
      status?: string;
      reference_text?: string;
      background_noise_removed?: boolean;
    };
    voice_id?: string;
  };

  const voiceId = json.data?.voice_id ?? json.voice_id;
  if (!voiceId || typeof voiceId !== "string") {
    throw new SarvamApiError("Sarvam did not return a voice_id", 502, {
      code: "MISSING_VOICE_ID",
      requestId,
    });
  }

  return {
    voiceId,
    referenceText: json.data?.reference_text,
    backgroundNoiseRemoved: json.data?.background_noise_removed,
  };
}

export async function deleteVoice(voiceId: string): Promise<void> {
  const safeId = encodeURIComponent(voiceId);
  const { response, requestId } = await sarvamFetch(`/voices/delete/${safeId}`, {
    method: "DELETE",
    timeoutMs: CONFIG.timeouts.voiceDelete,
    label: "voices.delete",
  });

  // Treat 204/200/404 as gone so local cleanup always succeeds.
  if (response.status === 204 || response.status === 200 || response.status === 404) {
    return;
  }

  throw await readSarvamError(response, "Failed to delete cloned voice", requestId);
}

export async function speakInClonedVoice(params: {
  voiceId: string;
  text: string;
  language: LanguageCode;
  outputAudioCodec?: "wav" | "mp3" | "opus" | "flac";
}): Promise<{ audioB64: string; requestId?: string }> {
  const trimmedText = params.text.trim().slice(0, 1000);
  if (!trimmedText) {
    throw new SarvamApiError("Cannot synthesize empty text", 400, { code: "EMPTY_TEXT" });
  }

  // Verified 2026-12-24: /voices/clone expects multipart/form-data and does NOT expose a `pace` field.
  const form = new FormData();
  form.append("voice_id", params.voiceId);
  form.append("text", trimmedText);
  form.append("language_code", toSarvamLanguageCode(params.language));
  form.append("output_audio_codec", params.outputAudioCodec ?? "wav");

  const { response, requestId } = await sarvamFetch("/voices/clone", {
    method: "POST",
    body: form,
    timeoutMs: CONFIG.timeouts.voiceClone,
    label: "voices.clone",
  });

  if (!response.ok) {
    throw await readSarvamError(response, "Failed to synthesize cloned speech", requestId);
  }

  const json = (await response.json()) as {
    audio_b64?: string;
    request_id?: string;
  };

  if (!json.audio_b64 || typeof json.audio_b64 !== "string") {
    throw new SarvamApiError("Sarvam did not return audio_b64", 502, {
      code: "MISSING_AUDIO",
      requestId: json.request_id ?? requestId,
    });
  }

  return {
    audioB64: json.audio_b64,
    requestId: json.request_id ?? requestId,
  };
}
