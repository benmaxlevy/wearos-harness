# Implementation Tickets: wearos-harness

The tickets cover the Worker capture API, mocked test suites, and the planned browser setup and watch pairing rollout. The stack is Cloudflare Workers, TypeScript, Hono, Vitest, KV (`PIPELINE_KV`), D1 for planned auth state, and Kotlin with Jetpack Compose for Wear OS.

Waves 1–8 document the original implementation. The manual key and OAuth flow and owner migration endpoint have since been retired. Wave 9 adds Google sign-in, the setup page, and runtime pairing. See the [current setup guide](design-doc.md#6-google-setup-and-postman-verification). The first deployment admits one owner through a configurable enrollment restriction. Account and device records support self-service signup later without an application-level user-count cap.

Put shared Worker types in `worker/src/types/` using `type` over `interface`. Follow KISS and DRY. Keep live API calls out of `npm test`.

---

## Wave 1: Foundation

### `WKR-001`: Project Scaffold, Tooling, TypeScript Config & Test Harness
- **Status:** `DONE`
- **Wave:** 1
- **Depends On:** None
- **Files:**
  - `worker/package.json`
  - `worker/tsconfig.json`
  - `worker/wrangler.toml`
  - `worker/vitest.config.ts`
  - `worker/.dev.vars.example`
  - `worker/src/types/env.ts`
  - `worker/src/index.ts`
  - `worker/test/helpers/mockKv.ts`
  - `worker/test/helpers/mockFetch.ts`
  - `worker/test/health.test.ts`

#### Implementation Details
1. **`worker/package.json`:**
   - Dependencies: `hono`.
   - DevDependencies: `typescript`, `vitest`, `wrangler`, `@cloudflare/workers-types`.
   - Scripts: `"typecheck": "tsc --noEmit"`, `"test": "vitest run"`, `"dev": "wrangler dev"`.
2. **`worker/tsconfig.json`:**
   - Strict TypeScript (`"strict": true`, `"noImplicitAny": true`, `"noUncheckedIndexedAccess": true`, `"target": "ES2022"`, `"module": "ESNext"`, `"moduleResolution": "bundler"`, `"types": ["@cloudflare/workers-types"]`).
3. **`worker/wrangler.toml` & `.dev.vars.example`:**
   - Bind `PIPELINE_KV` KV namespace.
   - Define `[vars]`: `GEMINI_MODEL = "gemini-2.5-flash"`, `DEFAULT_TASKS_LIST = "My Tasks"`, `DEFAULT_CALENDAR_ID = "primary"`, `KEEP_BRIDGE_URL`, `GOOGLE_REDIRECT_URI`.
   - `.dev.vars.example`: placeholders for `AUTH_SETUP_SECRET`, `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `KEEP_BRIDGE_TOKEN`.
4. **`worker/src/types/env.ts`:**
   - Define `Env` `type` with all `vars`, `secrets`, and `PIPELINE_KV: KVNamespace`.
   - Define `AppVariables` `type`: `{ userId: string }` (injected into Hono context by `/v1/*` auth middleware).
   - Define `ErrorCode` `type`: `"empty_transcript" | "target_not_found" | "ambiguous_target" | "invalid_request" | "unauthorized" | "payload_too_large" | "upstream_error" | "not_found"`.
   - Define `ApiErrorResponse` `type`: `{ error: ErrorCode; display_summary: string; message?: string }`.
5. **`worker/src/index.ts`:**
   - Minimal Hono app (`new Hono<{ Bindings: Env; Variables: AppVariables }>()`) with stub `GET /health` returning `{ status: "ok", oauth_configured: false, keep_configured: false }` and `export { app }; export default { fetch: app.fetch };`.
6. **Test Helpers (`worker/test/helpers/`):**
   - `mockKv.ts`: In-memory `KVNamespace` implementation supporting `get` (text/json), `put` (with `expirationTtl` tracking), `delete`, and `list` (with `prefix` & `limit`) — reusable across all unit and E2E tests.
   - `mockFetch.ts`: Helper to stub `globalThis.fetch` with route/method matchers and call-count assertions.

#### Acceptance Criteria
- [ ] `cd worker && npm run typecheck` exits `0` with strict mode enabled.
- [ ] `cd worker && npm test` runs `test/health.test.ts` via `app.request()` and exits `0`.
- [ ] `mockKv.ts` enforces TTL expiration (when simulated clock advances) and supports `list({ prefix })`.
- [ ] `worker/src/types/env.ts` uses `type` exclusively (no `interface`).

---

## Wave 2: Types, Utilities & Auth (Parallel)

### `WKR-002`: Shared Domain & API Contract Types
- **Status:** `DONE`
- **Wave:** 2
- **Depends On:** `WKR-001`
- **Files:**
  - `worker/src/types/auth.ts`
  - `worker/src/types/capture.ts`
  - `worker/src/types/sinks.ts`
  - `worker/src/types/gemini.ts`
  - `worker/test/types.test.ts`

#### Implementation Details
1. **`worker/src/types/auth.ts`:**
   - `ApiKeyRecord`: `{ userId: string; label: string; active: boolean; createdAt: string }`.
   - `OAuthStateRecord`: `{ userId: string }`.
   - `IssueApiKeyRequest`: `{ user_id: string; label?: string }`.
   - `IssueApiKeyResponse`: `{ api_key: string; user_id: string; label: string }`.
2. **`worker/src/types/capture.ts`:**
   - `CaptureJsonRequest`: `{ transcript: string; recorded_at: string; timezone: string; client_capture_id: string }`.
   - `SinkDomain`: `"tasks" | "calendar" | "keep"`.
   - `CaptureOp`: `"create" | "update" | "delete"`.
   - `CaptureAction`: `{ domain: SinkDomain; op: CaptureOp; title: string; external_id: string; detail: string }`.
   - `CaptureResponse`: `{ capture_id: string; client_capture_id: string; transcript: string; actions: CaptureAction[]; display_summary: string; display_subtitle: string }`.
   - `UndoResponse`: `{ capture_id: string; undone: boolean; reverted_count: number }`.
   - `HealthResponse`: `{ status: "ok"; oauth_configured: boolean; keep_configured: boolean }`.
3. **`worker/src/types/sinks.ts`:**
   - `TaskItem`, `TaskListEntry`, `TaskSnapshot` (full Google Task payload for pre-mutation snapshot).
   - `CalendarEventItem`, `EventSnapshot` (full Google Calendar event payload).
   - `KeepChecklistItem`, `KeepNoteItem`, `NoteSnapshot` (full Keep note payload).
   - `UndoEntry`: `{ domain: SinkDomain; op: CaptureOp; external_id: string; container_id: string; before_snapshot: TaskSnapshot | EventSnapshot | NoteSnapshot | null; undone: boolean }`.
   - Input/output `type`s for each of the 12 tool functions (e.g., `ListTasksInput`, `CreateTaskInput`, `UpdateTaskInput`, `DeleteTaskInput`, etc.).
4. **`worker/src/types/gemini.ts`:**
   - `GeminiFunctionDeclaration`, `GeminiSchema`, `GeminiPart` (text, `inlineData`, `functionCall`, `functionResponse`), `GeminiContent`, `GeminiGenerateRequest`, `GeminiGenerateResponse`.
   - `AgentStatus`: `"ok" | "target_not_found" | "ambiguous_target" | "empty_transcript"`.
   - `AgentFinalSummary`: `{ status: AgentStatus; transcript: string; display_summary: string; display_subtitle: string }`.

#### Acceptance Criteria
- [ ] All types are defined using `type` (zero `interface` keywords).
- [ ] Every field in the v2 Design Doc API contract, multi-user `ApiKeyRecord` / `OAuthStateRecord`, all 12 tools, and `UndoEntry` is represented accurately.
- [ ] `npm run typecheck` and `test/types.test.ts` pass.

---

### `WKR-003`: Utilities — Chunked Base64, Display Formatter & HTTP Helper
- **Status:** `DONE`
- **Wave:** 2
- **Depends On:** `WKR-001`
- **Files:**
  - `worker/src/utils/base64.ts`
  - `worker/src/utils/format.ts`
  - `worker/src/utils/http.ts`
  - `worker/test/utils.test.ts`

#### Implementation Details
1. **`base64.ts`:**
   - `arrayBufferToBase64(buffer: ArrayBuffer): string` converting bytes in **8 KB (`8192`) chunks** before `btoa()` so buffers >32 KB never throw a call stack overflow.
2. **`format.ts`:**
   - `formatDisplaySummary(text: string): string` — trims whitespace and truncates cleanly to **<= 48 chars** (with `…` if truncated).
   - `formatDisplaySubtitle(text: string): string` — trims whitespace and truncates cleanly to **<= 32 chars** (with `…` if truncated).
3. **`http.ts` (DRY shared upstream helper):**
   - `UpstreamError` class carrying `status` and `service` name (`"gemini" | "google_oauth" | "google_tasks" | "google_calendar" | "keep_bridge"`).
   - `fetchJson<T>(url: string, init?: RequestInit, service?: string): Promise<T>` that checks `res.ok`, parses JSON safely, and throws `UpstreamError` on non-2xx or network failure so sinks and auth never duplicate `fetch` error handling.

#### Acceptance Criteria
- [ ] `arrayBufferToBase64` encodes a **128 KB** `ArrayBuffer` without stack overflow and round-trips identically with `atob`.
- [ ] `formatDisplaySummary` never exceeds 48 characters; `formatDisplaySubtitle` never exceeds 32 characters.
- [ ] `fetchJson` parses 2xx JSON and throws `UpstreamError` on 4xx/5xx or rejected `fetch`.
- [ ] `npm run typecheck && npm test` pass.

---

### `WKR-004`: Per-Key Auth Middleware, Google OAuth Flow & User-Namespaced KV Tokens
- **Status:** `DONE`
- **Wave:** 2
- **Depends On:** `WKR-001`, `WKR-002`, `WKR-003`
- **Files:**
  - `worker/src/auth.ts`
  - `worker/test/auth.test.ts`

#### Implementation Details
1. **Crypto Helpers:**
   - `timingSafeEqual(a: string, b: string): boolean` using `TextEncoder` + `crypto.subtle.timingSafeEqual` (returning `false` on unequal lengths).
   - `sha256Hex(input: string): Promise<string>` using `crypto.subtle.digest("SHA-256", ...)`.
2. **Per-Key Watch Bearer Middleware (`requireWatchAuth`):**
   - Hono middleware for `/v1/*`. Extracts `Authorization: Bearer <token>`, computes `sha256Hex(token)`, and looks up `apikey:<hash>` in `PIPELINE_KV` as `ApiKeyRecord`.
   - If missing or `!record.active`, returns `401 Unauthorized` (`{ error: "unauthorized", display_summary: "Unauthorized" }`).
   - On hit, sets `c.set("userId", record.userId)` on the Hono context.
3. **API Key Provisioning (`handleIssueApiKey`):**
   - Gated by `X-Admin-Secret` header (or `?secret=`) matching `env.AUTH_SETUP_SECRET` via `timingSafeEqual` (`401` on mismatch).
   - Generates a high-entropy random API key (`wk_<uuid-hex>`), stores `ApiKeyRecord` (`{ userId, label, active: true, createdAt }`) at `apikey:<sha256Hex(apiKey)>` in `PIPELINE_KV`, and returns `201` with `{ api_key, user_id, label }` once.
4. **One-Time Google OAuth Flow (User-Scoped):**
   - `handleAuthLogin(c)`: verifies `?secret=` against `env.AUTH_SETUP_SECRET` via `timingSafeEqual` (`401` on mismatch). Reads optional `?user_id=` (defaults to `"default"`). Generates a cryptographic random `state` nonce, stores `OAuthStateRecord` (`{ userId }`) at `oauth:state:<nonce>` in `PIPELINE_KV` with `expirationTtl: 600`, and returns `302` redirect to `https://accounts.google.com/o/oauth2/v2/auth` with:
     - `access_type=offline`, `prompt=consent`, `response_type=code`
     - `scope`: `https://www.googleapis.com/auth/tasks https://www.googleapis.com/auth/calendar.events`
     - `client_id`, `redirect_uri` (`env.GOOGLE_REDIRECT_URI`), `state`.
   - `handleAuthCallback(c)`: validates `code` and `state`; reads `OAuthStateRecord` from `oauth:state:<nonce>` and immediately deletes it (single-use). Exchanges `code` at `https://oauth2.googleapis.com/token` using `fetchJson`. Stores:
     - `oauth:google:refresh_token:<userId>` in KV (no TTL) if present.
     - `oauth:google:access_token:<userId>` in KV with `expirationTtl: Math.max(60, expires_in - 120)`.
     - Returns `200 OK` minimal HTML confirmation page.
5. **User-Scoped Token Refresh Helper (`getGoogleAccessToken(env: Env, userId: string): Promise<string>`):**
   - Reads `oauth:google:access_token:<userId>` from `PIPELINE_KV`. On hit, returns it.
   - On miss, reads `oauth:google:refresh_token:<userId>` (throws clear `UpstreamError` if missing), POSTs `grant_type=refresh_token` to `https://oauth2.googleapis.com/token`, caches new `access_token` under `oauth:google:access_token:<userId>` with `expirationTtl: Math.max(60, expires_in - 120)`, and returns it.
6. **Health Check Helper (`getHealthStatus(env: Env): Promise<HealthResponse>`):**
   - Uses `PIPELINE_KV.list({ prefix: "oauth:google:refresh_token:", limit: 1 })` to set `oauth_configured: keys.length > 0`, and checks non-empty `env.KEEP_BRIDGE_URL`, without exposing any token values.

#### Acceptance Criteria
- [ ] `/v1/*` rejects missing, unknown, or inactive (`active: false`) bearer tokens with `401`, and sets `userId` on valid tokens.
- [ ] `handleIssueApiKey` stores only the SHA-256 hash in `apikey:<hash>` (never plaintext) and rejects bad admin secret with `401`.
- [ ] `GET /auth/login` rejects bad `secret` with `401`, binds `userId` into `oauth:state:<nonce>` (TTL 600s), and redirects `302` with both `tasks` and `calendar.events` scopes.
- [ ] `GET /auth/callback` rejects invalid/reused `state`, stores `oauth:google:refresh_token:<userId>` and `oauth:google:access_token:<userId>` in plain KV, and deletes the used state nonce.
- [ ] `getGoogleAccessToken(env, userId)` isolates tokens per `userId` and refreshes + re-caches when missing.
- [ ] `npm run typecheck && npm test` pass with mocked KV and `fetch`.

---

## Wave 3: Sinks (Parallel)

### `WKR-005`: Google Tasks Sink
- **Status:** `DONE`
- **Migration:** `WKR-012` moved new captures to MCP. The original REST implementation is used for legacy Undo.
- **Wave:** 3
- **Depends On:** `WKR-002`, `WKR-003`, `WKR-004`
- **Files:**
  - `worker/src/sinks/googleTasks.ts`
  - `worker/test/sinks/googleTasks.test.ts`

#### Implementation Details
1. **User-Scoped List Resolution & Caching:**
   - `resolveTaskListId(env, userId, accessToken, listName?)`: reads `cache:gtasks:lists:<userId>` from `PIPELINE_KV`; on miss, fetches `GET https://tasks.googleapis.com/tasks/v1/users/@me/lists`, caches `{ id, title }[]` for `900s` (15 min). Matches `listName` case-insensitively; falls back to `env.DEFAULT_TASKS_LIST`.
2. **Due-Time Preservation:**
   - Helper `formatTaskDueAndNotes(dueIso?: string, notes?: string)`: Google Tasks API discards time-of-day on `due`. Set `due` to the resolved date (`YYYY-MM-DDT00:00:00.000Z`) and if `dueIso` includes a specific time (`THH:MM`), prepend `[HH:MM AM/PM]` to `notes`.
3. **4 Tool Operations + Undo (all taking `userId: string`):**
   - `listTasks(env, userId, input)`: fetches tasks (across specified list or all cached lists), filters by `query` substring (case-insensitive) and `include_completed` (default `false`), caps at **15 items**.
   - `createTask(env, userId, input)`: `POST /tasks/v1/lists/{listId}/tasks`, returns `{ action, undoEntry }`.
   - `updateTask(env, userId, input)`: `GET` prior task snapshot first, then `PATCH /tasks/v1/lists/{listId}/tasks/{taskId}`, returns `{ action, undoEntry }` with `before_snapshot`.
   - `deleteTask(env, userId, input)`: `GET` prior task snapshot first, then `DELETE /tasks/v1/lists/{listId}/tasks/{taskId}`, returns `{ action, undoEntry }` with `before_snapshot`.
   - `revertTaskEntry(env, userId, entry)`: `create` -> `DELETE`; `update` -> `PATCH` `before_snapshot` fields; `delete` -> `POST` re-creating from `before_snapshot`.

#### Acceptance Criteria
- [ ] `cache:gtasks:lists:<userId>` is read from KV and populated with 900s TTL on miss, isolated per `userId`.
- [ ] `due_iso` with time preserves `[HH:MM AM/PM]` in `notes` while sending valid RFC 3339 `due`.
- [ ] `listTasks` caps output at 15 items and excludes completed tasks by default.
- [ ] `updateTask` and `deleteTask` always `GET` and store `before_snapshot` before mutating.
- [ ] `revertTaskEntry` accurately reverts `create`, `update`, and `delete`.
- [ ] `npm run typecheck && npm test` pass with mocked `fetch` and KV.

---

### `WKR-006`: Google Calendar Sink
- **Status:** `DONE`
- **Migration:** `WKR-012` moved new captures to MCP. The original REST implementation is used for legacy Undo.
- **Wave:** 3
- **Depends On:** `WKR-002`, `WKR-003`, `WKR-004`
- **Files:**
  - `worker/src/sinks/googleCalendar.ts`
  - `worker/test/sinks/googleCalendar.test.ts`

#### Implementation Details
1. **4 Tool Operations + Undo (`https://www.googleapis.com/calendar/v3`, all taking `userId: string`):**
   - `listEvents(env, userId, recordedAt, input)`: defaults `calendar_id` to `env.DEFAULT_CALENDAR_ID` (`"primary"`), `time_min_iso` to `recordedAt - 1 day`, `time_max_iso` to `recordedAt + 14 days`. Calls `GET /calendars/{calId}/events?singleEvents=true&orderBy=startTime&timeMin=...&timeMax=...&q=...`. Caps at **15 items**.
   - `createEvent(env, userId, input)`: defaults `end_iso` to `start_iso + 30 min` if omitted. If `all_day: true`, sets `{ date: "YYYY-MM-DD" }` instead of `{ dateTime }`. Calls `POST /calendars/{calId}/events`.
   - `updateEvent(env, userId, input)`: `GET` prior event snapshot first, then `PATCH /calendars/{calId}/events/{eventId}` (preserving attendees and untouched fields), returns `{ action, undoEntry }`.
   - `deleteEvent(env, userId, input)`: `GET` prior event snapshot first, then `DELETE /calendars/{calId}/events/{eventId}`, returns `{ action, undoEntry }`.
   - `revertEventEntry(env, userId, entry)`: `create` -> `DELETE`; `update` -> `PATCH` `before_snapshot`; `delete` -> `POST` re-creating from `before_snapshot`.

#### Acceptance Criteria
- [ ] `listEvents` applies `-1d` / `+14d` defaults relative to `recordedAt` and caps at 15 items.
- [ ] `createEvent` handles `all_day` (`date` vs `dateTime`) and `+30m` default duration.
- [ ] `updateEvent` uses `PATCH` and snapshots full prior event before mutation.
- [ ] `revertEventEntry` reverts `create`, `update`, and `delete` cleanly using `getGoogleAccessToken(env, userId)`.
- [ ] `npm run typecheck && npm test` pass with mocked `fetch` and KV.

---

### `WKR-007`: Google Keep HTTP Adapter Sink
- **Status:** `DONE`
- **Wave:** 3
- **Depends On:** `WKR-002`, `WKR-003`, `WKR-004`
- **Files:**
  - `worker/src/sinks/googleKeep.ts`
  - `worker/test/sinks/googleKeep.test.ts`

#### Implementation Details
1. **Bridge Client (`env.KEEP_BRIDGE_URL` + `Authorization: Bearer ${env.KEEP_BRIDGE_TOKEN}` + `X-User-Id: ${userId}`):**
   - Fail cleanly with `UpstreamError` if `KEEP_BRIDGE_URL` or `KEEP_BRIDGE_TOKEN` is unconfigured.
2. **4 Tool Operations + Undo (all taking `userId: string`):**
   - `searchNotes(env, userId, input)`: `GET /notes/search?q=...` (+ optional `labels`, `include_archived`), caps results at **top 5 matches**.
   - `createNote(env, userId, input)`: `POST /notes` with `{ title, body, list_items, labels }`.
   - `updateNote(env, userId, input)`: `GET /notes/:id` snapshot first, then `PATCH /notes/:id` supporting granular ops (`title`, `replace_body`, `append_text`, `add_list_items`, `remove_list_items`, `check_list_items`).
   - `deleteNote(env, userId, input)`: `GET /notes/:id` snapshot first, then soft-delete via `POST /notes/:id/trash`.
   - `revertNoteEntry(env, userId, entry)`: `create` -> `POST /notes/:id/trash`; `update` -> `PATCH /notes/:id` restoring `before_snapshot`; `delete` -> `POST /notes/:id/untrash`.

#### Acceptance Criteria
- [ ] Every Keep bridge call includes `Authorization: Bearer <KEEP_BRIDGE_TOKEN>` and `X-User-Id: <userId>`.
- [ ] `searchNotes` caps returned notes at 5.
- [ ] `updateNote` sends granular list/body ops without overwriting untouched fields and captures `before_snapshot`.
- [ ] `deleteNote` calls `/trash` and `revertNoteEntry` calls `/untrash` (for `delete`) or `/trash` (for `create`).
- [ ] `npm run typecheck && npm test` pass with mocked `fetch`.

---

## Wave 4: Gemini Tools & System Prompt

### `WKR-008`: Gemini 12-Tool Declarations & System Prompt
- **Status:** `DONE`
- **Wave:** 4
- **Depends On:** `WKR-002`
- **Files:**
  - `worker/src/tools.ts`
  - `worker/test/tools.test.ts`

#### Implementation Details
1. **`TOOL_DECLARATIONS` (`GeminiFunctionDeclaration[]`):**
   - Exact schemas for all **12 tools**:
     - Tasks: `list_tasks`, `create_task`, `update_task`, `delete_task`
     - Calendar: `list_events`, `create_event`, `update_event`, `delete_event`
     - Keep: `search_notes`, `create_note`, `update_note`, `delete_note`
2. **`buildSystemPrompt(recordedAt: string, timezone: string, taskListNames: string[]): string`:**
   - Includes all 5 mandatory rules from the Design Doc:
     1. Resolve all relative dates/times strictly against `recordedAt` and `timezone`.
     2. Routing disambiguation (Calendar Event vs Google Task vs Google Keep Note).
     3. Read Before Mutate (`list_*` / `search_notes` before `update_*` / `delete_*`).
     4. Ambiguity Guardrail (`target_not_found` on 0 matches, `ambiguous_target` on 2+ matches for destructive/ambiguous ops).
     5. Parallel multi-tool utterances + final JSON summary schema (`status`, `transcript`, `display_summary`, `display_subtitle`).

#### Acceptance Criteria
- [ ] Exports exactly 12 function declarations matching Section 3.4 of the Design Doc.
- [ ] `buildSystemPrompt` embeds `recordedAt`, `timezone`, `taskListNames`, and all 5 mandatory rules.
- [ ] `npm run typecheck && npm test` pass.

---

## Wave 5: Bounded Agentic Loop

### `WKR-009`: Bounded 3-Turn Gemini Loop & Parallel Tool Dispatcher
- **Status:** `DONE`
- **Wave:** 5
- **Depends On:** `WKR-005`, `WKR-006`, `WKR-007`, `WKR-008`
- **Files:**
  - `worker/src/agent.ts`
  - `worker/test/agent.test.ts`

#### Implementation Details
1. **`runCaptureAgent(env, userId, input): Promise<AgentResult>`:**
   - Accepts either `{ kind: "audio"; buffer: ArrayBuffer; mimeType: string; recordedAt: string; timezone: string }` or `{ kind: "text"; transcript: string; recordedAt: string; timezone: string }`.
   - Fetches cached Google Task list names for `userId` (best-effort) for the system prompt.
   - Builds Turn 1 Gemini request (`inlineData` base64 via `arrayBufferToBase64` for audio, or text part), `temperature: 0.1`, `tools: [{ functionDeclarations: TOOL_DECLARATIONS }]`.
   - Calls `POST https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL}:generateContent` with `x-goog-api-key: ${env.GEMINI_API_KEY}` via `fetchJson`.
   - **Loop (max 3 turns):**
     - If Gemini returns `functionCall` parts: execute all tool calls in the turn **in parallel** (`Promise.all`), forwarding `userId` to every sink call, collect `CaptureAction[]` and `UndoEntry[]` for mutations, append `functionResponse` parts, and invoke next turn.
     - If Gemini returns final text JSON (`AgentFinalSummary`): parse and return `{ status, transcript, actions, undoEntries, display_summary, display_subtitle }`.
     - If Turn 3 still emits tool calls without a final summary, synthesize a safe summary from executed `actions` (hard cap at 3 Gemini calls).
2. **Error Mapping:**
   - `empty_transcript` -> `400`, `target_not_found` -> `404`, `ambiguous_target` -> `409`, Gemini/sink `UpstreamError` -> `502`.

#### Acceptance Criteria
- [ ] 1-turn create utterance completes in 1 Gemini call and returns `actions` + `undoEntries`.
- [ ] 2-turn modify/delete utterance executes `list_*`/`search_*` first, then `update_*`/`delete_*` in Turn 2.
- [ ] Multi-tool calls in a single turn execute in parallel.
- [ ] Hard cap strictly prevents > 3 Gemini API calls.
- [ ] Returns typed error status for `empty_transcript`, `target_not_found`, and `ambiguous_target`.
- [ ] `npm run typecheck && npm test` pass with mocked Gemini + sinks.

---

## Wave 6: HTTP API, Idempotency & Snapshot Undo

### `WKR-010`: Router, `/admin/keys`, `/v1/capture`, Idempotency & Snapshot Undo
- **Status:** `DONE`
- **Wave:** 6
- **Depends On:** `WKR-004`, `WKR-009`
- **Files:**
  - `worker/src/undo.ts`
  - `worker/src/index.ts`
  - `worker/test/capture.test.ts`
  - `worker/test/undo.test.ts`

#### Implementation Details
1. **`worker/src/undo.ts`:**
   - `executeUndo(env: Env, userId: string, captureId: string): Promise<UndoResponse | null>`:
     - Reads `undo:<userId>:<captureId>` from `PIPELINE_KV`. Returns `null` if missing (`404`).
     - If all entries already `undone: true`, returns `{ capture_id: captureId, undone: true, reverted_count: 0 }` idempotently.
     - Iterates entries in **reverse order**, calling `revertTaskEntry` / `revertEventEntry` / `revertNoteEntry` with `userId`.
     - Marks entries `undone = true`, writes updated `undo:<userId>:<captureId>` back to KV (TTL `86400s`), returns `{ capture_id: captureId, undone: true, reverted_count }`.
2. **`worker/src/index.ts`:**
   - Wire `GET /health`, `POST /admin/keys`, `GET /auth/login`, `GET /auth/callback`, and `app.use("/v1/*", requireWatchAuth)`.
   - `POST /v1/capture`:
     - Read `userId = c.get("userId")`.
     - Parse `multipart/form-data` (validate `audio` <= `2 * 1024 * 1024` bytes -> `413`, MIME in `audio/mp4`, `audio/m4a`, `audio/aac`, `audio/ogg` -> `400`, required `recorded_at`, `timezone`, `client_capture_id`) OR `application/json` (`CaptureJsonRequest`).
     - Check `idem:<userId>:<client_capture_id>` in `PIPELINE_KV`; if found, return cached JSON with `200 OK`.
     - Run `runCaptureAgent(env, userId, input)`, generate `capture_id` (`cap_${crypto.randomUUID()}`), format `display_summary` (<= 48) and `display_subtitle` (<= 32).
     - Persist `undo:<userId>:<capture_id>` (TTL `86400s`) and `idem:<userId>:<client_capture_id>` (TTL `86400s`) in `PIPELINE_KV`.
     - Return `201 Created`.
   - `DELETE /v1/capture/:capture_id`:
     - Call `executeUndo(env, c.get("userId"), captureId)`; return `404` if `null`, `200 OK` otherwise.

#### Acceptance Criteria
- [ ] `POST /admin/keys` issues a key, stores only `apikey:<sha256>`, and enables immediate `/v1/*` auth.
- [ ] Rejects audio > 2 MB with `413` and unsupported MIME types with `400`.
- [ ] `idem:<userId>:<client_capture_id>` cache hit returns `200 OK` with zero calls to Gemini or sinks.
- [ ] `POST /v1/capture` returns `201` with `display_summary` <= 48 chars and `display_subtitle` <= 32 chars.
- [ ] `DELETE /v1/capture/:capture_id` reverts mutations in reverse order, returns `200` on repeat calls, and `404` for unknown IDs or another user's `capture_id`.
- [ ] `npm run typecheck && npm test` pass.

---

## Wave 7: End-to-End Mocked Acceptance Suite

### `WKR-011`: Comprehensive Mocked E2E Acceptance Test Suite
- **Status:** `DONE`
- **Wave:** 7
- **Depends On:** `WKR-010`
- **Files:**
  - `worker/test/e2e/pipeline.e2e.test.ts`

#### Implementation Details
Write a full end-to-end test suite exercising `app.request()` against in-memory `PIPELINE_KV` and stateful mocked `fetch` handlers for Gemini, Google OAuth, Google Tasks, Google Calendar, and Google Keep Bridge covering all Milestone 1 acceptance criteria:
1. `GET /health` returns `{ status: "ok", oauth_configured: true, keep_configured: true }` after OAuth setup without leaking tokens.
2. Auth gate: `/v1/capture` and `/v1/capture/:id` return `401` on invalid/missing/inactive bearer token.
3. API key provisioning + OAuth flow: `POST /admin/keys` creates key for `user_a`; `/auth/login?user_id=user_a` -> `/auth/callback` stores user-scoped tokens in KV; expired `access_token` auto-refreshes transparently on next capture.
4. **Audio & JSON Capture (Create across all 3 domains):** Single compound utterance creates a Google Task, Calendar Event, and Keep Note in one `POST /v1/capture` call (`201`). Also tests `.m4a` multipart upload and `413` >2 MB rejection.
5. **Modify (Lookup -> Mutate):** Moves a Calendar event while preserving untouched fields, and appends to a Keep checklist without overwriting existing items.
6. **Delete + Ambiguity Guardrail:** Unique delete succeeds; `0` matches returns `404 target_not_found`; `2+` matches returns `409 ambiguous_target` with zero mutations executed.
7. **Snapshot Undo:** `DELETE /v1/capture/:capture_id` deletes newly created items, restores modified items to prior snapshots, and untrashes/re-creates deleted items in reverse order; second `DELETE` returns `200` idempotently.
8. **Idempotency & Multi-User Isolation:** Re-sending `POST /v1/capture` with the same `client_capture_id` returns `200` cached response without calling Gemini; a second provisioned user (`user_b`) cannot undo `user_a`'s `capture_id` (`404`) and does not collide on `idem:<userId>:<client_capture_id>`.

#### Acceptance Criteria
- [ ] All 8 E2E scenarios pass deterministically via `npm test` with zero real network calls.
- [ ] `cd worker && npm run typecheck && npm test` exits `0` with zero warnings/errors.

## Wave 8 — Google Workspace MCP

### `WKR-012` — Google Tasks and Calendar MCP Migration

- **Status:** `DONE`
- **Depends On:** `WKR-011`
- **Verification:** Mocked Worker checks run through `npm run typecheck` and `npm test`.

#### Acceptance Criteria

- The Worker discovers both Google catalogs over Streamable HTTP while retaining the fixed 12 Gemini commands, the per-user OAuth flow and the three-turn limit.
- Task schedules use the service's actual date/time/zone fields. Explicit deadlines use a separate field. Calendar supports timed events and requested popup overrides. Tests use the capture's original local date and cross a daylight-saving transition.
- Updates and deletes require a unique lookup. Form approval pauses the write and resumes only with the saved Google arguments and an explicit decision. A delayed or repeated request reuses confirmed progress.
- Undo uses the recorded backend and ID, restores schedules and reminders from snapshots, and surfaces Google approvals. The legacy REST routes remain available to old records.
- [Local OAuth setup and Postman requests](design-doc.md#6-local-google-oauth-and-postman-verification) cover manual verification and preserve local credentials and KV state.

### `WKR-013` — Live Google and Galaxy Watch Verification

- **Status:** `TODO`
- **Depends On:** `WKR-012`
- Use the configured Google account to complete the Postman Task and Calendar tests, check the saved schedule and popup against the expected time, and verify notification delivery on Android and the paired Galaxy Watch. Verify Undo in Google, including the approval response when the serving policy requires it. Record account and device results separately from the mocked tests.

## Wave 9 — Web Setup and Watch Pairing

The first release is for the owner. Build and test the account and device boundaries with multiple fixture accounts so opening enrollment later uses the same sign-in and pairing flows. [Authentication design](design-doc.md#32-authentication--security) · [Rollout and migration](design-doc.md#7-planned-rollout-and-migration)

### `WKR-014` — Google Sign-in and Setup Page

- **Status:** `DONE`
- **Depends on:** `WKR-012`
- Serve `/setup` from the Worker with Google sign-in, Tasks and Calendar connection status, and **Connect Google** or **Reconnect Google**. Add D1 migrations for account mappings, browser sessions, and OAuth transactions. Derive ownership from the session and use Google's verified subject as the stable identity.
- Enforce an operator-configured allowlist of Google subjects in restricted mode. Make self-service account creation a deployment setting. Bind consent callbacks to the initiating session and accept the Tasks and Calendar grant only from the same Google account.
- Repeat sign-ins resolve to the same internal `userId`. Restricted enrollment admits only configured accounts. With enrollment open in the test environment, two fixture accounts can sign in independently and see only their own connection status. Invalid, expired, or mismatched callbacks leave existing grants intact. Reconnecting keeps device credentials valid.

### `WKR-015` — Worker Pairing and Device Management

- **Status:** `DONE`
- **Depends on:** `WKR-014`
- Add short-lived pairing attempts with a displayed code and a separate polling secret. Rate-limit starts and approval attempts, and make approval and credential issuance safe under concurrent requests. Add **Link watch**, a device list, and **Remove** to the setup page. Use the device's credential hash to resolve the account for `/v1/*`.
- Expired codes and invalid polling secrets cannot issue a credential. Concurrent approval and a retried delivery produce one device credential for one account. A user can link multiple watches and revoke one without affecting the others. A second account cannot view or remove those devices or use its own key to Undo the first account's captures.

### `WEAR-001` — First-Run Pairing and Relinking

- **Status:** `BLOCKED`
- **Depends on:** `WKR-015`
- Add a **Link watch** screen with the Worker setup page address, pairing code, and approval status. Retrieve and save the device credential at runtime using Keystore-backed encrypted storage. Use the saved credential for foreground capture, background uploads, and Undo.
- Install one APK, link, capture, revoke, and relink with that APK. A device auth failure prompts relinking and pauses any queued uploads. After relinking, queued captures resume only for their original account. A Google grant failure directs the user to reconnect Google from the browser.

### `WKR-016` — Owner Migration, Documentation, and Rollout Verification

- **Status:** `DONE`
- **Depends on:** `WKR-015`, `WEAR-001`
- Bind the owner's verified Google subject to the existing `userId` and import legacy device credential hashes and status. Have the owner reconnect Google to bind the grant to their verified account. Verify the migration before retiring legacy lookup and provisioning endpoints. Keep the first enrollment restricted to the owner.
- Update the design and setup walkthrough with local D1 and OAuth configuration, owner setup, watch pairing and revocation, reconnecting Google, migration, and the steps needed before opening enrollment. Keep the existing Postman instructions labeled for the manual flow until it is retired.
- Migration is repeatable, preserves the existing account's KV records, and keeps revoked keys inactive. Mocked verification includes two accounts and multiple devices. Record the live owner sign-in, Google grant, pairing, capture, Undo, and relink results. Document OAuth verification, usage limits, and service isolation as requirements for broader enrollment.
