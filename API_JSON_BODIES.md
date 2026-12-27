# Backend API JSON Bodies (`backend-echo`)

Extracted from the Express backend in `src/`.

- **Default Base URL:** `http://127.0.0.1:8787` (`HOST` / `PORT` in `src/config.ts`)
- **JSON body limit:** `256kb` (`express.json({ limit: "256kb" })`)
- **File upload limit (`multer`):** `10 MB` (`10 * 1024 * 1024` bytes), max `1` file, field name `file`
- **Audio upload validation (`src/audio.ts`):** checks MIME type in `audioFileFilter` and leading magic bytes in `isLikelyAudioBuffer` (WAV, AIFF/AIFC, WebM/EBML, Ogg, FLAC, MP3 ID3/frame sync, ADTS AAC, MP4/M4A, AMR)
- **Rate limit (`/api`):** `180` requests per `60000 ms` per IP (`standardHeaders: true`, `legacyHeaders: false`); runs **before** Bearer auth so unauthenticated `401` responses are also rate-limited
- **Optional Bearer auth (`ECHO_API_TOKEN`):** when set in `.env`, all `/api/*` routes except `/api/health` and `/api/health/` (case-insensitive) require `Authorization: Bearer <ECHO_API_TOKEN>`
- **`X-Powered-By` header:** disabled (`app.disable("x-powered-by")`)

## Endpoints Overview

| Method | Path | Request Type | Source File |
| :--- | :--- | :--- | :--- |
| `GET` | `/api/health` | None | `src/routes/health.ts` |
| `GET` | `/api/voice/defaults` | None | `src/routes/voice.ts` |
| `POST` | `/api/voice/preview` | `application/json` | `src/routes/voice.ts` |
| `POST` | `/api/voice` | `multipart/form-data` | `src/routes/voice.ts` |
| `DELETE` | `/api/voice/:id` | Path param only | `src/routes/voice.ts` |
| `POST` | `/api/classify` | `application/json` | `src/routes/classify.ts` |
| `POST` | `/api/opening` | `application/json` | `src/routes/opening.ts` |
| `POST` | `/api/judge` | `multipart/form-data` (with JSON-encoded string fields) | `src/routes/judge.ts` |

---

## Global Middleware & Error JSON Bodies (`src/index.ts`)

Middleware runs in this order:
1. CORS & Origin guard
2. Rate limiter (`/api`)
3. Optional Bearer auth (`/api`, exempting `/api/health` and `/api/health/`)
4. `express.json({ limit: "256kb" })`
5. Route handlers
6. Global error handler

### Origin guard — `403 Forbidden`

When an `Origin` header is present:
- If `EXTENSION_ORIGIN` is set in `.env`, only an exact match against `EXTENSION_ORIGIN` is allowed.
- If `EXTENSION_ORIGIN` is unset:
  - Any `chrome-extension://` origin is allowed.
  - Any `http://localhost:*` or `http://127.0.0.1:*` origin is allowed **except** on mutating `/api/voice` routes (`POST /api/voice` and `DELETE /api/voice/:id`; `POST /api/voice/preview` remains allowed).
- Requests without an `Origin` header (e.g. desktop/mobile clients, eval runner, `curl`) are allowed.
- Allowed responses set `Access-Control-Allow-Origin`, `Vary: Origin`, `Access-Control-Allow-Methods: GET,POST,DELETE,OPTIONS`, and `Access-Control-Allow-Headers: Content-Type, Authorization`.

```json
{
  "error": "Origin not allowed"
}
```

### CORS preflight — `OPTIONS`

Returns `204 No Content` with an empty body.

### Rate limiter (`/api`) — `429 Too Many Requests`

Runs before Bearer auth, so both authenticated and unauthenticated `/api/*` requests receive `RateLimit-*` standard headers and count toward the limit.

```json
{
  "error": "Too many requests"
}
```

### Optional Bearer auth (`/api`) — `401 Unauthorized`

Returned when `ECHO_API_TOKEN` is configured in `.env`, the path is not `/api/health` or `/api/health/` (case-insensitive), and `Authorization: Bearer <token>` is missing or does not match (compared with `crypto.timingSafeEqual`).

```json
{
  "error": "Unauthorized"
}
```

### Unsupported audio MIME type (`audioFileFilter`) — `400 Bad Request`

Allowed MIME types: empty/omitted, any `audio/*`, or exact `video/webm`, `video/ogg`, `video/mp4`, `application/octet-stream`, `application/ogg` (parameters such as `;codecs=opus` are stripped before checking).

```json
{
  "error": "Unsupported audio MIME type",
  "code": "UNSUPPORTED_AUDIO"
}
```

### Multer upload error — `413 Payload Too Large`

When `err.code === "LIMIT_FILE_SIZE"`:

```json
{
  "error": "Audio file exceeds 10 MB limit"
}
```

### Multer upload error — `400 Bad Request`

For any other `MulterError`:

```json
{
  "error": "Upload error"
}
```

### Malformed JSON body — `400 Bad Request`

When `body-parser` fails with `err.type === "entity.parse.failed"` or `err.status === 400`:

```json
{
  "error": "Invalid JSON body"
}
```

### Oversized JSON body — `413 Payload Too Large`

When `body-parser` fails with `err.type === "entity.too.large"` or `err.status === 413`:

```json
{
  "error": "Request body exceeds 256 KB limit"
}
```

### Unhandled error — `500 Internal Server Error`

```json
{
  "error": "Internal server error"
}
```

---

## Shared Schemas & Enums (`src/schemas.ts`, `src/types.ts`)

- **`LanguageCode`:**
  `"en-IN" | "hi-IN" | "hinglish" | "bn-IN" | "gu-IN" | "kn-IN" | "ml-IN" | "mr-IN" | "od-IN" | "pa-IN" | "ta-IN" | "te-IN"`
  *(Note: `"hinglish"` is mapped to `"hi-IN"` before calling Sarvam APIs.)*
- **`VoiceSource`:** `"clone" | "bulbul"`
- **`bulbulSpeaker`** *(trimmed & lowercased)*:
  `"shubh" | "aditya" | "rahul" | "rohan" | "priya" | "ritu" | "neha" | "kavya"`
- **`voiceId`:** trimmed string, length `3..128`, regex `/^[a-zA-Z0-9_-]+$/`
- **`ActivityGranularity`:** `"application" | "website" | "tab"`
- **`TabLabel`:** `"on_task" | "unsure" | "drifting"`
- **`Verdict`:** `"accept" | "probe" | "reject"`
- **`TabContext`:**
  ```json
  {
    "host": "www.youtube.com",
    "title": "Top 10 Funny Fails",
    "channel": "Comedy Central",
    "windowTitle": "YouTube - Google Chrome"
  }
  ```
  - `host` *(required)*: trimmed string, length `1..255`
  - `title` *(optional, default `""`)*: trimmed string, max length `500`
  - `channel` *(optional, nullable -> `undefined`)*: trimmed string, max length `200`
  - `windowTitle` *(optional, nullable -> `undefined`)*: trimmed string, max length `300`
- **`ExcuseHistoryItem`:**
  ```json
  {
    "at": 1735200000000,
    "text": "Checking an example briefly",
    "host": "www.youtube.com",
    "verdict": "accept"
  }
  ```
  - `at` *(required)*: finite number
  - `text` *(required)*: string, max length `1000`
  - `host` *(required)*: string, max length `255`
  - `verdict` *(required)*: `"accept" | "probe" | "reject"`

---

## Routes

### 1. `GET /api/health`

**Source:** `src/routes/health.ts`  
*(Exempt from `ECHO_API_TOKEN` Bearer auth on both `/api/health` and `/api/health/`.)*

#### Request Body
None.

#### Responses

**`200 OK`**
```json
{
  "ok": true,
  "sarvamConfigured": true,
  "capabilities": [
    "granularity",
    "windowTitle",
    "judgeFallbackFlag",
    "cloneFallback",
    "sttLanguageAdapt",
    "audioValidation"
  ]
}
```
- `ok`: boolean (`true`)
- `sarvamConfigured`: boolean (`true` if `SARVAM_API_KEY` is set and not `"your_sarvam_api_key_here"`)
- `capabilities`: string array advertising supported backend features for multi-client negotiation

---

### 2. `GET /api/voice/defaults`

**Source:** `src/routes/voice.ts`, `src/sarvam/bulbul.ts`

#### Request Body
None.

#### Responses

**`200 OK`**
```json
{
  "model": "bulbul:v3",
  "voices": [
    { "id": "shubh", "name": "Shubh", "gender": "male", "tone": "Warm, balanced", "default": true },
    { "id": "aditya", "name": "Aditya", "gender": "male", "tone": "Calm & clear" },
    { "id": "rahul", "name": "Rahul", "gender": "male", "tone": "Deep & steady" },
    { "id": "rohan", "name": "Rohan", "gender": "male", "tone": "Confident & crisp" },
    { "id": "priya", "name": "Priya", "gender": "female", "tone": "Calm & firm" },
    { "id": "ritu", "name": "Ritu", "gender": "female", "tone": "Clear & natural" },
    { "id": "neha", "name": "Neha", "gender": "female", "tone": "Warm, expressive" },
    { "id": "kavya", "name": "Kavya", "gender": "female", "tone": "Bright & poised" }
  ]
}
```

---

### 3. `POST /api/voice/preview`

**Source:** `src/routes/voice.ts` (`previewVoiceBodySchema`)  
*(Allowed from `http://localhost:*` / `http://127.0.0.1:*` even when `EXTENSION_ORIGIN` is unset.)*

#### Request Body (`application/json`)

```json
{
  "speaker": "shubh",
  "language": "en-IN",
  "text": "Hey, it's Shubh, calling from three hours ahead. Quick check — is your task done yet?"
}
```

| Field | Type | Required | Constraints / Default |
| :--- | :--- | :--- | :--- |
| `speaker` | `string` (`bulbulSpeaker`) | Yes | Trimmed & lowercased; must be one of the 8 Bulbul speaker IDs |
| `language` | `LanguageCode` | No | Default: `"en-IN"` |
| `text` | `string` | No | Trimmed, length `1..300`; defaults to `getPreviewLine(language, voice?.name)` |

#### Responses

**`200 OK`**
```json
{
  "text": "Hey, it's Shubh, calling from three hours ahead. Quick check — is your task done yet?",
  "audioB64": "<base64-encoded WAV audio>"
}
```

**`400 Bad Request`** *(validation failure)*
```json
{
  "error": "Unsupported default Bulbul speaker"
}
```
*(Fallback message if no Zod issue message: `"Invalid voice preview request"`.)*

**`429` / `400–599` / `502`** *(upstream `SarvamApiError`; `429` and `400–599` preserved, otherwise `502`)*
```json
{
  "error": "<err.message>",
  "code": "<err.code (omitted when undefined)>"
}
```

**`503 Service Unavailable`** *(non-Sarvam error, e.g. missing API key)*
```json
{
  "error": "Failed to preview voice"
}
```
*(Uses `err.message` if `err instanceof Error`.)*

---

### 4. `POST /api/voice`

**Source:** `src/routes/voice.ts` (`createVoiceBodySchema`)  
*(Blocked for `http://localhost:*` / `http://127.0.0.1:*` when `EXTENSION_ORIGIN` is unset; allowed for `chrome-extension://` and requests without an `Origin` header.)*

#### Request Body (`multipart/form-data` — not JSON)

| Field | Type | Required | Constraints / Default |
| :--- | :--- | :--- | :--- |
| `file` | Binary file | Yes | Non-empty, max `10 MB`, must pass `audioFileFilter` and `isLikelyAudioBuffer`; defaults to filename `"voice.wav"`, MIME `"audio/wav"` |
| `consent` | `string` | Yes | Literal `"true"` (error: `"Voice cloning consent is required"`) |
| `language` | `LanguageCode` | No | Default: `"en-IN"` |
| `name` | `string` | No | Trimmed, length `1..100`; defaults upstream to `` `echo-${Date.now()}` `` |
| `removeBackgroundNoise` | `"true" \| "false" \| boolean` | No | Transformed to boolean; default: `true` |

#### Responses

**`201 Created`**
```json
{
  "voiceId": "<sarvam voice_id>",
  "referenceText": "<optional auto-transcript>",
  "backgroundNoiseRemoved": true
}
```
- `referenceText` *(optional)*: omitted if `undefined`
- `backgroundNoiseRemoved` *(optional)*: boolean, omitted if `undefined`

**`400 Bad Request`** *(validation failure)*
```json
{
  "error": "Voice cloning consent is required"
}
```
*(Fallback message if no Zod issue message: `"Invalid voice creation request"`.)*

**`400 Bad Request`** *(missing or 0-byte `file`)*
```json
{
  "error": "Voice audio file is required"
}
```

**`400 Bad Request`** *(invalid audio MIME type or magic bytes)*
```json
{
  "error": "Unsupported audio format",
  "code": "UNSUPPORTED_AUDIO"
}
```
*(Or `"Unsupported audio MIME type"` from `audioFileFilter`.)*

**`429` / `400–599` / `502`** *(upstream `SarvamApiError`)*
```json
{
  "error": "<err.message>",
  "code": "<err.code (omitted when undefined)>",
  "failureReasons": "<err.details (omitted when undefined; usually string[] or string)>"
}
```

**`503 Service Unavailable`** *(non-Sarvam error)*
```json
{
  "error": "Failed to create voice"
}
```
*(Uses `err.message` if `err instanceof Error`.)*

---

### 5. `DELETE /api/voice/:id`

**Source:** `src/routes/voice.ts` (`voiceIdParamSchema`)  
*(Blocked for `http://localhost:*` / `http://127.0.0.1:*` when `EXTENSION_ORIGIN` is unset; allowed for `chrome-extension://` and requests without an `Origin` header.)*

#### Path Parameters
- `id`: `voiceId` (trimmed, length `3..128`, regex `/^[a-zA-Z0-9_-]+$/`)

#### Request Body
None.

#### Responses

**`204 No Content`**
Empty body. *(Upstream Sarvam statuses `204`, `200`, and `404` all resolve to `204 No Content`.)*

**`400 Bad Request`** *(invalid `:id`)*
```json
{
  "error": "Invalid voice ID"
}
```

**`429` / `400–599` / `502`** *(upstream `SarvamApiError`)*
```json
{
  "error": "<err.message>",
  "code": "<err.code (omitted when undefined)>"
}
```

**`503 Service Unavailable`** *(non-Sarvam error)*
```json
{
  "error": "Failed to delete voice"
}
```
*(Uses `err.message` if `err instanceof Error`.)*

---

### 6. `POST /api/classify`

**Source:** `src/routes/classify.ts` (`classifyBodySchema`)

#### Request Body (`application/json`)

Browser/tab-level example:
```json
{
  "task": "Finish the authentication API refactor",
  "tab": {
    "host": "www.youtube.com",
    "title": "Top 10 Funny Fails",
    "channel": "Comedy Central"
  }
}
```

App-level example (Android/Windows desktop):
```json
{
  "task": "Read Flutter documentation",
  "granularity": "application",
  "tab": {
    "host": "chrome.exe",
    "title": "Google Chrome",
    "windowTitle": "YouTube - Google Chrome"
  }
}
```

| Field | Type | Required | Constraints / Default |
| :--- | :--- | :--- | :--- |
| `task` | `string` | Yes | Trimmed, length `1..300` |
| `tab` | `TabContext` | Yes | `{ host, title?, channel?, windowTitle? }` |
| `granularity` | `ActivityGranularity` | No | `"application" \| "website" \| "tab"`; `"application"` switches Prism to the app-level rubric (`app_identifier`, `app_name`, and optional `window_title`) |

#### Responses

**`200 OK`** *(normal classification)*
```json
{
  "label": "drifting",
  "pDrift": 0.91,
  "probabilities": {
    "on_task": 0.04,
    "unsure": 0.05,
    "drifting": 0.91
  }
}
```
*(Label rule: `"drifting"` if `pDrift >= 0.65`, else `"on_task"` if `pOnTask >= pUnsure`, else `"unsure"`.)*

**`200 OK`** *(fail-open fallback on any non-429 error, including invalid/empty Prism probabilities)*
```json
{
  "label": "on_task",
  "pDrift": 0,
  "fallback": true
}
```

**`400 Bad Request`** *(validation failure)*
```json
{
  "error": "<first Zod issue message or 'Invalid classify request'>"
}
```

**`429 Too Many Requests`** *(propagated when Sarvam returns `429`)*
```json
{
  "error": "Rate limited"
}
```

---

### 7. `POST /api/opening`

**Source:** `src/routes/opening.ts` (`openingBodySchema`)

#### Request Body (`application/json`)

Example using a default Bulbul voice:

```json
{
  "voiceSource": "bulbul",
  "speaker": "shubh",
  "language": "en-IN",
  "tab": {
    "host": "www.youtube.com",
    "title": "Top 10 Funny Fails",
    "channel": "Comedy Central"
  },
  "task": "Finish the authentication API refactor",
  "callNumber": 1,
  "history": [
    {
      "at": 1735200000000,
      "text": "Checking an example briefly",
      "host": "www.youtube.com",
      "verdict": "accept"
    }
  ]
}
```

Example using a cloned voice:

```json
{
  "voiceSource": "clone",
  "voiceId": "voice_abc123",
  "language": "en-IN",
  "tab": {
    "host": "www.youtube.com",
    "title": "Top 10 Funny Fails"
  },
  "task": "Finish the authentication API refactor",
  "callNumber": 2,
  "history": []
}
```

| Field | Type | Required | Constraints / Default |
| :--- | :--- | :--- | :--- |
| `voiceSource` | `"clone" \| "bulbul"` | No | Inferred as `"bulbul"` if `speaker` is set and `voiceId` is absent; otherwise `"clone"` |
| `voiceId` | `string` (`voiceId`) | Conditional | Required when resolved `voiceSource === "clone"` |
| `speaker` | `string` (`bulbulSpeaker`) | Conditional | Required when resolved `voiceSource === "bulbul"` (also used as backup voice if a clone fails) |
| `language` | `LanguageCode` | No | Default: `"en-IN"` |
| `tab` | `TabContext` | Yes | `{ host, title?, channel?, windowTitle? }` |
| `task` | `string` | No | Trimmed, length `1..300`; default: `"your task"` |
| `callNumber` | `integer` | No | Range `1..100`; default: `1` |
| `history` | `ExcuseHistoryItem[]` | No | Max `20` items; default: `[]` |

#### Responses

**`200 OK`** *(TTS succeeded)*
```json
{
  "text": "Hey... it's you, three hours from now. Wait, is Finish the authentication API refactor actually done yet?",
  "audioB64": "<base64-encoded WAV audio>",
  "fallback": false
}
```

**`200 OK`** *(cloned voice failed with non-429 error; fell back to Bulbul v3)*
```json
{
  "text": "<generated or fallback opening line>",
  "audioB64": "<base64-encoded WAV audio>",
  "fallback": false,
  "fallbackVoice": true
}
```
*(Uses `speaker` if it is a valid Bulbul voice ID, otherwise defaults to `"shubh"`.)*

**`200 OK`** *(TTS failed completely with non-429 error)*
```json
{
  "text": "<generated or fallback opening line>",
  "audioB64": "",
  "fallback": true
}
```

**`400 Bad Request`** *(validation failure)*
```json
{
  "error": "voiceId is required when voiceSource is 'clone'"
}
```
*(Other custom error: `"Bulbul speaker is required when voiceSource is 'bulbul'"`; fallback: `"Invalid opening request"`.)*

**`429 Too Many Requests`** *(propagated when Sarvam TTS returns `429`)*
```json
{
  "error": "Rate limited",
  "text": "<generated or fallback opening line>"
}
```

---

### 8. `POST /api/judge`

**Source:** `src/routes/judge.ts` (`judgeFieldsSchema`)

#### Request Body (`multipart/form-data` with JSON-encoded string fields)

| Field | Type | Required | Constraints / Default |
| :--- | :--- | :--- | :--- |
| `file` | Binary file | Conditional | Required unless `typedExcuse` is non-empty after trim. Max `10 MB`. Must pass `audioFileFilter`. When `size > 0`, must pass `isLikelyAudioBuffer` (`400 UNSUPPORTED_AUDIO`). A `0`-byte upload triggers empty-transcript handling instead of `400`. Fallback filename `"excuse.wav"`; when `mimetype` is empty or `"application/octet-stream"`, inferred as `"audio/wav"` if filename ends with `.wav`, else `"audio/webm"`. |
| `task` | `string` | Yes | Trimmed, length `1..300` |
| `tab` | JSON string | Yes | Min length `2`; parsed as `TabContext` |
| `history` | JSON string | No | Default `"[]"`; parsed as `ExcuseHistoryItem[]` (max `50` items) |
| `round` | coerced `integer` | No | `1` or `2`; default: `1` |
| `language` | `LanguageCode` | No | Default: `"en-IN"` |
| `voiceSource` | `"clone" \| "bulbul"` | No | Inferred as `"bulbul"` if `speaker` is set and `voiceId` is absent; otherwise `"clone"` |
| `voiceId` | `string` (`voiceId`) | Conditional | Required when resolved `voiceSource === "clone"` |
| `speaker` | `string` (`bulbulSpeaker`) | Conditional | Required when resolved `voiceSource === "bulbul"` (also used as backup voice if a clone fails) |
| `typedExcuse` | `string` | No | Trimmed, max length `1000`; skips STT if non-empty |
| `firstExcuse` | `string` | No | Trimmed, max length `1000`; passed to Prism & chat only when `round === 2` |
| `probeQuestion` | `string` | No | Trimmed, max length `1000`; passed to Prism & chat only when `round === 2` |
| `emptyRetry` | `"true" \| "false" \| boolean` | No | Transformed to boolean; default: `false` |

JSON structure of the `tab` form field:

```json
{
  "host": "www.youtube.com",
  "title": "Top 10 Funny Fails",
  "channel": "Comedy Central",
  "windowTitle": "YouTube - Google Chrome"
}
```

JSON structure of the `history` form field:

```json
[
  {
    "at": 1735200000000,
    "text": "Watching a tutorial for this bug",
    "host": "www.youtube.com",
    "verdict": "probe"
  }
]
```

#### Responses

**`200 OK`** *(normal judged response)*
```json
{
  "transcript": "I was just taking a two-minute break",
  "verdict": "reject",
  "repeated": false,
  "detectedLanguage": "en-IN",
  "reply": {
    "text": "<generated or fallback spoken reply>",
    "audioB64": "<base64-encoded WAV audio>",
    "fallback": false
  },
  "debug": {
    "pSolid": 0.08,
    "pVague": 0.14,
    "pWeak": 0.78,
    "pRepeated": 0.12
  }
}
```
- `verdict`: `"accept" | "probe" | "reject"` (independent repeat detection runs first):
  - `pRepeated >= 0.7` -> `"reject"`, `repeated: true` (even if `pSolid >= 0.6`)
  - `pSolid >= 0.6` -> `"accept"`, `repeated: false`
  - `pWeak >= 0.6 || round === 2` -> `"reject"`, `repeated: false`
  - Otherwise -> `"probe"`, `repeated: false`
- `detectedLanguage` *(optional)*: included when audio STT returned a recognized `LanguageCode` (`"or-IN"` is normalized to `"od-IN"`).
  - Reply language adapts to `detectedLanguage`, except: `"hinglish"` keeps `"hinglish"` when STT detects `"hi-IN"` or `"en-IN"`, and non-`"en-IN"` sessions keep the session language when STT detects `"en-IN"`.
- `reply.fallbackVoice` *(optional boolean)*: set to `true` when a cloned voice failed (non-429) and audio was synthesized with Bulbul v3 instead (`reply.fallback` stays `false`).
- If TTS fails completely inside `synthesizeSafe`, `reply` becomes `{ "text": "<line>", "audioB64": "", "fallback": true }`.

**`200 OK`** *(empty transcript, `emptyRetry` is `false`)*
```json
{
  "transcript": "",
  "verdict": "probe",
  "repeated": false,
  "needsRepeat": true,
  "reply": {
    "text": "Didn't catch that... mind saying it again?",
    "audioB64": "<base64-encoded WAV audio>",
    "fallback": false
  }
}
```

**`200 OK`** *(empty transcript, `emptyRetry` is `true`)*
```json
{
  "transcript": "",
  "verdict": "reject",
  "repeated": false,
  "reply": {
    "text": "Nope... I already lived through that excuse. Closing it.",
    "audioB64": "<base64-encoded WAV audio>",
    "fallback": false
  }
}
```

**`200 OK`** *(fail-open on non-429 STT error)*
```json
{
  "transcript": "",
  "verdict": "accept",
  "repeated": false,
  "fallback": true,
  "reply": {
    "text": "Huh, couldn't judge that one... five minutes, just this once.",
    "audioB64": "<base64-encoded WAV audio>",
    "fallback": false
  }
}
```

**`200 OK`** *(fail-open on non-429 Prism judge error, including invalid/empty Prism probabilities)*
```json
{
  "transcript": "<transcribed or typed excuse>",
  "verdict": "accept",
  "repeated": false,
  "fallback": true,
  "reply": {
    "text": "Huh, couldn't judge that one... five minutes, just this once.",
    "audioB64": "<base64-encoded WAV audio>",
    "fallback": false
  }
}
```
*(Clients should check `fallback !== true` before granting a 5-minute grace window or recording the excuse in repeat history.)*

**`400 Bad Request`** *(field validation failure)*
```json
{
  "error": "<first Zod issue message or 'Invalid judge request'>"
}
```

**`400 Bad Request`** *(invalid JSON in `tab` or `history`)*
```json
{
  "error": "Invalid JSON in field \"tab\""
}
```
*(Or `"Invalid JSON in field \"history\""`, first Zod issue message, or fallback `"Invalid JSON fields"`.)*

**`400 Bad Request`** *(no `typedExcuse` and no `file` uploaded)*
```json
{
  "error": "Either audio file or typedExcuse is required"
}
```

**`400 Bad Request`** *(invalid audio MIME type or magic bytes when `file.size > 0`)*
```json
{
  "error": "Unsupported audio format",
  "code": "UNSUPPORTED_AUDIO"
}
```
*(Or `"Unsupported audio MIME type"` from `audioFileFilter`.)*

**`429 Too Many Requests`** *(propagated when Sarvam STT or Prism returns `429`)*
```json
{
  "error": "Rate limited"
}
```

---

## Appendix: Upstream Sarvam API JSON Payloads (`src/sarvam/`)

These are the internal JSON request/response bodies sent by the backend to `SARVAM_BASE_URL` (default `https://api.sarvam.ai`).

### `POST /v2/systemone` (`src/sarvam/prism.ts`)

All string fields in `state` (in both `classifyTab` and `judgeExcuseWithPrism`) pass through `sanitizeField()`, which replaces ASCII control and Unicode bidi-override characters (`U+0000–U+001F`, `U+007F`, `U+202A–U+202E`, `U+2066–U+2069`), collapses whitespace, trims, and truncates to the field cap.

**Tab classification request (`classifyTab` — default browser/tab level):**
```json
{
  "model": "sarvam-prism",
  "state": {
    "task": "<sanitized task, max 300>",
    "host": "<sanitized tab.host, max 255>",
    "page_title": "<sanitized tab.title, max 256>",
    "channel": "<sanitized tab.channel or '', max 200>"
  },
  "questions": {
    "tab": {
      "type": "choice",
      "instructions": "<classification instructions>",
      "criteria": {
        "on_task": "<on_task criteria>",
        "unsure": "<unsure criteria>",
        "drifting": "<drifting criteria>"
      }
    }
  }
}
```

**App classification request (`classifyTab` — `granularity: "application"`):**
```json
{
  "model": "sarvam-prism",
  "state": {
    "task": "<sanitized task, max 300>",
    "granularity": "application",
    "app_identifier": "<sanitized tab.host, max 255>",
    "app_name": "<sanitized tab.title, max 256>",
    "window_title": "<optional sanitized tab.windowTitle, max 256; omitted when empty>"
  },
  "questions": {
    "tab": {
      "type": "choice",
      "instructions": "<app-level instructions (window_title-aware when present)>",
      "criteria": {
        "on_task": "<app-level on_task criteria>",
        "unsure": "<app-level unsure criteria>",
        "drifting": "<app-level drifting criteria>"
      }
    }
  }
}
```

**Excuse judgement request (`judgeExcuseWithPrism`):**
```json
{
  "model": "sarvam-prism",
  "state": {
    "task": "<sanitized task, max 300>",
    "host": "<sanitized tab.host, max 255>",
    "page_title": "<sanitized tab.title, max 256>",
    "excuse": "<sanitized excuse, max 1000>",
    "previous_excuses": ["<up to last 10 sanitized non-empty, non-synthetic excuse texts, max 1000 each>"],
    "round": 2,
    "first_excuse": "<optional; sanitized, max 1000; included only on round 2 when non-empty>",
    "probe_question": "<optional; sanitized, max 1000; included only on round 2 when non-empty>"
  },
  "questions": {
    "quality": {
      "type": "choice",
      "instructions": "<quality instructions>",
      "criteria": {
        "solid": "<solid criteria>",
        "vague": "<vague criteria>",
        "weak": "<weak criteria>"
      }
    },
    "repeated": {
      "type": "noul",
      "instructions": "Is this essentially the same excuse as one in previous_excuses?"
    }
  }
}
```
*(The `repeated` question is omitted when `previous_excuses` is empty.)*

**Expected response:**
```json
{
  "model": "sarvam-prism",
  "answers": {
    "tab": {
      "type": "choice",
      "choice": "drifting",
      "confidence": 0.91,
      "probabilities": { "on_task": 0.04, "unsure": 0.05, "drifting": 0.91 }
    }
  },
  "request_id": "<optional>"
}
```
*(For `judgeExcuseWithPrism`, `answers` contains `"quality"` of type `"choice"` with keys `solid`/`vague`/`weak`, and optionally `"repeated"` of type `"noul"` with finite numeric `noul` in `[0, 1]`. Empty, missing, or out-of-range probabilities throw `SarvamApiError` `502 BAD_PRISM_RESPONSE`, which routes fail open with `fallback: true`.)*

### `POST /v2/chat/completions` (`src/sarvam/chat.ts`)

**Request (`generateSpokenReply`):**
```json
{
  "model": "sarvam-105b-conversations",
  "messages": [
    { "role": "system", "content": "<BASE_GUARDRAILS + targetLangNote + moment instruction>" },
    { "role": "user", "content": "<JSON.stringify(data + { language })>" }
  ],
  "max_tokens": 96,
  "temperature": 0.85
}
```
- `max_tokens`: `96` for `"en-IN"`, `180` for all other languages.
- `user` JSON payload for `generateOpeningReply`:
  ```json
  {
    "task": "<task>",
    "host": "<tab.host>",
    "page_title": "<tab.title sliced to 140 chars>",
    "window_title": "<optional; included when tab.windowTitle is set, sliced to 140 chars>",
    "channel": "<tab.channel or ''>",
    "call_number": 1,
    "previous_excuses": ["<up to last 5 non-synthetic excuse texts>"],
    "language": "en-IN"
  }
  ```
- `user` JSON payload for `generateVerdictReply`:
  ```json
  {
    "task": "<task>",
    "host": "<tab.host>",
    "page_title": "<tab.title sliced to 140 chars>",
    "window_title": "<optional; included when tab.windowTitle is set, sliced to 140 chars>",
    "excuse": "<excuse>",
    "previous_excuses": ["<up to last 6 non-synthetic excuse texts>"],
    "round": 2,
    "first_excuse": "<optional; included only on round 2 when non-empty>",
    "probe_question": "<optional; included only on round 2 when non-empty>",
    "language": "en-IN"
  }
  ```

**Expected response:**
```json
{
  "choices": [
    {
      "message": {
        "content": "<spoken reply text>"
      }
    }
  ]
}
```

### `POST /text-to-speech` (`src/sarvam/bulbul.ts`)

**Request (`speakWithBulbul`):**
```json
{
  "text": "<trimmed text, max 2500 chars>",
  "language_code": "en-IN",
  "model": "bulbul:v3",
  "speaker": "shubh",
  "speech_sample_rate": 24000,
  "output_audio_codec": "wav"
}
```
*(Also used as the automatic backup voice — `speaker` if valid, else `"shubh"` — when `speakInClonedVoice` fails with a non-429 error, setting `fallbackVoice: true`.)*

**Expected response:**
```json
{
  "audios": ["<base64-encoded audio>"],
  "request_id": "<optional>"
}
```

### Multipart / Non-JSON Upstream Endpoints

- **`POST /voices/create`** (`src/sarvam/voice.ts`): sends `multipart/form-data` (`file`, `name` defaulting to `` `echo-${Date.now()}` ``, `language`, `remove_background_noise`); expects JSON:
  ```json
  {
    "status": "<optional>",
    "data": {
      "voice_id": "<voice_id>",
      "status": "<optional>",
      "reference_text": "<optional>",
      "background_noise_removed": true
    },
    "voice_id": "<optional top-level fallback>"
  }
  ```
- **`POST /voices/clone`** (`src/sarvam/voice.ts`): sends `multipart/form-data` (`voice_id`, `text` max 1000 chars, `language_code`, `output_audio_codec`); expects JSON:
  ```json
  {
    "audio_b64": "<base64-encoded audio>",
    "request_id": "<optional>"
  }
  ```
- **`DELETE /voices/delete/:id`** (`src/sarvam/voice.ts`): no request body; `204`, `200`, and `404` treated as success.
- **`POST /speech-to-text`** (`src/sarvam/stt.ts`): sends `multipart/form-data` (`file`, `model: "saaras:v4"`, `mode: "codemix"`, `language_code: "unknown"`); expects JSON:
  ```json
  {
    "transcript": "<transcribed text>",
    "language_code": "<optional detected language>",
    "request_id": "<optional>"
  }
  ```

### Upstream Error Shape Read by `readSarvamError` (`src/sarvam/client.ts`)

Parses any of the following optional keys:
```json
{
  "request_id": "<optional>",
  "error": {
    "code": "<optional>",
    "message": "<optional>",
    "failure_reasons": ["<optional>"],
    "detail": "<optional string or array>"
  },
  "code": "<optional top-level fallback>",
  "message": "<optional top-level fallback>",
  "failure_reasons": ["<optional top-level fallback>"]
}
```
