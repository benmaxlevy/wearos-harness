# Design Doc: Wear OS Voice-to-AI Capture Pipeline (v2 — Full CRUD)

**Status:** Worker implemented and mock-tested. Live Google and watch verification pending.

**Target Audience:** Coding Agents (Backend & Wear OS)  
**Target Hardware:** Samsung Galaxy Watch Ultra (Wi-Fi / Bluetooth only, no cellular)  
**Core Stack:** Kotlin + Jetpack Compose for Wear OS · Cloudflare Workers (TypeScript + Hono) · Gemini API (Function Calling) · Google Tasks MCP · Google Calendar MCP · Google Keep Adapter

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
* **No conversational follow-up on the watch:** Ambiguous destructive commands fail with a clear response. Google approval is a distinct confirmation of a specific pending action.

---

## 2. End-to-End Request Lifecycle

1. **Trigger:** User double-presses the Galaxy Watch Ultra Home button (or taps a Watch Face Complication).
2. **Capture:** App launches straight into `RECORDING` state, vibrates briefly, and records mono AAC audio while saving `recorded_at` (ISO-8601 with an offset), the IANA `timezone`, and a UUID `client_capture_id`.
3. **Stop:** User taps anywhere on screen (or 2.0s of silence / 60s max duration triggers auto-stop).
4. **Transport:**
   * **Online:** App sends `POST /v1/capture` (`multipart/form-data`) directly to the Cloudflare Worker.
   * **Offline:** App saves the `.m4a` and metadata locally, enqueues a `WorkManager` job (`NetworkType.CONNECTED`), displays *"Saved offline"*, and exits.
5. **Agentic Execution (Worker):** Worker checks `client_capture_id` for idempotency, sends audio + `recorded_at` and `timezone` to the Gemini API with all 12 tool declarations, runs up to 3 tool-calling turns (Lookup → Mutate), snapshots prior state before any update/delete, and writes a reversible Undo log to KV (TTL: 24h).
6. **Confirmation (Watch):** Watch displays `display_summary` and `display_subtitle` for 4 seconds with an **Undo** button that calls `DELETE /v1/capture/:capture_id`. Show Google approval as pending and show Undo as complete after the Worker returns `undone: true`.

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
   * Enable Tasks MCP API, Calendar MCP API and Google Calendar API in the OAuth client's project. Use a Web application OAuth client with **Use this client for an AI-powered agent** enabled. See [local setup](#6-local-google-oauth-and-postman-verification) for consent and legacy Undo requirements.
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
  * `409 Conflict` with `ambiguous_target` means there are multiple matches. `approval_required` means Google paused the action for review. `write_outcome_unknown` means a write may have reached Google and the Worker has no confirmed response. Check the item in Google before deciding whether to issue a new capture.
  * `403 Forbidden` with `approval_denied`, `google_policy_block`, or `google_authorization_required` means the action was declined, blocked by policy, or requires Google authorization.
  * `413 Payload Too Large`: Audio exceeds 2 MB.
  * `502 Bad Gateway`: Upstream Gemini, Google API, or Keep Bridge failure (retryable by watch `WorkManager`).

#### `DELETE /v1/capture/:capture_id` (Snapshot-Based Undo)
* **Headers:** `Authorization: Bearer <API_KEY>`
* **Behavior:** Reads KV key `undo:<userId>:<capture_id>`, iterates over the stored reversible action log in **reverse order**, and rolls back each mutation:
  * `op: "create"` → Deletes the created Task, Event, or trashes the Keep Note.
  * `op: "update"` restores the changed fields from the pre-mutation snapshot, including the previous Task schedule or Calendar reminder settings.
  * `op: "delete"` uses Tasks MCP `undelete_task` on the original ID where Google supports restoration. Calendar MCP recreates the event from supported snapshot fields, meaning it gets a new event ID and Google-managed metadata can differ. Keep untrashes its saved note.
  * Records with `backend: "mcp"` use the MCP ID and tool. Existing REST records without a backend still go to their original APIs.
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

#### Approval and retries

When Google asks for form approval, the Worker returns `409 approval_required` with `display_summary: "Google approval needed"` and an `approval` object containing `id`, `service`, `tool`, `message`, `question` and `allow_once`. The Google continuation stays in KV and is bound to the original call, meaning the client sends a decision without sending tool arguments. After showing the prompt, submit the **same request** with `X-Approval-Id: <approval.id>` and `X-Approval-Decision: allow_once`. Send `deny` to decline. If Google requests another decision, use the new ID. Pending Undo also includes `undone: false`. If earlier actions in a capture already completed, the pending response includes their `actions` and `capture_id`. Calling Undo on that ID cancels the uncompleted part and reverses the confirmed actions. [Google approval protocol](https://developers.google.com/workspace/guides/mcp-elicitation)

Retries reuse saved Gemini responses and confirmed MCP results. If a write was sent and its response was lost, the Worker reports `write_outcome_unknown` without resending it. The KV journal and isolate-local guard preserve replay behavior, and KV's eventual consistency leaves a race between separate isolates that receive simultaneous requests for the same capture.

### 3.4 Gemini API Function Calling & Bounded Agentic Loop

Call `POST https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL}:generateContent` with header `x-goog-api-key: ${env.GEMINI_API_KEY}`, passing `tools: [{ functionDeclarations: [...] }]` and `temperature: 0.1`.

#### Complete Tool Matrix (12 Tools)

The Worker hosts the official Google MCP connections at `https://tasksmcp.googleapis.com/mcp/v1` and `https://calendarmcp.googleapis.com/mcp/v1`. It discovers and caches each server's advertised tools and schemas with `tools/list`, then invokes mapped operations with `tools/call` over stateless Streamable HTTP. The client sends the user's OAuth bearer, JSON content type, JSON/SSE accept header, language, protocol version, and form elicitation capability. The HTTP `Mcp-Method` header mirrors the JSON-RPC method, and `Mcp-Name` mirrors the tool name on `tools/call`, including approval replays. It reads JSON and SSE replies and checks the JSON-RPC ID, result, and errors. Gemini sees the fixed commands below, meaning a newly advertised Google tool requires an explicit Worker mapping before Gemini can use it. [Google tool reference](https://developers.google.com/workspace/guides/mcp-server-tools) · [Google transport and elicitation](https://developers.google.com/workspace/guides/mcp-elicitation)

1. **Google Tasks**
   * `list_tasks(list_name?, query?, include_completed?)` maps to `list_task_lists` when a named list is needed and `list_tasks` for paginated lookup.
   * `create_task(title, scheduled_iso?, due_iso?, notes?, list_name?)` maps to `create_task`. A timed Task sends `scheduledDate` (`YYYY-MM-DD`), `scheduledTime` (`HH:MM:SS`), and the IANA `timeZone`. A day-only schedule omits the time on creation. A request such as "due by Friday" sets the separate `deadlineDate` field. [Tasks create schema](https://developers.google.com/workspace/tasks/reference/mcp/tools_list/create_task)
   * `update_task(task_id, list_id, title?, scheduled_iso?, due_iso?, notes?, status?)` reads `get_task` for the snapshot and runs `update_task` or the status tools `complete_task` and `uncomplete_task`.
   * `delete_task(task_id, list_id)` snapshots via `get_task` and deletes a single item with `delete_task`. Google can restore a deleted item with `undelete_task` where supported. [Tasks restore schema](https://developers.google.com/workspace/tasks/reference/mcp/tools_list/undelete_task)
2. **Google Calendar**
   * `list_events(time_min_iso?, time_max_iso?, query?, calendar_id?)` maps to `list_events` and defaults to `[recorded_at - 1d, recorded_at + 14d]` and `primary`.
   * `create_event(summary, start_iso, end_iso?, all_day?, location?, description?, calendar_id?, popup_reminder_minutes?)` sends local `startTime` and `endTime` with the capture's IANA `timeZone`. Timed events default to a 30-minute duration. All-day events have an exclusive end date. Explicit popup reminders send `useDefaultReminders: false` and `overrideReminders: [{ "method": "popup", "minutes": N }]`, including `0` for the event start. [Calendar create schema](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/create_event)
   * `update_event(event_id, calendar_id?, summary?, start_iso?, end_iso?, all_day?, location?, description?, popup_reminder_minutes?, use_default_reminders?)` snapshots with `get_event`, then calls `update_event` for requested changes. If Undo restores a reminder override, it sends the original list. If the event used calendar defaults, Undo restores that setting. [Calendar update schema](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/update_event)
   * `delete_event(event_id, calendar_id?)` snapshots with `get_event` before `delete_event`.
3. **Google Keep (via Keep Adapter / Sidecar)**
   * `search_notes(query, labels?, include_archived?)` — Caps at top 5 matches.
   * `create_note(title, body?, list_items?, labels?)`
   * `update_note(note_id, title?, replace_body?, append_text?, add_list_items?, remove_list_items?, check_list_items?)` — Granular list/body operations prevent overwriting untouched items; snapshots prior note before mutating.
   * `delete_note(note_id)` — Soft delete (`POST /notes/:id/trash`) so Undo can untrash it.

#### Execution Loop & Safety Guardrails
1. **Bounded Tool-Call Loop (Max 3 Turns):** Turn 1 sends audio/text + `recorded_at`; Worker executes tool calls in order so each approval can pause the request and feeds `functionResponse` parts back up to a hard cap of 3 Gemini calls.
2. **Routing Rules:**
   * **Calendar Event vs. Task:** Specific time block, appointment, or commitment → `create_event`; action item or reminder → `create_task`.
   * **Note vs. Task:** Reference info, ideas, or multi-item lists without a deadline → `create_note`.
   * **Multi-Tool Utterances:** Emit all needed tool calls in one turn; Worker executes them in order and bundles all confirmed `UndoEntry` records under one `capture_id`.
3. **Read Before Mutate & Ambiguity Guardrail:**
   * Always resolve IDs via `list_*` / `search_notes` before `update_*` / `delete_*`.
   * 0 matches → `404 target_not_found`. 2+ ambiguous matches on destructive/ambiguous ops → `409 ambiguous_target` without mutating.
4. **Relative time:** The Worker gives Gemini the original capture instant, local wall clock, and time zone. It resolves `today`, `tomorrow`, `yesterday` and elapsed `+Nm` arguments from that instant, including after delayed upload. Gemini interprets other phrases such as "next Thursday" using the same local anchor. The Worker uses IANA zone rules at the target date and preserves elapsed Calendar duration across a DST transition. Local wall times in a spring-forward gap fail before a write. Ambiguous wall times use the first occurrence when a specific offset is absent.
5. **Watch Display Formatting:** `display_summary` (<= 48 chars) and `display_subtitle` (<= 32 chars).

---

### 3.5 KV Key Schema (Per-User Namespaced)

| Key Pattern | Value | TTL |
| :--- | :--- | :--- |
| `apikey:<sha256(apiKey)>` | JSON `{ userId, label, active, createdAt }` | None |
| `oauth:state:<nonce>` | JSON `{ userId }` | `600s` (10 min) |
| `oauth:google:refresh_token:<userId>` | Raw refresh token string | None (persistent) |
| `oauth:google:access_token:<userId>` | Short-lived access token | `expires_in - 120s` |
| `cache:gtasks:mcp:lists:<userId>` | MCP list IDs and titles with `backend: "mcp"` | `900s` (15 min) |
| `cache:google-mcp:tools:<service>:<userId>` | Discovered Google MCP schemas | `900s` (15 min) |
| `work:idem:<userId>:<client_capture_id>:*` and `work:undo:<userId>:<capture_id>:*` | Request fingerprint, Gemini/tool results, write attempts and approval continuations | `86400s` (24h) |
| `capture:pending:<userId>:<capture_id>` | Capture key used to stop a pending capture on partial Undo | `86400s` (24h) |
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
    ├── agent.ts              # Bounded 3-turn Gemini loop and fixed command dispatch
    ├── mcp.ts                # Google MCP transport, discovery, approvals, and checkpoints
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
| `UNDOING` | Spinner + `"Undoing..."`. | Calls `DELETE /v1/capture/:capture_id`. Shows `"Undone"` for 1.2s after `undone: true`. |
| `APPROVAL_REQUIRED` (watch follow-up) | Show Google's preview, question, and review choices. | Resume with the same capture or Undo request and the chosen decision. Older clients can display the Worker's `display_summary` through their error path. |
| `QUEUED_OFFLINE` | Cloud-off icon + `"Saved offline"` + `"Will sync automatically"`. | Single buzz; auto-`finish()` after 2.0s. |
| `ERROR` | Red icon + server `display_summary` (`"No speech detected"`, `"Item not found"`, `"Multiple matches found"`) + **Close** button. | Triple-buzz on error. Network/5xx errors fall through to `QUEUED_OFFLINE`. |

### 4.5 Offline Queue & `WorkManager` Sync
* Persist every recording to Room (`PendingCaptureEntity` with `recordedAtIso` captured at **recording start**) before attempting upload.
* Foreground upload if `NET_CAPABILITY_INTERNET` and `NET_CAPABILITY_VALIDATED`; otherwise enqueue `UploadCaptureWorker` (`NetworkType.CONNECTED`, 15s exponential backoff).
* Treat invalid input and unmatched targets as permanent errors. An approval-aware client retains the original capture for `409 approval_required` and waits for the user's decision. For `write_outcome_unknown`, surface the need to check Google before starting a new capture.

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
  7. **MCP timing and approval:** Mock delayed uploads around midnight UTC and DST, timed Tasks, Calendar popups, capture and Undo approvals, and retry using stored checkpoints within the KV retention window.

### Milestone 2: Wear OS App (`wear-app/`)
* **Deliverables:** Installable APK configured via `local.properties` pointing at the deployed Worker.
* **Acceptance Tests:**
  1. **Online CRUD flow:** Double-press Home → speak create/modify command → tap screen → confirmation card appears → change reflected in Tasks / Calendar / Keep.
  2. **Undo flow:** Tap **Undo** → created item removed or modified/deleted item restored.
  3. **Error display:** Delete non-existent item → watch shows `"Item not found"` cleanly without retrying.
  4. **Offline flow:** Airplane Mode → speak *"Remind me in 2 hours to stretch"* → `"Saved offline"` → reconnect 10 min later → the Worker resolves time relative to `recorded_at` and `timezone`, syncs, and leaves 0 `.m4a` files.

## 6. Local Google OAuth and Postman verification

### Google Cloud Console

1. Select the project that owns the Worker's Google OAuth client. Go to **APIs & Services → Library**, open **Tasks MCP API** (`tasksmcp.googleapis.com`), and click **Enable**. Repeat for **Calendar MCP API** (`calendarmcp.googleapis.com`) and **Google Calendar API** (`calendar-json.googleapis.com`). Keep **Google Tasks API** (`tasks.googleapis.com`) enabled if you have REST-backed Task Undo records to verify. [Tasks setup](https://developers.google.com/workspace/tasks/guides/configure-mcp-server) · [Calendar setup](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server)
2. In **Google Auth Platform → Clients**, open the existing **Web application** client. Check **Use this client for an AI-powered agent** and save it if the setting can be edited. If the existing client cannot be updated, or also handles a separate non-agent app, use **Create Client → Web application**, select that setting and use the new ID and secret in the Worker.
3. Under **Authorized redirect URIs** add `http://localhost:8787/auth/callback` exactly. In **Google Auth Platform → Data Access → Add or Remove Scopes**, configure the scopes below. For an External app in Testing, add the Google account under **Audience → Test users**. Testing refresh tokens for these scopes can expire after seven days. Google's Personal mode setup is also available for a single Google account. [Tasks OAuth setup](https://developers.google.com/workspace/tasks/guides/configure-mcp-server) · [Calendar OAuth setup](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server)
   * `https://www.googleapis.com/auth/tasks`
   * `https://www.googleapis.com/auth/calendar.events`

### Wrangler configuration

Use `worker/.dev.vars` for the local credentials. Keep the same setup secret and working Gemini key. Use empty values for Keep if it is disabled.

```dotenv
AUTH_SETUP_SECRET="<EXISTING_SETUP_SECRET>"
GEMINI_API_KEY="<GEMINI_API_KEY>"
GOOGLE_CLIENT_ID="<AI_AGENT_WEB_CLIENT_ID>.apps.googleusercontent.com"
GOOGLE_CLIENT_SECRET="<AI_AGENT_WEB_CLIENT_SECRET>"
KEEP_BRIDGE_TOKEN=""
```

Here is the local shape of `worker/wrangler.toml`. Keep the namespace ID, model, and any working Keep configuration you already have, and set the callback to the exact Google redirect URI.

```toml
name = "wearos-harness"
main = "src/index.ts"
compatibility_date = "2025-01-01"

[[kv_namespaces]]
binding = "PIPELINE_KV"
id = "<EXISTING_PIPELINE_KV_NAMESPACE_ID>"

[vars]
GEMINI_MODEL = "gemini-2.5-flash"
DEFAULT_TASKS_LIST = "My Tasks"
DEFAULT_CALENDAR_ID = "primary"
KEEP_BRIDGE_URL = ""
GOOGLE_REDIRECT_URI = "http://localhost:8787/auth/callback"
```

Stop the old Wrangler process with **Ctrl+C**, then restart it from `worker/` using the same persistence directory as before. This preserves the watch key registration. If you already used `--persist-to`, pass that same path again. [Wrangler local data](https://developers.cloudflare.com/workers/development-testing/local-data/)

```powershell
cd C:\Users\Ben\Documents\wearos-harness\worker
npm run dev -- --port 8787
```

Open `http://localhost:8787/auth/login?secret=<URL_ENCODED_SETUP_SECRET>&user_id=<URL_ENCODED_WATCH_USER_ID>` in your browser, using the exact Worker `user_id` originally passed to `POST /admin/keys`. Sign in to the intended Google account and grant both scopes. The callback should show **Authorization complete.** Send `GET http://localhost:8787/health` without authentication and check `oauth_configured: true`. The health flag means that a refresh token exists in KV. Successful authenticated captures in both Google services verify that the new grant works. Keep `.dev.vars`, `.wrangler/`, and any custom persistence directory containing OAuth and API key state out of Git. Use a local secret variable for the watch bearer in Postman.

### Postman live test

Open the **wearos-harness** collection in Postman, select the **wearos-harness - Local** environment, set the local `admin_secret` to `AUTH_SETUP_SECRET`, and set `user_id` to the ID tied to your watch key. Under **Setup**, send **Reauthorize Google**. It calls `GET /auth/login?user_id=<userId>` with `X-Admin-Secret: {{admin_secret}}` and `Accept: application/json`. The Worker returns a short-lived `authorization_url`. Open it in your browser, grant Tasks and Calendar permissions, and wait for **Authorization complete.** Keep your existing watch key for the tests below.

Set local Postman variables `base_url = http://localhost:8787`, `watch_key = <EXISTING_WATCH_BEARER>` and `timezone = America/New_York`. Use the IANA time zone of the phone/watch you are testing if it differs. To set representatively short times, run this pre-request script once on a throwaway `GET {{base_url}}/health` request, then remove the script or leave it only on that request. It records a single anchor at the current minute. Generate a fresh pair for each new run, and keep the same values while retrying a capture or approval.

```javascript
const now = new Date(Math.floor(Date.now() / 60000) * 60000);
pm.environment.set("recorded_at", now.toISOString());
pm.environment.set("task_capture_id", pm.variables.replaceIn("{{$guid}}"));
pm.environment.set("calendar_capture_id", pm.variables.replaceIn("{{$guid}}"));
console.log("Task notification", new Date(now.getTime() + 5 * 60000).toISOString());
console.log("Calendar popup", new Date(now.getTime() + 7 * 60000).toISOString());
console.log("Calendar start", new Date(now.getTime() + 8 * 60000).toISOString());
```

**Task request**

```http
POST {{base_url}}/v1/capture
Authorization: Bearer {{watch_key}}
Content-Type: application/json
Idempotency-Key: {{task_capture_id}}
```

```json
{
  "transcript": "Remind me in 5 minutes to take out the trash. Title it Postman Trash.",
  "recorded_at": "{{recorded_at}}",
  "timezone": "{{timezone}}",
  "client_capture_id": "{{task_capture_id}}"
}
```

Expect `201 Created` on first completion, with the capture ID, the echoed client capture ID, and one action like the example below. Save `capture_id` as `task_undo_id`.

```json
{
  "capture_id": "cap_<uuid>",
  "client_capture_id": "<task_capture_id>",
  "transcript": "Remind me in 5 minutes to take out the trash. Title it Postman Trash.",
  "actions": [
    {
      "domain": "tasks",
      "op": "create",
      "title": "Postman Trash",
      "external_id": "<Google Tasks MCP ID>",
      "backend": "mcp",
      "detail": "<YYYY-MM-DD HH:MM IANA time zone>"
    }
  ],
  "display_summary": "Postman Trash",
  "display_subtitle": ""
}
```

**Calendar request**

```http
POST {{base_url}}/v1/capture
Authorization: Bearer {{watch_key}}
Content-Type: application/json
Idempotency-Key: {{calendar_capture_id}}
```

```json
{
  "transcript": "Put Postman Dinner on my calendar in 8 minutes for 30 minutes with a popup reminder 1 minute before.",
  "recorded_at": "{{recorded_at}}",
  "timezone": "{{timezone}}",
  "client_capture_id": "{{calendar_capture_id}}"
}
```

Expect `201 Created` with the same response fields, a distinct `capture_id`, and an action like this one. Save `capture_id` as `calendar_undo_id`. Display text may vary with Gemini.

```json
{
  "domain": "calendar",
  "op": "create",
  "title": "Postman Dinner",
  "external_id": "<Google Calendar event ID>",
  "backend": "mcp",
  "detail": "<saved event start>"
}
```

**Approvals and retry**

If either capture or Undo responds `409` with the following fields, review Google's preview before choosing. Keep the method, URL, bearer, and original capture body and idempotency key. Add `X-Approval-Id: <approval.id>` and `X-Approval-Decision: allow_once` when the response offers `allow_once: true`, or use `deny` to decline. The same capture returns `201` when Google completes it. An identical repeat after successful completion returns `200` with the cached capture and no extra write. Undo returns `200` after all reversals complete. A denial returns `403 approval_denied` and there may be a capture ID and action list if earlier commands in that capture completed.

```json
{
  "error": "approval_required",
  "display_summary": "Google approval needed",
  "approval": {
    "id": "<approval UUID>",
    "service": "calendar",
    "tool": "create_event",
    "message": "<Google action preview>",
    "question": "<Google confirmation question>",
    "allow_once": true
  }
}
```

**Verify the saved items, notifications, and Undo**

1. In your signed-in Google Tasks app, open **Postman Trash** and check the scheduled date and time against the Task timestamp from Postman. In Google Calendar, open **Postman Dinner** and check the local start, 30-minute duration, and a notification one minute before the start.
2. With notifications allowed on the phone and mirrored or enabled on the Galaxy Watch, wait for the Task notification at +5 minutes and the Calendar popup at +7 minutes. Record what arrives on Android and what arrives on the watch separately. Check the apps' notification settings if either is missing. [Google Tasks notification settings](https://support.google.com/tasks/answer/13486720?co=GENIE.Platform%3DAndroid&hl=en)
3. After the notifications, send the following request first with `{{task_undo_id}}`, then with `{{calendar_undo_id}}`. There is no body or idempotency header. If Google asks for approval to delete, use the same DELETE with the approval headers above.

```http
DELETE {{base_url}}/v1/capture/{{task_undo_id}}
Authorization: Bearer {{watch_key}}
```

```json
{
  "capture_id": "cap_<uuid>",
  "undone": true,
  "reverted_count": 1
}
```

4. Refresh Google Tasks and Calendar and confirm both test items are gone. Repeat either DELETE and expect `200` with `reverted_count: 0`. To check live update Undo, make a fresh capture that reschedules the same test Task or changes the test event popup before deleting the test items, then Undo that update and compare the restored schedule/reminder in Google. The automated suite already exercises update and delete restoration, including older REST captures. The live test covers provider behavior and notification delivery on the account and devices.
