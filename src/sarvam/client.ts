import { CONFIG, getSarvamApiKey } from "../config.js";

export class SarvamApiError extends Error {
  status: number;
  code?: string;
  requestId?: string;
  details?: unknown;

  constructor(message: string, status: number, options?: { code?: string; requestId?: string; details?: unknown }) {
    super(message);
    this.name = "SarvamApiError";
    this.status = status;
    this.code = options?.code;
    this.requestId = options?.requestId;
    this.details = options?.details;
  }
}

export async function sarvamFetch(
  path: string,
  init: RequestInit & { timeoutMs: number; label: string }
): Promise<{ response: Response; requestId?: string }> {
  const { timeoutMs, label, headers: rawHeaders, ...rest } = init;
  const apiKey = getSarvamApiKey();
  const url = `${CONFIG.sarvamBaseUrl}${path}`;

  const headers = new Headers(rawHeaders);
  headers.set("api-subscription-key", apiKey);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fetch(url, {
      ...rest,
      headers,
      signal: controller.signal,
    });
    const elapsedMs = Date.now() - startedAt;
    const headerReqId =
      response.headers.get("x-request-id") ||
      response.headers.get("request-id") ||
      undefined;

    // Log ONLY label, status, latency, and request id — never keys, transcripts, titles, or audio.
    console.info(`[sarvam] ${label} status=${response.status} ms=${elapsedMs}${headerReqId ? ` req=${headerReqId}` : ""}`);

    return { response, requestId: headerReqId };
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    if (err instanceof Error && err.name === "AbortError") {
      console.warn(`[sarvam] ${label} timeout ms=${elapsedMs}`);
      throw new SarvamApiError(`Sarvam ${label} timed out after ${timeoutMs}ms`, 504, {
        code: "TIMEOUT",
      });
    }
    console.warn(`[sarvam] ${label} network_error ms=${elapsedMs}`);
    throw new SarvamApiError(`Sarvam ${label} network error`, 502, {
      code: "NETWORK_ERROR",
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function readSarvamError(response: Response, fallbackMessage: string, headerReqId?: string): Promise<SarvamApiError> {
  let code: string | undefined;
  let requestId = headerReqId;
  let details: unknown;
  let message = fallbackMessage;

  try {
    const text = await response.text();
    if (text) {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed.request_id === "string") requestId = parsed.request_id;
      const errObj = (parsed.error && typeof parsed.error === "object"
        ? (parsed.error as Record<string, unknown>)
        : parsed) as Record<string, unknown>;

      if (typeof errObj.code === "string") code = errObj.code;
      if (typeof errObj.message === "string") message = errObj.message;
      if (Array.isArray(parsed.failure_reasons)) {
        details = parsed.failure_reasons;
      } else if (Array.isArray(errObj.failure_reasons)) {
        details = errObj.failure_reasons;
      } else if (typeof errObj.detail === "string" || Array.isArray(errObj.detail)) {
        details = errObj.detail;
      }
    }
  } catch {
    // Keep generic fallback message if body is not JSON.
  }

  return new SarvamApiError(message, response.status, { code, requestId, details });
}
