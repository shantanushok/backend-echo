import { CONFIG } from "../config.js";
import { readSarvamError, sarvamFetch } from "./client.js";

export type TranscribeResult = {
  transcript: string;
  languageCode?: string;
  requestId?: string;
};

export async function transcribeAudio(params: {
  buffer: Buffer;
  filename: string;
  mimeType: string;
}): Promise<TranscribeResult> {
  const form = new FormData();
  const blob = new Blob([new Uint8Array(params.buffer)], {
    type: params.mimeType || "audio/webm",
  });
  form.append("file", blob, params.filename || "excuse.webm");
  form.append("model", CONFIG.models.stt);
  form.append("mode", "codemix");
  form.append("language_code", "unknown");

  const { response, requestId } = await sarvamFetch("/speech-to-text", {
    method: "POST",
    body: form,
    timeoutMs: CONFIG.timeouts.stt,
    label: "speech-to-text",
  });

  if (!response.ok) {
    throw await readSarvamError(response, "Speech transcription failed", requestId);
  }

  const json = (await response.json()) as {
    transcript?: string;
    language_code?: string;
    request_id?: string;
  };

  return {
    transcript: (json.transcript ?? "").trim(),
    languageCode: json.language_code,
    requestId: json.request_id ?? requestId,
  };
}
