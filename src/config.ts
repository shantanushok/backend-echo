import "dotenv/config";

function parseTrustProxy(): number | false {
  const raw = process.env.TRUST_PROXY?.trim().toLowerCase();
  if (raw) {
    if (raw === "true") return 1;
    if (raw === "false") return false;
    const hops = Number(raw);
    if (Number.isInteger(hops) && hops >= 0) return hops === 0 ? false : hops;
  }
  return process.env.RENDER === "true" ? 1 : false;
}

export const CONFIG = {
  host: process.env.HOST || "127.0.0.1",
  port: Number.isFinite(Number(process.env.PORT)) && Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 8787,
  sarvamBaseUrl: (process.env.SARVAM_BASE_URL || "https://api.sarvam.ai").replace(/\/+$/, ""),
  extensionOrigin: process.env.EXTENSION_ORIGIN || "",
  apiToken: process.env.ECHO_API_TOKEN?.trim() || "",
  databaseUrl: process.env.DATABASE_URL?.trim() || "",
  databaseSslCa: process.env.DATABASE_SSL_CA?.trim() || "",
  supabaseUrl: (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, ""),
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY?.trim() || "",
  trustProxy: parseTrustProxy(),

  // Model IDs (verified against Sarvam API docs 2026-12-24)
  models: {
    prism: "sarvam-prism",
    stt: "saaras:v4",
    chat: "sarvam-105b-conversations",
    tts: "bulbul:v3",
  },

  // Decision thresholds (single config file — tune via eval/)
  thresholds: {
    driftTrigger: 0.65,
    solidAccept: 0.6,
    weakReject: 0.6,
    repeatedReject: 0.7,
  },

  // Timeouts (ms)
  timeouts: {
    classify: 3000,
    followUp: 4500,
    stt: 15000,
    voiceClone: 15000,
    tts: 15000,
    voiceCreate: 25000,
    voiceDelete: 10000,
    judgePrism: 5000,
    supabase: 5000,
  },

  // Upload and safety limits
  maxUploadBytes: 10 * 1024 * 1024, // 10 MB
  rateLimitWindowMs: 60 * 1000,
  rateLimitMaxRequests: 180,
} as const;

export function getSarvamApiKey(): string {
  const key = process.env.SARVAM_API_KEY?.trim();
  if (!key || key === "your_sarvam_api_key_here") {
    throw new Error("SARVAM_API_KEY is not configured in .env");
  }
  return key;
}

export function isSarvamConfigured(): boolean {
  const key = process.env.SARVAM_API_KEY?.trim();
  return Boolean(key && key !== "your_sarvam_api_key_here");
}

export function isSupabaseAuthConfigured(): boolean {
  return Boolean(CONFIG.supabaseUrl && CONFIG.supabaseAnonKey);
}

export function isSupabaseConfigured(): boolean {
  return Boolean(CONFIG.databaseUrl && isSupabaseAuthConfigured());
}
