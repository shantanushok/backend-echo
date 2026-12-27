import type { Request } from "express";
import type { FileFilterCallback } from "multer";

export class UnsupportedAudioError extends Error {
  status = 400;
  code = "UNSUPPORTED_AUDIO";

  constructor(message = "Unsupported audio format") {
    super(message);
    this.name = "UnsupportedAudioError";
  }
}

const ALLOWED_EXACT_MIMES = new Set([
  "video/webm",
  "video/ogg",
  "video/mp4",
  "application/octet-stream",
  "application/ogg",
]);

export function isAllowedAudioMime(mimeType: string | undefined): boolean {
  if (!mimeType) return true;
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!normalized) return true;
  return normalized.startsWith("audio/") || ALLOWED_EXACT_MIMES.has(normalized);
}

export function audioFileFilter(
  _req: Request,
  file: Express.Multer.File,
  cb: FileFilterCallback
): void {
  if (!isAllowedAudioMime(file.mimetype)) {
    cb(new UnsupportedAudioError("Unsupported audio MIME type"));
    return;
  }
  cb(null, true);
}

/**
 * Checks leading container/frame magic bytes for formats accepted by browsers and Sarvam APIs:
 * WAV, WebM/EBML, Ogg, FLAC, MP3 (ID3 or frame sync), ADTS AAC, MP4/M4A, AMR, and AIFF.
 */
export function isLikelyAudioBuffer(buffer: Buffer): boolean {
  if (buffer.length < 4) return false;

  const b0 = buffer[0]!;
  const b1 = buffer[1]!;
  const b2 = buffer[2]!;
  const b3 = buffer[3]!;

  // WAV: "RIFF"...."WAVE"
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WAVE"
  ) {
    return true;
  }

  // AIFF/AIFC: "FORM"...."AIFF" | "AIFC"
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "FORM") {
    const formType = buffer.toString("ascii", 8, 12);
    if (formType === "AIFF" || formType === "AIFC") return true;
  }

  // WebM / Matroska (EBML header)
  if (b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3) {
    return true;
  }

  // Ogg
  if (buffer.toString("ascii", 0, 4) === "OggS") {
    return true;
  }

  // FLAC
  if (buffer.toString("ascii", 0, 4) === "fLaC") {
    return true;
  }

  // MP3 with ID3 tag
  if (b0 === 0x49 && b1 === 0x44 && b2 === 0x33) {
    return true;
  }

  // MP3 MPEG audio frame sync / ADTS AAC frame sync
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0) {
    return true;
  }

  // MP4 / M4A container ("ftyp" at byte offset 4)
  if (buffer.length >= 8 && buffer.toString("ascii", 4, 8) === "ftyp") {
    return true;
  }

  // AMR
  if (buffer.length >= 5 && buffer.toString("ascii", 0, 5) === "#!AMR") {
    return true;
  }

  return false;
}
