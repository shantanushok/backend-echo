import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import http from "node:http";
import { resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { isLikelyAudioBuffer } from "../src/audio.js";
import { getLine } from "../src/lines.js";
import { decideVerdict } from "../src/routes/judge.js";

const MOCK_PORT = 18891;
const SERVER_PORT = 18892;
const SERVER_URL = `http://127.0.0.1:${SERVER_PORT}`;

// Minimal valid 12-byte WAV header for audio upload validation tests.
const WAV_BYTES = Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt ", "binary");

type MockMode =
  | "normal"
  | "empty_prism_probs"
  | "nan_prism_probs"
  | "clone_404"
  | "stt_tamil"
  | "stt_english_in_hinglish";

let mockMode: MockMode = "normal";
let mockServer: http.Server;
let serverProc: ChildProcess;
let lastChatLang = "";
let lastTtsLang = "";
let lastTtsPath = "";
let lastPrismState: Record<string, unknown> = {};

function makeMockServer(): http.Server {
  return http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);

    res.setHeader("Content-Type", "application/json");

    if (req.url === "/v2/systemone") {
      if (mockMode === "empty_prism_probs") {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            answers: {
              tab: { type: "choice", choice: "drifting", confidence: 0.9, probabilities: {} },
              quality: { type: "choice", choice: "solid", confidence: 0.9, probabilities: {} },
            },
          })
        );
        return;
      }
      if (mockMode === "nan_prism_probs") {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            answers: {
              tab: {
                type: "choice",
                choice: "drifting",
                confidence: 0.9,
                probabilities: { drifting: "oops" },
              },
              quality: {
                type: "choice",
                choice: "solid",
                confidence: 0.9,
                probabilities: { solid: "oops", vague: null, weak: "bad" },
              },
            },
          })
        );
        return;
      }

      const parsed = JSON.parse(body.toString("utf8")) as {
        state?: Record<string, unknown>;
        questions?: { tab?: unknown };
      };
      lastPrismState = parsed.state ?? {};
      if (parsed.questions?.tab) {
        res.writeHead(200);
        res.end(
          JSON.stringify({
            answers: {
              tab: {
                type: "choice",
                choice: "drifting",
                confidence: 0.9,
                probabilities: { on_task: 0.05, unsure: 0.05, drifting: 0.9 },
              },
            },
          })
        );
        return;
      }

      res.writeHead(200);
      res.end(
        JSON.stringify({
          answers: {
            quality: {
              type: "choice",
              choice: "weak",
              confidence: 0.8,
              probabilities: { solid: 0.1, vague: 0.15, weak: 0.75 },
            },
            repeated: { type: "noul", noul: 0.1 },
          },
        })
      );
      return;
    }

    if (req.url === "/speech-to-text") {
      res.writeHead(200);
      if (mockMode === "stt_tamil") {
        res.end(JSON.stringify({ transcript: "இப்போது முடிக்கிறேன்", language_code: "ta-IN" }));
      } else if (mockMode === "stt_english_in_hinglish") {
        res.end(JSON.stringify({ transcript: "Just checking docs", language_code: "en-IN" }));
      } else {
        res.end(JSON.stringify({ transcript: "Just one video", language_code: "en-IN" }));
      }
      return;
    }

    if (req.url === "/v2/chat/completions") {
      const parsed = JSON.parse(body.toString("utf8")) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userContent = parsed.messages?.find((m) => m.role === "user")?.content ?? "{}";
      const userJson = JSON.parse(userContent) as { language?: string };
      lastChatLang = userJson.language ?? "";

      const line =
        lastChatLang === "ta-IN"
          ? "சரி... இந்த தடவை நிறுத்திட்டு வேலைக்கு திரும்பு!"
          : lastChatLang === "hinglish"
            ? "अरे... ये excuse नहीं चलेगा, tab बंद कर रहा हूँ।"
            : "Nope... closing this tab now.";
      res.writeHead(200);
      res.end(JSON.stringify({ choices: [{ message: { content: line } }] }));
      return;
    }

    if (req.url === "/voices/clone") {
      lastTtsPath = req.url;
      if (mockMode === "clone_404") {
        res.writeHead(404);
        res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Voice missing" } }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ audio_b64: "UklGRg==", request_id: "req-clone" }));
      return;
    }

    if (req.url === "/text-to-speech") {
      lastTtsPath = req.url;
      const parsed = JSON.parse(body.toString("utf8")) as { language_code?: string };
      lastTtsLang = parsed.language_code ?? "";
      res.writeHead(200);
      res.end(JSON.stringify({ audios: ["UklGRg=="], request_id: "req-bulbul" }));
      return;
    }

    if (req.url === "/voices/create") {
      res.writeHead(200);
      res.end(JSON.stringify({ data: { voice_id: "mock-voice-123" } }));
      return;
    }

    if (req.url?.startsWith("/voices/delete/")) {
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "not found" }));
  });
}

before(async () => {
  mockServer = makeMockServer();
  await new Promise<void>((r) => mockServer.listen(MOCK_PORT, "127.0.0.1", r));

  const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
  const entry = resolve(process.cwd(), "src/index.ts");
  serverProc = spawn(process.execPath, [tsxCli, entry], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(SERVER_PORT),
      SARVAM_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
      SARVAM_API_KEY: "test-key-offline",
      EXTENSION_ORIGIN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${SERVER_URL}/api/health`);
      if (r.ok) return;
    } catch {
      // Wait for startup.
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Timed out waiting for test server");
});

after(() => {
  serverProc?.kill();
  mockServer?.close();
});

describe("pure helpers", () => {
  test("lines.ts does not interpret $& or $$ in task names", () => {
    assert.match(getLine("opening1", "en-IN", "fix $& bug"), /fix \$& bug/);
    assert.match(getLine("opening1", "en-IN", "save $$ cost"), /save \$\$ cost/);
  });

  test("isLikelyAudioBuffer accepts audio headers and rejects text", () => {
    assert.equal(isLikelyAudioBuffer(WAV_BYTES), true);
    assert.equal(isLikelyAudioBuffer(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01])), true);
    assert.equal(isLikelyAudioBuffer(Buffer.from("definitely not audio")), false);
  });

  test("decideVerdict respects round-1 probe and independent repeat precedence", () => {
    assert.deepEqual(
      decideVerdict({ pSolid: 0.2, pWeak: 0.2, pRepeated: 0.1, round: 1 }),
      { verdict: "probe", repeated: false }
    );
    assert.deepEqual(
      decideVerdict({ pSolid: 0.2, pWeak: 0.1, pRepeated: 0.8, round: 1 }),
      { verdict: "reject", repeated: true }
    );
    // Solid-sounding recycled excuses must still be rejected as repeats.
    assert.deepEqual(
      decideVerdict({ pSolid: 0.9, pWeak: 0.05, pRepeated: 0.8, round: 1 }),
      { verdict: "reject", repeated: true }
    );
  });
});

describe("server error handling and reliability", () => {
  test("malformed and oversized JSON return 400 and 413 instead of 500", async () => {
    const bad = await fetch(`${SERVER_URL}/api/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not json",
    });
    assert.equal(bad.status, 400);

    const big = await fetch(`${SERVER_URL}/api/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "x".repeat(300_000), tab: { host: "youtube.com", title: "x" } }),
    });
    assert.equal(big.status, 413);
  });

  test("default CORS rejects arbitrary localhost origins on mutating /api/voice routes", async () => {
    const del = await fetch(`${SERVER_URL}/api/voice/abc123`, {
      method: "DELETE",
      headers: { Origin: "http://localhost:9999" },
    });
    assert.equal(del.status, 403);

    const health = await fetch(`${SERVER_URL}/api/health`, {
      headers: { Origin: "http://localhost:9999" },
    });
    assert.equal(health.status, 200);
  });

  test("non-audio uploads are rejected with 400 on /api/voice and /api/judge", async () => {
    const vForm = new FormData();
    vForm.append("consent", "true");
    vForm.append("file", new Blob(["not audio"], { type: "text/plain" }), "notes.txt");
    const vRes = await fetch(`${SERVER_URL}/api/voice`, { method: "POST", body: vForm });
    assert.equal(vRes.status, 400);

    const jForm = new FormData();
    jForm.append("task", "code");
    jForm.append("tab", JSON.stringify({ host: "youtube.com", title: "x" }));
    jForm.append("voiceSource", "bulbul");
    jForm.append("speaker", "shubh");
    jForm.append("file", new Blob(["not audio"], { type: "audio/wav" }), "spoof.wav");
    const jRes = await fetch(`${SERVER_URL}/api/judge`, { method: "POST", body: jForm });
    assert.equal(jRes.status, 400);
  });

  test("malformed and empty Prism probabilities fail open on /api/classify and round-2 /api/judge", async () => {
    for (const mode of ["empty_prism_probs", "nan_prism_probs"] as const) {
      mockMode = mode;

      const cRes = await fetch(`${SERVER_URL}/api/classify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task: "code", tab: { host: "youtube.com", title: "gaming" } }),
      });
      const cJson = (await cRes.json()) as { label: string; pDrift: number; fallback?: boolean };
      assert.equal(cJson.label, "on_task");
      assert.equal(cJson.pDrift, 0);
      assert.equal(cJson.fallback, true);

      const jForm = new FormData();
      jForm.append("task", "code");
      jForm.append("tab", JSON.stringify({ host: "youtube.com", title: "docs" }));
      jForm.append("round", "2");
      jForm.append("voiceSource", "bulbul");
      jForm.append("speaker", "shubh");
      jForm.append("typedExcuse", "Checking refresh token flow");
      const jRes = await fetch(`${SERVER_URL}/api/judge`, { method: "POST", body: jForm });
      const jJson = (await jRes.json()) as { verdict: string; fallback?: boolean };
      assert.equal(jJson.verdict, "accept");
      assert.equal(jJson.fallback, true);
    }
    mockMode = "normal";
  });

  test("0-byte audio on /api/judge still triggers empty-retry probe then reject", async () => {
    const f1 = new FormData();
    f1.append("task", "code");
    f1.append("tab", JSON.stringify({ host: "youtube.com", title: "x" }));
    f1.append("voiceSource", "bulbul");
    f1.append("speaker", "shubh");
    f1.append("file", new Blob([], { type: "audio/webm" }), "empty.webm");
    const r1 = (await (await fetch(`${SERVER_URL}/api/judge`, { method: "POST", body: f1 })).json()) as {
      verdict: string;
      needsRepeat?: boolean;
    };
    assert.equal(r1.verdict, "probe");
    assert.equal(r1.needsRepeat, true);

    const f2 = new FormData();
    f2.append("task", "code");
    f2.append("tab", JSON.stringify({ host: "youtube.com", title: "x" }));
    f2.append("voiceSource", "bulbul");
    f2.append("speaker", "shubh");
    f2.append("emptyRetry", "true");
    f2.append("file", new Blob([], { type: "audio/webm" }), "empty.webm");
    const r2 = (await (await fetch(`${SERVER_URL}/api/judge`, { method: "POST", body: f2 })).json()) as {
      verdict: string;
    };
    assert.equal(r2.verdict, "reject");
  });

  test("dead cloned voice falls back to Bulbul v3 with fallbackVoice flag", async () => {
    mockMode = "clone_404";
    const res = await fetch(`${SERVER_URL}/api/opening`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        voiceSource: "clone",
        voiceId: "deleted_voice_123",
        language: "en-IN",
        task: "fix login",
        tab: { host: "youtube.com", title: "gaming" },
      }),
    });
    const json = (await res.json()) as { audioB64: string; fallback: boolean; fallbackVoice?: boolean };
    assert.equal(res.status, 200);
    assert.equal(json.fallback, false);
    assert.equal(json.fallbackVoice, true);
    assert.equal(lastTtsPath, "/text-to-speech");
    assert.ok(json.audioB64.length > 0);
    mockMode = "normal";
  });

  test("Saaras language_code adapts reply language in en-IN sessions without breaking Hinglish", async () => {
    mockMode = "stt_tamil";
    const f1 = new FormData();
    f1.append("task", "code");
    f1.append("language", "en-IN");
    f1.append("tab", JSON.stringify({ host: "youtube.com", title: "gaming" }));
    f1.append("voiceSource", "bulbul");
    f1.append("speaker", "shubh");
    f1.append("file", new Blob([WAV_BYTES], { type: "audio/wav" }), "excuse.wav");
    const r1 = (await (await fetch(`${SERVER_URL}/api/judge`, { method: "POST", body: f1 })).json()) as {
      detectedLanguage?: string;
    };
    assert.equal(r1.detectedLanguage, "ta-IN");
    assert.equal(lastChatLang, "ta-IN");
    assert.equal(lastTtsLang, "ta-IN");

    mockMode = "stt_english_in_hinglish";
    const f2 = new FormData();
    f2.append("task", "code");
    f2.append("language", "hinglish");
    f2.append("tab", JSON.stringify({ host: "youtube.com", title: "gaming" }));
    f2.append("voiceSource", "bulbul");
    f2.append("speaker", "shubh");
    f2.append("file", new Blob([WAV_BYTES], { type: "audio/wav" }), "excuse.wav");
    const r2 = (await (await fetch(`${SERVER_URL}/api/judge`, { method: "POST", body: f2 })).json()) as {
      detectedLanguage?: string;
    };
    assert.equal(r2.detectedLanguage, "en-IN");
    assert.equal(lastChatLang, "hinglish");
    assert.equal(lastTtsLang, "hi-IN");
    mockMode = "normal";
  });

  test("health exposes capabilities and classify supports granularity + sanitized windowTitle", async () => {
    const hJson = (await (await fetch(`${SERVER_URL}/api/health`)).json()) as {
      ok: boolean;
      capabilities?: string[];
    };
    assert.equal(hJson.ok, true);
    assert.ok(hJson.capabilities?.includes("granularity"));
    assert.ok(hJson.capabilities?.includes("windowTitle"));
    assert.ok(hJson.capabilities?.includes("judgeFallbackFlag"));

    await fetch(`${SERVER_URL}/api/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task: "Read docs",
        granularity: "application",
        tab: {
          host: "chrome.exe",
          title: "Google Chrome",
          windowTitle: "YouTube\u202E - Google Chrome",
        },
      }),
    });
    assert.equal(lastPrismState.granularity, "application");
    assert.equal(lastPrismState.app_identifier, "chrome.exe");
    assert.equal(lastPrismState.app_name, "Google Chrome");
    assert.equal(lastPrismState.window_title, "YouTube - Google Chrome");

    await fetch(`${SERVER_URL}/api/classify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        task: "Read docs",
        tab: { host: "youtube.com", title: "Cat video" },
      }),
    });
    assert.equal(lastPrismState.granularity, undefined);
    assert.equal(lastPrismState.host, "youtube.com");
    assert.equal(lastPrismState.page_title, "Cat video");
  });

  test("judgeExcuseWithPrism sanitizes control and bidi chars across all text fields", async () => {
    const jForm = new FormData();
    jForm.append("task", "Finish\u0000 report\u202E");
    jForm.append(
      "tab",
      JSON.stringify({ host: "youtube.com\u2066", title: "Docs\n\u202E Video" })
    );
    jForm.append("round", "2");
    jForm.append("voiceSource", "bulbul");
    jForm.append("speaker", "shubh");
    jForm.append("typedExcuse", "Checking\tAPI\u202E docs");
    jForm.append("firstExcuse", "Need\u0007 reference\u2069");
    jForm.append("probeQuestion", "Which\u202B section?\u0000");
    jForm.append(
      "history",
      JSON.stringify([
        { at: 1, text: "Earlier\u202E excuse\nline", host: "youtube.com", verdict: "probe" },
        { at: 2, text: "\u0000\u202E", host: "youtube.com", verdict: "reject" },
      ])
    );

    const res = await fetch(`${SERVER_URL}/api/judge`, { method: "POST", body: jForm });
    assert.equal(res.status, 200);
    assert.equal(lastPrismState.task, "Finish report");
    assert.equal(lastPrismState.host, "youtube.com");
    assert.equal(lastPrismState.page_title, "Docs Video");
    assert.equal(lastPrismState.excuse, "Checking API docs");
    assert.equal(lastPrismState.first_excuse, "Need reference");
    assert.equal(lastPrismState.probe_question, "Which section?");
    assert.deepEqual(lastPrismState.previous_excuses, ["Earlier excuse line"]);
  });

  test("ECHO_API_TOKEN enforces Bearer auth while keeping /api/health and /api/health/ open and rate-limiting 401s", async () => {
    const authPort = 18893;
    const authUrl = `http://127.0.0.1:${authPort}`;
    const tsxCli = resolve(process.cwd(), "node_modules/tsx/dist/cli.mjs");
    const entry = resolve(process.cwd(), "src/index.ts");
    const proc = spawn(process.execPath, [tsxCli, entry], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(authPort),
        SARVAM_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
        SARVAM_API_KEY: "test-key-offline",
        ECHO_API_TOKEN: "secret-echo-token-123",
        TRUST_PROXY: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderrBuf = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });
    try {
      let ready = false;
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(`${authUrl}/api/health`);
          if (r.ok) {
            ready = true;
            break;
          }
        } catch {
          // Wait for startup.
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(ready, true);

      const healthSlash = await fetch(`${authUrl}/api/health/`);
      assert.equal(healthSlash.status, 200);

      const noAuth = await fetch(`${authUrl}/api/classify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task: "code", tab: { host: "youtube.com", title: "x" } }),
      });
      assert.equal(noAuth.status, 401);
      assert.ok(noAuth.headers.get("ratelimit-limit"));
      assert.ok(noAuth.headers.get("ratelimit-remaining"));

      const wrongAuth = await fetch(`${authUrl}/api/classify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong",
        },
        body: JSON.stringify({ task: "code", tab: { host: "youtube.com", title: "x" } }),
      });
      assert.equal(wrongAuth.status, 401);

      const okAuth = await fetch(`${authUrl}/api/classify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-echo-token-123",
          "X-Forwarded-For": "203.0.113.10",
        },
        body: JSON.stringify({ task: "code", tab: { host: "youtube.com", title: "x" } }),
      });
      assert.equal(okAuth.status, 200);
      assert.equal(stderrBuf.includes("ERR_ERL_"), false);
    } finally {
      proc.kill();
    }
  });
});
