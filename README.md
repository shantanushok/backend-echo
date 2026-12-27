# Echo Backend (`backend-echo`)

Standalone Express + TypeScript backend powering all three Echo clients:
- **Android Flutter app** (`app-echo`) — sends `granularity: "application"`
- **Windows Flutter desktop app** (`app-echo`) — sends `granularity: "application"` with optional sanitized `windowTitle` (and `tab` via Chrome bridge)
- **Chrome MV3 extension** (`extension-echo`) — omits `granularity` for tab-level classification

Keeps `SARVAM_API_KEY` strictly server-side.

## Quick start

```bash
npm install
cp .env.example .env
# Edit .env and add SARVAM_API_KEY (never commit .env)
npm run dev
```

Default bind: `http://127.0.0.1:8787` (check `GET /api/health`).

## Scripts

```bash
npm run typecheck    # tsc --noEmit
npm run build        # tsc -p tsconfig.json -> dist/
npm start            # node dist/index.js
npm test             # tsx --test tests/reliability.test.ts (offline mock Sarvam)
npm run smoke:voice  # live voice smoke script
```

## Endpoints

See [API_JSON_BODIES.md](./API_JSON_BODIES.md) for full request/response shapes:
- `GET /api/health` — returns `{ ok, sarvamConfigured, capabilities }`
- `GET /api/voice/defaults`
- `POST /api/voice/preview`
- `POST /api/voice` (multipart, requires `consent: "true"` and valid audio magic bytes)
- `DELETE /api/voice/:id`
- `POST /api/classify` (supports optional `granularity` and `tab.windowTitle`)
- `POST /api/opening` (falls back to Bulbul v3 with `fallbackVoice: true` if a clone fails)
- `POST /api/judge` (multipart, `fallback: true` on STT/Prism outage accept, independent repeat detection, dynamic STT `detectedLanguage` adaptation, `.wav` MIME inference)

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `SARVAM_API_KEY` | *(required)* | Server-side Sarvam API key (keep only in `.env`) |
| `HOST` | `127.0.0.1` | Bind host |
| `PORT` | `8787` | Listen port |
| `EXTENSION_ORIGIN` | *(unset)* | Optional exact `chrome-extension://<id>` CORS lock |
| `ECHO_API_TOKEN` | *(unset)* | Optional Bearer secret required on `/api/*` (except `/api/health`) |
| `TRUST_PROXY` | `false` (`1` when `RENDER=true`) | Trusted reverse-proxy hop count for `X-Forwarded-For` / rate limiting |
| `SARVAM_BASE_URL` | `https://api.sarvam.ai` | Upstream Sarvam base URL |

## Deploy on Render

Includes a [render.yaml](./render.yaml) Blueprint:
- **Build Command:** `npm ci --include=dev && npm run build` (`--include=dev` keeps TypeScript available under `NODE_ENV=production`)
- **Start Command:** `npm start`
- **Health Check Path:** `/api/health`
- **Required env var:** `SARVAM_API_KEY` (set in Render; `HOST=0.0.0.0`, `TRUST_PROXY=1`, and `NODE_VERSION=22.16.0` are preconfigured)
- **Optional env vars:** `EXTENSION_ORIGIN` (lock CORS to your unpacked extension ID) and `ECHO_API_TOKEN` (note: keep unset while the Chrome extension sends no Bearer header)
- **Free plan note:** Render free web services spin down after 15 minutes idle (~30–50s cold start on the next request).

## Origin & changes

Seeded from `Shriraj888/Echo/server` (audio magic-byte validation, dead-clone Bulbul fallback, Saaras language adaptation, strict Prism probability validation, mutating-route CORS tightening, JSON/upload error handlers, `lines.ts` replacer fix, and offline reliability tests) with cross-platform Echo additions merged in (`granularity`, `windowTitle`, `ECHO_API_TOKEN`, independent repeat detection, `fallback: true`, `.wav` MIME inference, and input sanitization/caps). Cross-repo extension drift tests were decoupled into `extension-echo`.
