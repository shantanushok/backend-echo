/**
 * Day 1 smoke test: create a cloned voice from a local WAV, speak 3 English and 3 Hindi lines,
 * write output clips to server/smoke-output/ (gitignored) so you can listen to them.
 *
 * Usage:
 *   npm run smoke:voice -- path/to/sample.wav [en-IN|hi-IN]
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { SMOKE_TEST_LINES } from "../src/lines.js";
import { createVoice, speakInClonedVoice } from "../src/sarvam/voice.js";
import { isLanguageCode, LANGUAGE_CODES, type LanguageCode } from "../src/types.js";

async function main() {
  const samplePath = process.argv[2];
  const langArg = process.argv[3] || "en-IN";
  const allFlag = process.argv.includes("--all");

  if (!samplePath) {
    console.error(`Usage: npm run smoke:voice -- <path-to-10-15s-wav> [${LANGUAGE_CODES.join("|")}] [--all]`);
    process.exit(1);
  }
  if (!isLanguageCode(langArg)) {
    console.error(`Language must be one of: ${LANGUAGE_CODES.join(", ")}`);
    process.exit(1);
  }

  const buffer = await readFile(samplePath);
  console.log(`Uploading reference sample (${buffer.byteLength} bytes, lang=${langArg})...`);

  const created = await createVoice({
    buffer,
    filename: basename(samplePath),
    mimeType: "audio/wav",
    language: langArg,
    name: `echo-smoke-${Date.now()}`,
  });

  console.log("Voice created successfully.");
  if (created.referenceText) {
    console.log("Auto transcript received (length:", created.referenceText.length, "chars)");
  }

  const outDir = join(process.cwd(), "smoke-output");
  await mkdir(outDir, { recursive: true });

  const targets: readonly LanguageCode[] = allFlag ? LANGUAGE_CODES : ["en-IN", "hi-IN", "hinglish"];
  for (const lang of targets) {
    const lines = SMOKE_TEST_LINES[lang];
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!;
      console.log(`Synthesizing [${lang}] #${i + 1}: ${text}`);
      const res = await speakInClonedVoice({
        voiceId: created.voiceId,
        text,
        language: lang,
        outputAudioCodec: "wav",
      });
      const outFile = join(outDir, `${lang}-${i + 1}.wav`);
      await writeFile(outFile, Buffer.from(res.audioB64, "base64"));
      console.log(`  saved -> ${outFile}`);
    }
  }

  console.log("\nDone! Listen to the files in server/smoke-output/.");
  console.log("Remember to delete the smoke test voice when done.");
}

main().catch((err) => {
  console.error("Smoke test failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
