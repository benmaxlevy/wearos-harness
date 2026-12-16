# Design Doc: Wear OS Voice-to-AI Capture Pipeline (v2 — Full CRUD)

**Status:** The Worker capture pipeline, D1-backed `/setup` portal, watch pairing (`/pairing/start`, `/pairing/poll`), owner migration (`POST /admin/migrate-owner`), and Wear OS runtime pairing (`wear-app/`) are implemented and verified with local mocked/Miniflare suites. Live Google OAuth and physical Galaxy Watch Ultra verification remain owner-executed steps. The first rollout is restricted to one owner, using the same account and device model intended for self-service signup later.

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
3. **Setup page (`/setup`):** A page served by the Worker lets users sign in with Google, connect or reconnect Tasks and Calendar, and link or remove watches. The first rollout admits the owner's Google account via `ENROLLMENT_MODE = "restricted"`. The D1 schema supports additional accounts and multiple watches per account.

### Capabilities Matrix
| Domain | Target Service | Read / Resolve | Create | Modify | Delete |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tasks** | Google Tasks | `list_tasks` | `create_task` | `update_task` | `delete_task` |
| **Events** | Google Calendar | `list_events` | `create_event` | `update_event` | `delete_event` |
| **Notes** | Google Keep | `search_notes` | `create_note` | `update_note` | `delete_note` |

### Explicit Non-Goals
* **No companion Android phone app:** Wear OS automatically proxies HTTPS requests over Bluetooth when paired. Do not implement the Wear OS Data Layer API.
* **No note/task/calendar browsing or editing UI on the watch:** Google Tasks, Google Calendar, and Google Keep remain the reading surfaces.
* **No OAuth flow on the watch:** Google sign-in and consent happen in a phone or desktop browser. The linked watch stores its own Worker bearer credential and can link again without rebuilding the app.
* **No conversational follow-up on the watch:** Ambiguous destructive commands fail with a clear response. Google approval is a distinct confirmation of a specific pending action.

---

## 2. End-to-End Request Lifecycle

1. **Trigger:** User double-presses the Galaxy Watch Ultra Home button (or taps a Watch Face Complication).
2. **Capture:** A linked watch launches straight into `RECORDING`, vibrates briefly, and records mono AAC audio while saving `recorded_at` (ISO-8601 with an offset), the IANA `timezone`, and a UUID `client_capture_id`. An unlinked watch opens **Link watch** first.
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
* **KV Namespace (`PIPELINE_KV`):** Stores per-user Google OAuth tokens, MCP tool/list caches, idempotency records, and Undo snapshots. Also stores legacy `apikey:` hashes and `oauth:state:` entries until `RETIRE_LEGACY_AUTH = "true"`.
* **D1 Database (`DB`):** Configured via `wrangler.toml` (`database_name = "wearos-harness"`, `migrations_dir = "migrations"` with `0001_setup_auth.sql` and `0002_watch_pairing.sql`). Stores `users`, `sessions`, `oauth_transactions`, `devices`, `pairing_attempts`, and `rate_limits`. Uses primary-pinned reads (`withSession("first-primary")`) for session/device checks and `db.batch()` transactions for pairing approval, credential delivery, and owner migration so a removed watch loses access on its next request. [D1 Worker API](https://developers.cloudflare.com/d1/worker-api/d1-database/) · [D1 read routing](https://developers.cloudflare.com/d1/best-practices/read-replication/)


#### Environment Variables & Secrets (`wrangler.toml` + `wrangler secret put`)
| Name | Type | Description |
| :--- | :--- | :--- |
| `GEMINI_MODEL` | `vars` | Configurable model ID (e.g., `gemini-2.5-flash`). |
| `DEFAULT_TASKS_LIST` | `vars` | Default Google Tasks list name (e.g., `"My Tasks"`). |
| `DEFAULT_CALENDAR_ID` | `vars` | Default Google Calendar ID (`"primary"`). |
| `KEEP_BRIDGE_URL` | `vars` | Base URL for the Google Keep HTTP sidecar bridge. |
| `GOOGLE_REDIRECT_URI` | `vars` | Legacy manual OAuth callback URL (`https://<worker-domain>/auth/callback` or `http://localhost:8787/auth/callback`). |
| `GOOGLE_SIGNIN_REDIRECT_URI` | `vars` | OIDC sign-in callback URL for `/setup/callback`. |
| `GOOGLE_CONNECT_REDIRECT_URI` | `vars` | Session-bound Tasks/Calendar consent callback URL for `/setup/google/callback`. |
| `ENROLLMENT_MODE` | `vars` | `"restricted"` (default, allowlist only) or `"open"` (self-service signup). |
| `ALLOWED_GOOGLE_SUBS` | `vars` | Comma-separated verified Google `sub` allowlist used when `ENROLLMENT_MODE` is `"restricted"`. |
| `RETIRE_LEGACY_AUTH` | `vars` | `"false"` (default during migration) or `"true"` (disables `/admin/keys`, `/auth/*` with `410` and disables KV `apikey:` fallback). |
| `AUTH_SETUP_SECRET` | `secret` | Legacy operator secret for manual key issuance and Google authorization. |
| `GEMINI_API_KEY` | `secret` | Gemini API key. |
| `GOOGLE_CLIENT_ID` | `secret` | OAuth 2.0 Web Client ID from Google Cloud Console. |
| `GOOGLE_CLIENT_SECRET` | `secret` | OAuth 2.0 Client Secret from Google Cloud Console. |
| `KEEP_BRIDGE_TOKEN` | `secret` | Shared bearer token for the Google Keep HTTP bridge. |

---

### 3.2 Authentication & Security

#### Browser setup and device linking

1. **Sign in to the setup page.** Serve a small, responsive page at `/setup` from the Hono Worker. Verify the Google OpenID Connect ID token and bind the callback to the initiating browser using OAuth state and an OpenID Connect nonce. Map the verified Google subject (`sub`) to an internal `userId`. Use an HTTP-only, secure session cookie and protect state-changing actions against CSRF. The Worker derives the account for each action from the session. Emails can change, so use them for display and use the Google subject for account ownership. [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
2. **Connect Google Tasks and Calendar.** From the signed-in page, request offline access to the two existing scopes. Bind the authorization attempt to the browser session and verify that the Google account granting access matches the signed-in account before saving tokens. Reuse the Worker's per-user token refresh flow. Show connection status for the signed-in account, and offer **Reconnect Google** when the grant has expired or been revoked. Reconnecting uses the same account and device records.
3. **Link a watch.** The watch starts a pairing attempt over HTTPS and displays a short-lived code. The user enters the code on the signed-in page and confirms the link. The watch polls using a separate, high-entropy secret. Rate-limit attempts, expire unclaimed codes, and use a D1 transaction to bind the attempt to one account and issue one device credential. Allow the same watch to retry delivery until the attempt expires without creating another credential. Store the device credential by hash and keep any temporary delivery data protected. [Device authorization flow](https://www.rfc-editor.org/rfc/rfc8628.html)
4. **Manage watches.** Show a device label and link date for each of the signed-in user's watches. **Remove** revokes that device's credential. Each `/v1/*` request still uses `Authorization: Bearer <token>`, and the Worker resolves the account from the active credential. Keep Google tokens, captures, cached data, and Undo scoped by the same internal `userId`. Return `401` for invalid or revoked device credentials.
5. **Start with a private rollout.** Restrict enrollment to an operator-configured allowlist of verified Google subjects (`ENROLLMENT_MODE = "restricted"` and `ALLOWED_GOOGLE_SUBS`) and add only the owner's account initially. Use that same account model when opening self-service signup later (`ENROLLMENT_MODE = "open"`), with one account per Google subject and no application-level user-count cap. See [rollout and migration](#7-rollout-and-migration).

#### Legacy manual setup (during migration)

1. **API Key Provisioning & Watch-to-Worker Auth:**
   * `POST /admin/keys` (gated by `AUTH_SETUP_SECRET` via constant-time comparison) generates a high-entropy API key for a `user_id` and stores only its SHA-256 hash in KV at `apikey:<sha256(apiKey)>` → `{ userId, label, active, createdAt }`.
   * Every `/v1/*` route MUST extract `Authorization: Bearer <token>`, compute `sha256(token)`, look up `apikey:<hash>` in `PIPELINE_KV`, verify `active === true`, and attach `userId` to the Hono request context. Return `401 Unauthorized` on missing, invalid, or inactive keys.
2. **One-Time Google OAuth Flow (Desktop Browser):**
   * Enable Tasks MCP API, Calendar MCP API and Google Calendar API in the OAuth client's project. Use a Web application OAuth client with **Use this client for an AI-powered agent** enabled. See [manual setup](#6-manual-setup-and-postman-verification-legacy-flow-during-migration) for consent and legacy Undo requirements. Set `RETIRE_LEGACY_AUTH = "true"` after migration to retire `/admin/keys`, `/auth/login`, `/auth/callback`, and KV `apikey:` lookup.
   * **Scopes:** `https://www.googleapis.com/auth/tasks` and `https://www.googleapis.com/auth/calendar.events`.
   * The current Postman setup sends `GET /auth/login?user_id=<userId>` with `X-Admin-Secret` and `Accept: application/json`. The Worker validates the secret, stores a random `state` nonce at `oauth:state:<nonce>` with `{ userId }` and a 10-minute TTL, and returns the Google authorization URL.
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

The first two rows describe the legacy manual auth flow (`RETIRE_LEGACY_AUTH = "false"`). D1 (`0001_setup_auth.sql`, `0002_watch_pairing.sql`) holds user mappings, browser sessions, OAuth transactions, pairing attempts, rate limits, and device credential hashes; `cache:google:oidc:jwks` caches Google OIDC public keys in KV (`3600s` TTL).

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
├── migrations/
│   ├── 0001_setup_auth.sql   # users, sessions, oauth_transactions
│   └── 0002_watch_pairing.sql# devices, pairing_attempts, rate_limits
└── src/
    ├── types/
    │   ├── env.ts            # Env bindings, ErrorCode, ApiErrorResponse
    │   ├── auth.ts           # ApiKeyRecord, OAuthStateRecord, key provisioning types
    │   ├── capture.ts        # CaptureJsonRequest, CaptureResponse, UndoResponse, HealthResponse
    │   ├── sinks.ts          # Task/Event/Keep item & snapshot types, UndoEntry, 12 tool I/O types
    │   ├── sinks.ts          # Task/Event/Keep item & snapshot types, UndoEntry, 12 tool I/O types
    │   ├── gemini.ts         # Gemini FunctionDeclaration, Content, GenerateRequest/Response
    │   ├── setup.ts          # /setup view models, D1 session/user/OAuth tx types, OIDC claims
    │   ├── pairing.ts        # /pairing/start & /pairing/poll contracts, D1 device/attempt rows
    │   └── migration.ts      # OwnerMigrationRequest, OwnerMigrationResponse, conflict errors
    ├── utils/
    │   ├── base64.ts         # Chunk-safe ArrayBuffer -> base64 (8 KB chunks, avoids stack overflow)
    │   ├── format.ts         # Watch display_summary (<=48 chars) & display_subtitle (<=32 chars)
    │   └── http.ts           # Shared fetchJson + UpstreamError helper
    ├── sinks/
    │   ├── googleTasks.ts    # list/create/update/delete + snapshot & list cache
    │   ├── googleCalendar.ts # list/create/update/delete + snapshot
    │   └── googleKeep.ts     # Keep HTTP bridge client (search/create/update/trash/untrash)
    ├── auth.ts               # Key hashing/provisioning, Bearer middleware, OAuth & token refresh
    ├── db.ts                 # Primary-pinned D1 queries & atomic batch transactions
    ├── oidc.ts               # Google OIDC ID token signature & nonce verification
    ├── setup.ts              # /setup portal, Google sign-in/consent & device management
    ├── pairing.ts            # /pairing/start & /pairing/poll handlers + encrypted delivery
    ├── migration.ts          # POST /admin/migrate-owner idempotent owner & key migration
    ├── tools.ts              # All 12 Gemini FunctionDeclaration schemas & system prompt
    ├── agent.ts              # Bounded 3-turn Gemini loop and fixed command dispatch
    ├── mcp.ts                # Google MCP transport, discovery, approvals, and checkpoints
    ├── undo.ts               # Reverse-order snapshot Undo executor
    └── index.ts              # Hono router, /health, /admin/*, /auth/*, /pairing/*, /setup/*, /v1/*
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
| `LINK_REQUIRED` | **Link watch**, followed by the setup page address and pairing code | Wait for browser approval and offer a fresh code if the attempt expires. Open this screen again if the Worker rejects the saved credential. |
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
* On device `401`, pause uploads and prompt the user to link the watch again. Resume queued captures only when the watch links to the same account that recorded them. For `google_authorization_required`, direct the user to **Reconnect Google** on the setup page.

### 4.6 Watch Configuration & Sideloading
* Configure **only** `WORKER_BASE_URL` in gitignored `local.properties` at the repository root (copied from `local.properties.example`; never bake a watch API key into the APK). At runtime, the watch calls `/pairing/start` and stores the paired `device_token` in app-private storage encrypted with a key held in Android Keystore. The same APK can link again after revocation or reinstall. [Android Keystore](https://developer.android.com/privacy-and-security/keystore)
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
* **Deliverables:** Installable APK pointing at the deployed Worker, with runtime watch pairing and relinking through the setup page.
* **Acceptance Tests:**
  1. **Online CRUD flow:** Double-press Home → speak create/modify command → tap screen → confirmation card appears → change reflected in Tasks / Calendar / Keep.
  2. **Undo flow:** Tap **Undo** → created item removed or modified/deleted item restored.
  3. **Error display:** Delete non-existent item → watch shows `"Item not found"` cleanly without retrying.
  4. **Offline flow:** Airplane Mode → speak *"Remind me in 2 hours to stretch"* → `"Saved offline"` → reconnect 10 min later → the Worker resolves time relative to `recorded_at` and `timezone`, syncs, and leaves 0 `.m4a` files.
  5. **Pairing and recovery:** Link a fresh install, capture and undo, revoke the watch from the page, then link it again using the same APK. Verify that the revoked key cannot make new requests, a second watch keeps working, and queued recordings cannot move to another account.

### Planned account and pairing work

Implement the setup page and Google account connection, then the Worker pairing endpoints and Wear OS link screen. Verify with the owner's live Google account and two isolated accounts in automated tests. See [implementation tickets](tickets.md#wave-9--web-setup-and-watch-pairing).

## 6. Manual setup and Postman verification (legacy flow during migration)

This walkthrough applies to the legacy manual auth flow (`POST /admin/keys`, `GET /auth/login`, `GET /auth/callback`). It remains usable while `RETIRE_LEGACY_AUTH` is `"false"` (the default in `wrangler.toml`) or unset during owner migration; once `RETIRE_LEGACY_AUTH = "true"`, these legacy endpoints return `410 Gone` and `/v1/*` accepts only D1-backed device tokens. See [Rollout and migration](#7-rollout-and-migration) for `/setup` browser auth, watch pairing, and owner migration.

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

Start Google authorization from Postman as described below, then open its returned URL in your browser. Sign in to the intended Google account and grant both scopes. The callback should show **Authorization complete.** Send `GET http://localhost:8787/health` and check `oauth_configured: true`. The health flag means that a refresh token exists in KV. Successful authenticated captures in both Google services verify that the new grant works. Keep `.dev.vars`, `.wrangler/`, and any custom persistence directory containing OAuth and API key state out of Git. Use a local secret variable for the watch bearer in Postman.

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

## 7. Rollout and migration

### 7.1 Local D1 & OAuth setup

1. **Apply D1 migrations locally** (and against the remote D1 database before deploying):
   ```powershell
   cd C:\Users\Ben\Documents\wearos-harness\worker
   npx wrangler d1 migrations apply wearos-harness --local
   npx wrangler d1 migrations list wearos-harness --local
   ```
   This applies `migrations/0001_setup_auth.sql` (`users`, `sessions`, `oauth_transactions`) and `migrations/0002_watch_pairing.sql` (`devices`, `pairing_attempts`, `rate_limits`). Use separate local and deployed `PIPELINE_KV` and `DB` bindings so local testing stays isolated from production.
2. **Register Google OAuth redirect URIs:** In Google Cloud Console (**Google Auth Platform → Clients → Authorized redirect URIs**), register all active environment callbacks:
   * Local dev: `http://localhost:8787/setup/callback` and `http://localhost:8787/setup/google/callback` (keep `http://localhost:8787/auth/callback` only until legacy auth is retired).
   * Deployed Worker: `https://<worker-domain>/setup/callback` and `https://<worker-domain>/setup/google/callback`.
   * Keep `openid`, `email`, `https://www.googleapis.com/auth/tasks`, and `https://www.googleapis.com/auth/calendar.events` configured under **Data Access → Add or Remove Scopes**, with **Use this client for an AI-powered agent** enabled.
3. **Configure restricted enrollment (`wrangler.toml` / `.dev.vars`):**
   ```toml
   [vars]
   GOOGLE_SIGNIN_REDIRECT_URI = "http://localhost:8787/setup/callback"
   GOOGLE_CONNECT_REDIRECT_URI = "http://localhost:8787/setup/google/callback"
   ENROLLMENT_MODE = "restricted"
   ALLOWED_GOOGLE_SUBS = "<OWNER_GOOGLE_SUB>"
   RETIRE_LEGACY_AUTH = "false"
   ```
   Keep `AUTH_SETUP_SECRET`, `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `KEEP_BRIDGE_TOKEN` in `worker/.dev.vars` locally or `wrangler secret put` in production.

### 7.2 First rollout — owner only

1. Start the Worker (`npm run dev -- --port 8787` or deploy with `npx wrangler deploy`).
2. Open `/setup` on a phone or desktop browser, click **Sign in with Google** (`/setup/signin`), and confirm only the allowlisted owner `sub` is admitted (`403` for any other Google account).
3. On `/setup`, click **Connect Google** (or **Reconnect Google**) and grant Google Tasks and Google Calendar access. Confirm both badges show **Connected**.
4. Configure `local.properties` at the repository root (copied from `local.properties.example`) with **only** `WORKER_BASE_URL` (no static API key), then pair and sideload the APK to the Galaxy Watch Ultra:
   ```powershell
   adb pair <WATCH_IP>:<PAIRING_PORT>
   adb connect <WATCH_IP>:<DEBUG_PORT>
   ./gradlew :wear-app:installDebug
   ```
5. Open **Link watch** on the watch (`POST /pairing/start`), enter the 8-character code on `/setup` (`POST /setup/devices/link`), and wait for the watch to receive and encrypt its `device_token` in Android Keystore via `POST /pairing/poll`.
6. Verify a live voice capture and **Undo** on the watch, then test **Remove** on `/setup` (`POST /setup/devices/:deviceId/remove`), confirm the watch returns `401` and re-opens **Link watch**, and relink using the exact same installed APK without reinstalling.

### 7.3 Migrating the current owner account

Run this procedure while `RETIRE_LEGACY_AUTH` is `"false"` so existing watch keys and legacy KV data remain active during verification:

1. **Bind Google `sub` and import legacy KV keys:** Call `POST /admin/migrate-owner` with `X-Admin-Secret: <AUTH_SETUP_SECRET>`:
   ```powershell
   curl -X POST http://localhost:8787/admin/migrate-owner `
     -H "X-Admin-Secret: <AUTH_SETUP_SECRET>" `
     -H "Content-Type: application/json" `
     -d '{"user_id":"<EXISTING_USER_ID>","google_sub":"<OWNER_GOOGLE_SUB>","email":"<OWNER_EMAIL>"}'
   ```
   The Worker checks D1 `users` and `devices` for conflicts (`409 migration_conflict` with zero mutations if either `user_id` or `google_sub` maps elsewhere), inserts `(user_id, google_sub)` with `google_connected_at = NULL`, imports `apikey:*` records belonging to `user_id` into D1 `devices` (preserving `active: false` as `revoked_at` non-null), and preserves all existing `oauth:google:*`, `idem:*`, `undo:*`, and `cache:*` KV keys under `<EXISTING_USER_ID>`.
2. **Verify repeatability:** Rerunning `POST /admin/migrate-owner` with the same `(user_id, google_sub)` is safe and idempotent (`imported_devices: 0`, `skipped_existing_devices` incremented, and any D1 revocations preserved).
3. **Reconnect Google to bind the verified grant:** Sign in at `/setup` as the owner. Because the migrated account has `google_connected_at = NULL`, `/setup` displays **Reconnect needed** and **Reconnect Google** even if a legacy KV refresh token exists. Click **Reconnect Google** and complete consent with the same Google account so `/setup/google/callback` verifies `sub`, replaces the KV tokens under `<EXISTING_USER_ID>`, and marks both services **Connected** while keeping migrated watch keys valid.
4. **Verify migrated devices and KV records:** Test `/v1/capture` and `DELETE /v1/capture/:capture_id` (including any pre-migration Undo snapshots under `<EXISTING_USER_ID>`), confirm revoked legacy keys return `401`, and verify any newly paired watches work alongside migrated keys.
5. **Retire legacy auth:** Once verified, set `RETIRE_LEGACY_AUTH = "true"` in `wrangler.toml` (vars) and redeploy/restart. `POST /admin/keys`, `GET /auth/login`, and `GET /auth/callback` now return `410 Gone` (`legacy_auth_retired`), and `/v1/*` authenticates exclusively against D1 `devices`.

### 7.4 Opening self-service enrollment later

Do **not** set `ENROLLMENT_MODE = "open"` in production until all three prerequisites below are satisfied:

1. **Google OAuth verification:** Use a dedicated External production Google OAuth client with **Use this client for an AI-powered agent** enabled and complete Google OAuth verification for `https://www.googleapis.com/auth/tasks` and `https://www.googleapis.com/auth/calendar.events`. Unverified External apps presenting the unverified-app screen are capped at **100 new users**, and Google authorization/API rate limits still apply after verification. [Workspace MCP OAuth setup](https://developers.google.com/workspace/guides/configure-mcp-servers) · [Google OAuth user caps](https://support.google.com/cloud/answer/15549945?hl=en) · [Google authorization rate limits](https://support.google.com/cloud/answer/9028764)
2. **Per-account usage limits & shared Gemini budget:** Enforce per-account capture/pairing rate limits (beyond the existing `/pairing/start` IP and `/setup/devices/link` user windows) and configure alerts/caps for the shared `GEMINI_API_KEY` and Cloudflare Workers/D1/KV quotas so one account cannot exhaust capacity for other users.
3. **Google Keep bridge multi-user isolation:** The Keep adapter forwards `X-User-Id` (`worker/src/sinks/googleKeep.ts`) to `KEEP_BRIDGE_URL`. Before allowing additional accounts to use Keep, verify that the Keep bridge enforces strict per-`X-User-Id` credential and note isolation (or leave `KEEP_BRIDGE_URL` disabled for multi-user deployments until verified).

### 7.5 Pending live owner & physical Galaxy Watch checks

Automated tests (`npm test`) run 100% locally with Miniflare D1, in-memory KV, and mocked `fetch` (zero live Google, Gemini, or Keep calls). The following checks require manual owner execution:

* **Live Google OAuth & MCP (`WKR-013`):** Complete `/setup/signin` and `/setup/google/connect` with the live owner Google account, run the Tasks/Calendar schedule, popup reminder, and Undo checks against live Google services, and verify notification delivery on Android and the paired watch.
* **Physical Samsung Galaxy Watch Ultra (`WEAR-001`):** Sideload the APK built with `WORKER_BASE_URL`, complete **Link watch** via `/setup`, verify foreground + offline `WorkManager` capture and Undo, revoke via **Remove** on `/setup`, confirm queued captures pause on `401` and resume only after relinking to the same account, and confirm `google_authorization_required` prompts browser reconnection.
