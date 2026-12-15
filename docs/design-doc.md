# Design Doc: Wear OS Voice-to-AI Capture Pipeline (v2 — Full CRUD)

**Status:** Ready for Implementation  
**Target Audience:** Coding Agents (Backend & Wear OS)  
**Target Hardware:** Samsung Galaxy Watch Ultra (Wi-Fi / Bluetooth only, no cellular)  
**Core Stack:** Kotlin + Jetpack Compose for Wear OS · Cloudflare Workers (TypeScript + Hono) · Gemini API (Function Calling) · Google Tasks API · Google Calendar API · Google Keep Adapter

---

## 1. System Overview & Goals

### Problem
Default Wear OS voice assistants use lightweight models that fail on compound utterances, technical vocabulary, relative date/time extraction, and multi-app modifications.

### Solution
Decouple voice capture from AI reasoning and tool execution:
1. **Wear OS App (Thin Client):** Launches instantly via hardware shortcut or complication, records a small compressed audio clip (`.m4a`) with the local capture timestamp, uploads it directly to a Cloudflare Worker (over Wi-Fi or Bluetooth-proxied HTTPS), and renders a brief confirmation card with an **Undo** button.
2. **Cloudflare Worker (Bounded Agentic Brain):** Authenticates the watch, runs a short bounded Gemini API tool-calling loop (max 3 turns) over the raw audio + `recorded_at` timestamp, executes full **Read / Create / Modify / Delete** operations across **Google Tasks**, **Google Calendar**, and **Google Keep**, saves a reversible Undo snapshot in KV, and returns a concise summary to the watch.

### Capabilities Matrix
| Domain | Target Service | Read / Resolve | Create | Modify | Delete |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tasks** | Google Tasks | `list_tasks` | `create_task` | `update_task` | `delete_task` |
| **Events** | Google Calendar | `list_events` | `create_event` | `update_event` | `delete_event` |
| **Notes** | Google Keep | `search_notes` | `create_note` | `update_note` | `delete_note` |

### Explicit Non-Goals
* **No companion Android phone app:** Wear OS automatically proxies HTTPS requests over Bluetooth when paired. Do not implement the Wear OS Data Layer API.
* **No note/task/calendar browsing or editing UI on the watch:** Google Tasks, Google Calendar, and Google Keep remain the reading surfaces.
* **No OAuth flow on the watch:** Google OAuth runs once in a desktop browser against the Worker; the watch authenticates with a static bearer token.
* **No multi-turn conversational back-and-forth on the watch:** Ambiguous destructive commands fail fast with a clear error rather than prompting follow-up questions on the wrist.

---

## 2. End-to-End Request Lifecycle

1. **Trigger:** User double-presses the Galaxy Watch Ultra Home button (or taps a Watch Face Complication).
2. **Capture:** App launches straight into `RECORDING` state, vibrates briefly, and records mono AAC audio while saving `recorded_at` (ISO-8601 with local timezone offset) and a UUID `client_capture_id`.
3. **Stop:** User taps anywhere on screen (or 2.0s of silence / 60s max duration triggers auto-stop).
4. **Transport:**
   * **Online:** App sends `POST /v1/capture` (`multipart/form-data`) directly to the Cloudflare Worker.
   * **Offline:** App saves the `.m4a` and metadata locally, enqueues a `WorkManager` job (`NetworkType.CONNECTED`), displays *"Saved offline"*, and exits.
5. **Agentic Execution (Worker):** Worker checks `client_capture_id` for idempotency, sends audio + `recorded_at` to the Gemini API with all 12 tool declarations, runs up to 3 tool-calling turns (Lookup → Mutate), snapshots prior state before any update/delete, and writes a reversible Undo log to KV (TTL: 24h).
6. **Confirmation (Watch):** Watch displays `display_summary` and `display_subtitle` for 4 seconds with a single **Undo** button that calls `DELETE /v1/capture/:capture_id`.

---

## 3. Part 1: Cloudflare Worker Backend (`worker/`)

### 3.1 Stack & Cloudflare Bindings
* **Runtime:** Cloudflare Workers (Free Tier: 100k req/day, 10 ms CPU limit, 50 subrequests/req; `fetch()` I/O does not count toward CPU).
* **Language:** TypeScript (strict mode, `type` over `interface`, all shared/domain types in `src/types/`), using Web Standards (`fetch`, `FormData`, `crypto.subtle`) and **Hono**.
* **KV Namespace:** `PIPELINE_KV` (stores hashed API keys, per-user Google OAuth `refresh_token` and cached `access_token`, Google TaskList ID cache, idempotency keys, and Undo snapshots).

#### Environment Variables & Secrets (`wrangler.toml` + `wrangler secret put`)
| Name | Type | Description |
| :--- | :--- | :--- |
| `GEMINI_MODEL` | `vars` | Configurable model ID (e.g., `gemini-2.5-flash`). |
| `DEFAULT_TASKS_LIST` | `vars` | Default Google Tasks list name (e.g., `"My Tasks"`). |
| `DEFAULT_CALENDAR_ID` | `vars` | Default Google Calendar ID (`"primary"`). |
| `KEEP_BRIDGE_URL` | `vars` | Base URL for the Google Keep HTTP sidecar bridge. |
| `GOOGLE_REDIRECT_URI` | `vars` | Exact callback URL: `https://<worker-domain>/auth/callback`. |
| `AUTH_SETUP_SECRET` | `secret` | Secret gating `POST /admin/keys` and `GET /auth/login?secret=...`. |
| `GEMINI_API_KEY` | `secret` | Gemini API key. |
| `GOOGLE_CLIENT_ID` | `secret` | OAuth 2.0 Web Client ID from Google Cloud Console. |
| `GOOGLE_CLIENT_SECRET` | `secret` | OAuth 2.0 Client Secret from Google Cloud Console. |
| `KEEP_BRIDGE_TOKEN` | `secret` | Shared bearer token for the Google Keep HTTP bridge. |

---

### 3.2 Authentication & Security

1. **API Key Provisioning & Watch-to-Worker Auth:**
   * `POST /admin/keys` (gated by `AUTH_SETUP_SECRET` via constant-time comparison) generates a high-entropy API key for a `user_id` and stores only its SHA-256 hash in KV at `apikey:<sha256(apiKey)>` → `{ userId, label, active, createdAt }`.
   * Every `/v1/*` route MUST extract `Authorization: Bearer <token>`, compute `sha256(token)`, look up `apikey:<hash>` in `PIPELINE_KV`, verify `active === true`, and attach `userId` to the Hono request context. Return `401 Unauthorized` on missing, invalid, or inactive keys.
2. **One-Time Google OAuth Flow (Desktop Browser):**
   * **Google Cloud Console Prerequisite:** Set OAuth consent screen publishing status to **In production** (otherwise Google expires `refresh_token` after 7 days in Testing mode).
   * **Scopes:** `https://www.googleapis.com/auth/tasks` and `https://www.googleapis.com/auth/calendar.events`.
   * `GET /auth/login?secret=<AUTH_SETUP_SECRET>&user_id=<userId>`: Verifies `secret` in constant time, generates a random `state` nonce stored at `oauth:state:<nonce>` = `{ userId }` in KV (TTL: 10 min), and redirects (`302`) to `https://accounts.google.com/o/oauth2/v2/auth` with `access_type=offline`, `prompt=consent`, `response_type=code`, `scope`, `state`, and `redirect_uri`.
   * `GET /auth/callback?code=...&state=...`: Validates and immediately deletes `oauth:state:<nonce>` from KV, exchanges `code` at `https://oauth2.googleapis.com/token`, stores `refresh_token` at `oauth:google:refresh_token:<userId>` and `access_token` at `oauth:google:access_token:<userId>` (TTL: `expires_in - 120` seconds), and returns a minimal `200 OK` HTML confirmation page.
   * **Token Refresh Helper:** Before any Google API call for `userId`, read `oauth:google:access_token:<userId>`. On cache miss, exchange `oauth:google:refresh_token:<userId>` for a new `access_token` and cache it in KV.

---

### 3.3 HTTP API Contract

#### `GET /health`
* **Auth:** None.
* **Response (`200 OK`):** `{ "status": "ok", "oauth_configured": boolean, "keep_configured": boolean }` (checks presence of OAuth tokens and `KEEP_BRIDGE_URL` without exposing secrets or token values).

#### `POST /v1/capture`
Accepts either **raw audio** (`multipart/form-data`, primary watch path) or **text** (`application/json`, for testing/fallback).

* **Headers:**
  * `Authorization: Bearer <API_KEY>`
  * `Idempotency-Key: <uuid>` (matches `client_capture_id`)
* **Request (`multipart/form-data`):**
  * `audio`: Binary file (`audio/mp4`, `audio/m4a`, `audio/aac`, or `audio/ogg`). Max size: **2 MB** (reject larger with `413 Payload Too Large`).
  * `recorded_at`: ISO-8601 timestamp with timezone offset (e.g., `2026-12-15T17:33:00-05:00`). Required.
  * `timezone`: IANA timezone string (e.g., `America/New_York`). Required.
  * `client_capture_id`: UUID string generated on the watch. Required.
* **Request (`application/json` alternative):**
  ```json
  {
    "transcript": "Move my dentist appointment to Thursday at 4pm",
    "recorded_at": "2026-12-15T17:33:00-05:00",
    "timezone": "America/New_York",
    "client_capture_id": "550e8400-e29b-41d4-a716-446655440000"
  }
  ```
* **Idempotency Behavior:**
  * Check KV key `idem:<userId>:<client_capture_id>`. If found, return the cached JSON response with `200 OK` immediately without re-calling Gemini or mutating sinks.
* **Response (`201 Created`):**
  ```json
  {
    "capture_id": "cap_01J...",
    "client_capture_id": "550e8400-e29b-41d4-a716-446655440000",
    "transcript": "Move my dentist appointment to Thursday at 4pm",
    "actions": [
      {
        "domain": "calendar",
        "op": "update",
        "title": "Dentist",
        "external_id": "evt_123",
        "detail": "Thu 4:00 PM"
      }
    ],
    "display_summary": "Updated: Dentist",
    "display_subtitle": "Thu 4:00 PM · Calendar"
  }
  ```
* **Error Responses:**
  * `400 Bad Request`: Missing fields, invalid audio MIME type, or empty/unintelligible speech (`{ "error": "empty_transcript", "display_summary": "No speech detected" }`).
  * `401 Unauthorized`: Invalid or missing bearer token.
  * `404 Not Found`: Target item for modify/delete could not be found (`{ "error": "target_not_found", "display_summary": "Item not found" }`).
  * `409 Conflict`: Multiple ambiguous matches found for a modify/delete (`{ "error": "ambiguous_target", "display_summary": "Multiple matches found" }`).
  * `413 Payload Too Large`: Audio exceeds 2 MB.
  * `502 Bad Gateway`: Upstream Gemini, Google API, or Keep Bridge failure (retryable by watch `WorkManager`).

#### `DELETE /v1/capture/:capture_id` (Snapshot-Based Undo)
* **Headers:** `Authorization: Bearer <API_KEY>`
* **Behavior:** Reads KV key `undo:<userId>:<capture_id>`, iterates over the stored reversible action log in **reverse order**, and rolls back each mutation:
  * `op: "create"` → Deletes the created Task, Event, or trashes the Keep Note.
  * `op: "update"` → Restores the pre-mutation snapshot (`PATCH`es previous Task/Event fields or restores previous Keep Note text/items).
  * `op: "delete"` → Re-creates the deleted Task/Event from its saved snapshot, or untrashes the Keep Note.
* **Response (`200 OK`):**
  ```json
  {
    "capture_id": "cap_01J...",
    "undone": true,
    "reverted_count": 2
  }
  ```
* **Idempotency:** Calling `DELETE` twice on the same `capture_id` returns `200 OK` with `undone: true`. Missing/expired ID (or another user's `capture_id`) returns `404 Not Found`.

---

### 3.4 Gemini API Function Calling & Bounded Agentic Loop

Call `POST https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL}:generateContent` with header `x-goog-api-key: ${env.GEMINI_API_KEY}`, passing `tools: [{ functionDeclarations: [...] }]` and `temperature: 0.1`.

#### Complete Tool Matrix (12 Tools)

1. **Google Tasks (`https://tasks.googleapis.com/tasks/v1`)**
   * `list_tasks(list_name?, query?, include_completed?)` — Fetches tasks across the specified list or all cached lists, filters by `query` substring, caps at 15 items.
   * `create_task(title, due_iso?, notes?, list_name)` — Creates a task; preserves `[HH:MM AM/PM]` in `notes` since Google Tasks discards time-of-day from `due`.
   * `update_task(task_id, list_id, title?, due_iso?, notes?, status?)` — Captures full prior snapshot via `GET` before `PATCH`.
   * `delete_task(task_id, list_id)` — Captures full prior snapshot via `GET` before `DELETE`.
2. **Google Calendar (`https://www.googleapis.com/calendar/v3`)**
   * `list_events(time_min_iso?, time_max_iso?, query?, calendar_id?)` — Defaults to `[recorded_at - 1d, recorded_at + 14d]` and `"primary"`, caps at 15 items.
   * `create_event(summary, start_iso, end_iso?, all_day?, location?, description?, calendar_id?)` — Defaults `end_iso` to `start_iso + 30 min`; uses `{ date }` when `all_day: true`.
   * `update_event(event_id, calendar_id?, summary?, start_iso?, end_iso?, all_day?, location?, description?)` — Captures full prior snapshot via `GET` before `PATCH` (preserving attendees and untouched fields).
   * `delete_event(event_id, calendar_id?)` — Captures full prior snapshot via `GET` before `DELETE`.
3. **Google Keep (via Keep Adapter / Sidecar)**
   * `search_notes(query, labels?, include_archived?)` — Caps at top 5 matches.
   * `create_note(title, body?, list_items?, labels?)`
   * `update_note(note_id, title?, replace_body?, append_text?, add_list_items?, remove_list_items?, check_list_items?)` — Granular list/body operations prevent overwriting untouched items; snapshots prior note before mutating.
   * `delete_note(note_id)` — Soft delete (`POST /notes/:id/trash`) so Undo can untrash it.

#### Execution Loop & Safety Guardrails
1. **Bounded Tool-Call Loop (Max 3 Turns):** Turn 1 sends audio/text + `recorded_at`; Worker executes tool calls per turn in parallel (`Promise.all`) and feeds `functionResponse` parts back up to a hard cap of 3 Gemini calls.
2. **Routing Rules:**
   * **Calendar Event vs. Task:** Specific time block, appointment, or commitment → `create_event`; action item or reminder → `create_task`.
   * **Note vs. Task:** Reference info, ideas, or multi-item lists without a deadline → `create_note`.
   * **Multi-Tool Utterances:** Emit all needed tool calls in one turn; Worker executes them in parallel and bundles all `UndoEntry` records under one `capture_id`.
3. **Read Before Mutate & Ambiguity Guardrail:**
   * Always resolve IDs via `list_*` / `search_notes` before `update_*` / `delete_*`.
   * 0 matches → `404 target_not_found`. 2+ ambiguous matches on destructive/ambiguous ops → `409 ambiguous_target` without mutating.
4. **Watch Display Formatting:** `display_summary` (<= 48 chars) and `display_subtitle` (<= 32 chars).

---

### 3.5 KV Key Schema (Per-User Namespaced)

| Key Pattern | Value | TTL |
| :--- | :--- | :--- |
| `apikey:<sha256(apiKey)>` | JSON `{ userId, label, active, createdAt }` | None |
| `oauth:state:<nonce>` | JSON `{ userId }` | `600s` (10 min) |
| `oauth:google:refresh_token:<userId>` | Raw refresh token string | None (persistent) |
| `oauth:google:access_token:<userId>` | Short-lived access token | `expires_in - 120s` |
| `cache:gtasks:lists:<userId>` | JSON array of `{ id, title }` | `900s` (15 min) |
| `idem:<userId>:<client_capture_id>` | Serialized `201` JSON response | `86400s` (24h) |
| `undo:<userId>:<capture_id>` | JSON array of `UndoEntry` snapshots | `86400s` (24h) |

---

### 3.6 Worker Directory Structure

```text
worker/
├── wrangler.toml
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── .dev.vars.example
└── src/
    ├── types/
    │   ├── env.ts            # Env bindings, ErrorCode, ApiErrorResponse
    │   ├── auth.ts           # ApiKeyRecord, OAuthStateRecord, key provisioning types
    │   ├── capture.ts        # CaptureJsonRequest, CaptureResponse, UndoResponse, HealthResponse
    │   ├── sinks.ts          # Task/Event/Keep item & snapshot types, UndoEntry, 12 tool I/O types
    │   └── gemini.ts         # Gemini FunctionDeclaration, Content, GenerateRequest/Response
    ├── utils/
    │   ├── base64.ts         # Chunk-safe ArrayBuffer -> base64 (8 KB chunks, avoids stack overflow)
    │   ├── format.ts         # Watch display_summary (<=48 chars) & display_subtitle (<=32 chars)
    │   └── http.ts           # Shared fetchJson + UpstreamError helper
    ├── sinks/
    │   ├── googleTasks.ts    # list/create/update/delete + snapshot & list cache
    │   ├── googleCalendar.ts # list/create/update/delete + snapshot
    │   └── googleKeep.ts     # Keep HTTP bridge client (search/create/update/trash/untrash)
    ├── auth.ts               # Key hashing/provisioning, Bearer middleware, OAuth & token refresh
    ├── tools.ts              # All 12 Gemini FunctionDeclaration schemas & system prompt
    ├── agent.ts              # Bounded 3-turn Gemini function-calling loop + parallel dispatcher
    ├── undo.ts               # Reverse-order snapshot Undo executor
    └── index.ts              # Hono router, /health, /admin/keys, /auth/*, /v1/capture, DELETE undo
```

---

## 4. Part 2: Wear OS App (`wear-app/`)

### 4.1 Platform & Hardware Specs
* **Device:** Samsung Galaxy Watch Ultra (Wear OS 5+, circular 480×480 AMOLED display, Wi-Fi / Bluetooth only).
* **SDK Targets:** `minSdk = 30`, `targetSdk = 34`, `compileSdk = 35`.
* **Language & UI:** Kotlin, Jetpack Compose for Wear OS, Coroutines, `OkHttp`, `WorkManager`, `Room` (offline queue metadata).
* **Permissions:** `RECORD_AUDIO`, `INTERNET`, `ACCESS_NETWORK_STATE`, `VIBRATE`, `POST_NOTIFICATIONS`.

### 4.2 Entry Points (Zero-Friction Launch)
1. **Primary Hardware Trigger:** Map **Settings → Buttons and gestures → Home button → Double press** to `CaptureActivity` (the orange Quick Button is restricted by Samsung).
2. **Watch Face Complication:** `SuspendingComplicationDataSourceService` launching `CaptureActivity`.
3. **Optional Tile (`TileService`):** Single circular Mic action button + 1-line status subtitle (`"X queued offline"` or last `display_summary`).

### 4.3 Audio Recording Spec
`MediaRecorder` writing to `context.filesDir/captures/<client_capture_id>.m4a`:
* **Format / Encoder:** `MPEG_4` (`.m4a`, `audio/mp4`) · `AAC` · `16000` Hz · `1` (Mono) · `32000` bps · `60_000` ms max.
* **Auto-Start & Stop:** Starts recording on launch with short haptic pulse; tap anywhere to send, bottom `Cancel` chip to discard, or optional 2,000 ms silence auto-stop.

### 4.4 UI State Machine (`CaptureActivity`)
| State | Visuals (Dark AMOLED) | Haptic & Behavior |
| :--- | :--- | :--- |
| `RECORDING` | Pulsing mic ring + elapsed timer + `"Tap to send"` + `Cancel` chip. | Short buzz on start; `FLAG_KEEP_SCREEN_ON`. |
| `UPLOADING` | Circular progress indicator + `"Working..."`. | Immediate `OkHttp` upload (20s connect/read timeout to allow up to 3 tool turns). |
| `CONFIRMED` | Green check + `display_summary` + `display_subtitle` + **Undo** chip. | Double-tick haptic; 4s countdown ring; auto-`finish()`. |
| `UNDOING` | Spinner + `"Undoing..."`. | Calls `DELETE /v1/capture/:capture_id`. Shows `"Undone"` for 1.2s then `finish()`. |
| `QUEUED_OFFLINE` | Cloud-off icon + `"Saved offline"` + `"Will sync automatically"`. | Single buzz; auto-`finish()` after 2.0s. |
| `ERROR` | Red icon + server `display_summary` (`"No speech detected"`, `"Item not found"`, `"Multiple matches found"`) + **Close** button. | Triple-buzz on error. Network/5xx errors fall through to `QUEUED_OFFLINE`. |

### 4.5 Offline Queue & `WorkManager` Sync
* Persist every recording to Room (`PendingCaptureEntity` with `recordedAtIso` captured at **recording start**) before attempting upload.
* Foreground upload if `NET_CAPABILITY_INTERNET` and `NET_CAPABILITY_VALIDATED`; otherwise enqueue `UploadCaptureWorker` (`NetworkType.CONNECTED`, 15s exponential backoff).
* Treat `400`, `401`, `404`, and `409` as non-retryable (`FAILED_PERMANENT`) and clean up the `.m4a` file.

### 4.6 Watch Configuration & Sideloading
* Inject `WORKER_BASE_URL` and `WATCH_API_TOKEN` from gitignored `local.properties` into `BuildConfig`.
* Sideload over Wireless Debugging (`adb pair` / `adb connect` / `./gradlew :wear-app:installDebug`).

---

## 5. Agent Implementation & Verification Plan

### Milestone 1: Cloudflare Worker (`worker/`) + Keep Bridge
* **Deliverables:** Working Worker with `PIPELINE_KV` bound, multi-user API key provisioning, Google OAuth (`tasks` + `calendar.events`), Keep Bridge adapter, and full mocked unit + E2E test suites.
* **Acceptance Tests:**
  1. `GET /health` returns `{ "status": "ok", "oauth_configured": true, "keep_configured": true }`.
  2. **Create across all 3 domains:** Single compound utterance creates a Google Task, Calendar Event, and Keep Note (`201`).
  3. **Modify (Lookup → Mutate):** Moves a Calendar event preserving untouched fields; appends to a Keep checklist without overwriting existing items.
  4. **Delete + Ambiguity Guardrail:** Unique delete succeeds; 0 matches returns `404`; 2+ matches returns `409` without mutating.
  5. **Snapshot Undo:** `DELETE /v1/capture/:capture_id` reverts creates, updates, and deletes in reverse order.
  6. **Idempotency & Isolation:** Re-sending `client_capture_id` returns cached `200` without duplicating mutations; users cannot access or undo another user's captures.

### Milestone 2: Wear OS App (`wear-app/`)
* **Deliverables:** Installable APK configured via `local.properties` pointing at the deployed Worker.
* **Acceptance Tests:**
  1. **Online CRUD flow:** Double-press Home → speak create/modify command → tap screen → confirmation card appears → change reflected in Tasks / Calendar / Keep.
  2. **Undo flow:** Tap **Undo** → created item removed or modified/deleted item restored.
  3. **Error display:** Delete non-existent item → watch shows `"Item not found"` cleanly without retrying.
  4. **Offline flow:** Airplane Mode → speak *"Remind me in 2 hours to stretch"* → `"Saved offline"` → reconnect 10 min later → `WorkManager` resolves time relative to `recorded_at`, syncs, and leaves 0 `.m4a` files.
