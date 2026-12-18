# Design Doc: Wear OS Voice-to-AI Capture Assistant

**Status:** Waves 1–11 are implemented (`WKR-001`–`WKR-027`, `WEAR-002`–`WEAR-005`, `WEAR-007`) and verified locally via mocked Worker/Wear suites and local Miniflare D1 migrations (`0001`–`0006`). Live Google Tasks/Calendar MCP, a live non-Google HTTPS MCP server, deployed Worker egress checks, and physical Galaxy Watch Ultra verification remain manual checks (see [Verification Status](../README.md#verification-status-wkr-028) and [Section 7.5](#75-pending-manual-live-checks)).

**Related docs:** [Wave 11 MCP plan & spike findings](custom-mcp-plan.md) · [Implementation tickets](tickets.md) · [Quick Start](../README.md) · [Agent workflow](agent-workflow.md)

**Target Hardware:** Samsung Galaxy Watch Ultra (Wi-Fi / Bluetooth only, no cellular)  
**Core Stack:** Kotlin + Jetpack Compose for Wear OS · Cloudflare Workers (TypeScript + Hono + `@modelcontextprotocol/client@2.6.0`) · Cloudflare D1 (`0001`–`0006`) + KV (`PIPELINE_KV`) · Room (`v4`) · Gemini API

---

## 1. System Overview & Goals

### Problem
Default Wear OS voice assistants use lightweight models that struggle with compound utterances, technical vocabulary, relative date/time extraction, conversational follow-ups, and multi-service actions.

### Solution
Decouple voice capture from AI reasoning and remote tool execution:
1. **Wear OS App (`wear-app/`):** Thin client that records compressed mono AAC audio (`.m4a`) with the local `recorded_at` timestamp and IANA `timezone`, uploads it directly to the Worker over HTTPS, renders answers, follow-ups, shared conversation history, generic integration approvals, reconnect prompts, mixed/irreversible results, partial Undo, and offline queues.
2. **Cloudflare Worker (`worker/`):** Authenticates watches via primary-pinned D1 device token hashes, runs a bounded 3-turn Gemini loop with dynamic user-scoped MCP tools plus service-specific Google Tasks and Google Calendar adapters, enforces `Deny` / `Ask` / `Allow` permissions and server-side elicitation, persists atomic invocation claims in D1 (`mcp_execution_invocations`), saves shared conversation history in D1, and stores reversible Undo snapshots in KV.
3. **Browser Setup Portal (`/setup`):** Uses Google OpenID Connect sign-in for identity only, lets users manage remote HTTPS Streamable HTTP MCP integrations (`/setup/integrations`) and reusable OAuth profiles (`/setup/integrations/profiles`), configure per-tool `Deny` / `Ask` / `Allow` permissions, review/delete shared conversation history (`/setup/history`), and link or revoke watches.

### Capabilities Matrix
| Surface | Execution path | Capabilities |
| :--- | :--- | :--- |
| **General Q&A** | Gemini directly (no integrations required) | Informational questions with plain-text `answer`, zero mutations (`outcome: "answer"`), optional Search grounding (disabled by default) |
| **Google Tasks** | Optional user-managed MCP connection (`https://tasksmcp.googleapis.com/mcp/v1`) via adapter | `list_tasks`, `create_task`, `update_task`, `delete_task` (with schedules, deadlines, lookup guardrails, server approvals, snapshot Undo) |
| **Google Calendar** | Optional user-managed MCP connection (`https://calendarmcp.googleapis.com/mcp/v1`) via adapter | `list_events`, `create_event`, `update_event`, `delete_event` (with DST-safe local times, popup reminders, lookup guardrails, server approvals, snapshot Undo) |
| **Generic MCP servers** | Any user-managed remote HTTPS Streamable HTTP server (`2026-07-28` stateless or legacy session-based) | Dynamic namespaced Gemini declarations, JSON Schema validation, `Deny`/`Ask`/`Allow`, server-side approval elicitation, irreversible action reporting (`undoAvailable: false`) |
| **Google Keep** | **Removed** | Execution bridge, tools, env vars, and health flags removed. Historical history entries remain readable (display-only); legacy Keep/REST Undo records return `410 legacy_integration_removed`. |

### Explicit Non-Goals
* **No companion Android phone app:** Wear OS proxies HTTPS over Bluetooth when paired.
* **No OAuth consent on the watch:** Google identity sign-in and all MCP OAuth flows run in a browser. The watch authenticates solely with its per-device Worker bearer token stored via Android Keystore encryption.
* **No `stdio` or legacy HTTP+SSE MCP transports:** Only remote HTTPS Streamable HTTP is accepted; unsafe/internal destinations and unsafe headers are blocked by `worker/src/utils/outbound.ts`.

---

## 2. End-to-End Request Lifecycle

1. **Trigger:** User launches `CaptureActivity` (Home button double-press, Complication, or Tile). Unlinked watches open **Link watch** first (`POST /pairing/start` → browser approval → `POST /pairing/poll`).
2. **Capture:** Records mono AAC (`.m4a`, `audio/mp4`, 16 kHz, 32 kbps, max 60s) saving `recorded_at` (ISO-8601 with offset), IANA `timezone`, UUID `client_capture_id`, and optional `previous_client_capture_id` for spoken follow-ups.
3. **Transport:**
   * **Online:** Sends `POST /v1/capture` (`multipart/form-data` with audio up to 2 MB, or `application/json` with `transcript`) and `Idempotency-Key: <client_capture_id>`.
   * **Offline:** Persists the `.m4a` and metadata in Room (`pending_captures`, v4) and enqueues `UploadCaptureWorker` (`NetworkType.CONNECTED`). Received delayed answers are recorded in `unread_answers` for the owning account.
4. **Agentic Execution (Worker):**
   * Checks durable history (`conversation_turns`) and KV idempotency (`idem:<userId>:<client_capture_id>`) using a SHA-256 request fingerprint.
   * Builds Gemini declarations from the authenticated user's enabled, non-denied connections: Google Tasks/Calendar adapter declarations (suppressing duplicate raw tools on the canonical Google connection) plus collision-free dynamic MCP declarations.
   * Runs at most **3 Gemini turns** within a 25s budget, executing tools sequentially so local `Ask` or upstream server elicitation can pause the request cleanly.
   * Atomically claims each invocation in D1 (`mcp_execution_invocations`) to prevent double-dispatch across isolates.
5. **Result & Undo (Watch):** Displays answers (with Back + follow-up mic, no auto-dismiss), confirmations (with explicit Undo availability for reversible, irreversible, or mixed captures), per-invocation approval prompts (`Allow once` / `Deny`), provider-specific reconnect prompts, `No integrations` guidance, or `Unknown outcome` warnings without auto-resending writes.

---

## 3. Part 1: Cloudflare Worker Backend (`worker/`)

### 3.1 Stack, Bindings & Configuration
* **Runtime:** Cloudflare Workers (`compatibility_date = "2025-01-01"`, no `nodejs_compat` required). Zero Node.js-only runtime imports in `worker/src/`.
* **MCP SDK:** `@modelcontextprotocol/client@2.6.0` (exact pin). Supports stateless `2026-07-28` and legacy session-based Streamable HTTP (`2025-11-25`, `2025-06-18`, `2025-03-26`).
* **KV Namespace (`PIPELINE_KV`):** Caches Google OIDC JWKS, per-connection task list caches, capture idempotency responses, execution journals, short-lived follow-up context, and 24-hour Undo snapshots/metadata. Integration OAuth tokens and secrets are **not** stored in KV.
* **D1 Database (`DB`, `database_name = "wearos-harness"`, `migrations_dir = "migrations"`):** Uses primary-pinned reads (`withSession("first-primary")` via `primaryD1()`) and conditional SQL updates / `db.batch()` transactions.

#### Environment Variables & Secrets (`worker/wrangler.toml` + `worker/.dev.vars.example`)
| Name | Source | Description |
| :--- | :--- | :--- |
| `GEMINI_MODEL` | `wrangler.toml` `[vars]` | Default `"gemini-3.5-flash-lite"`. |
| `GEMINI_SEARCH_ENABLED` | `wrangler.toml` `[vars]` | Defaults to `"false"`. Only exact string `"true"` enables experimental Google Search grounding. |
| `GOOGLE_SIGNIN_REDIRECT_URI` | `wrangler.toml` `[vars]` | OIDC sign-in callback URI (`http://localhost:8787/setup/callback` locally, `https://<worker-domain>/setup/callback` in production). |
| `ENROLLMENT_MODE` | `wrangler.toml` `[vars]` | Template sets `"open"`. Any value other than `"open"` (e.g., `"restricted"`, or unset) enforces `ALLOWED_GOOGLE_SUBS`. |
| `ALLOWED_GOOGLE_SUBS` | `wrangler.toml` `[vars]` | Comma-separated verified Google `sub` allowlist used when `ENROLLMENT_MODE` is not `"open"`. |
| `MCP_OAUTH_REDIRECT_URI` | Optional env var (`env.ts`) | Overrides the default integration OAuth callback `<origin>/setup/integrations/oauth/callback`. |
| `MCP_OAUTH_CLIENT_METADATA_URL` | Optional env var (`env.ts`) | Overrides the default CIMD URL `<origin>/oauth/client-metadata.json`. |
| `GEMINI_API_KEY` | `.dev.vars` / Worker secret | Gemini API key. |
| `GOOGLE_CLIENT_ID` | `.dev.vars` / Worker secret | Google OAuth 2.0 Web Client ID for **OIDC sign-in only** (separate from per-user MCP OAuth profiles). |
| `GOOGLE_CLIENT_SECRET` | `.dev.vars` / Worker secret | Google OAuth 2.0 Web Client Secret for **OIDC sign-in only**. |
| `INTEGRATION_ENCRYPTION_KEY` | `.dev.vars` / Worker secret | 32-byte base64 or base64url AES-256-GCM key used as version `"v1"` (also accepts `version:base64`). |
| `INTEGRATION_ENCRYPTION_KEYS` | Optional `.dev.vars` / secret | Comma-separated `version:base64` rotation keyring. The last entry is active for new encryptions and takes precedence over `INTEGRATION_ENCRYPTION_KEY` (earlier versions remain readable for decryption). |

Removed legacy variables/secrets (no longer read anywhere): `KEEP_BRIDGE_URL`, `KEEP_BRIDGE_TOKEN`, `DEFAULT_TASKS_LIST`, `DEFAULT_CALENDAR_ID`, `GOOGLE_CONNECT_REDIRECT_URI`, `AUTH_SETUP_SECRET`.

### 3.2 Authentication, Encryption & Security

1. **Browser Identity Sign-In (Google OIDC):** `/setup/signin` → `/setup/callback` requests `openid email` only, verifies the RS256 ID token signature/issuer/audience/expiry/nonce against cached Google JWKS (`cache:google:oidc:jwks`, 300s TTL), maps verified `sub` to a stable internal `user_id`, enforces `ENROLLMENT_MODE` / `ALLOWED_GOOGLE_SUBS`, and issues an `HttpOnly; Path=/setup; SameSite=Lax` cookie (`setup_session`, `Secure` on HTTPS, 7-day TTL) with a per-session CSRF token checked on all state-changing POST routes.
2. **Per-User Integration Credentials (D1 + AES-256-GCM):**
   * **Modes:** `auto`, `none`, `token` (Bearer or validated custom header), and `oauth` (CIMD via `/oauth/client-metadata.json`, DCR fallback, manual pre-registered credentials, or reusable per-user OAuth profiles).
   * **Encryption (`worker/src/integrations/crypto.ts`):** Versioned AES-256-GCM envelopes (`{ v: 1, iv, ct }`) with AAD bound to `["wearos-mcp-v1", keyVersion, kind, userId, ...]` for `oauth_profile`, `connection_grant`, and `oauth_transaction` rows. Saved secrets are never returned in HTML views, logs, prompts, or capture journals.
   * **Google offline refresh:** `augmentGoogleAuthorizationUrl()` (`worker/src/mcpClient.ts`) adds both `access_type=offline` and `prompt=consent` when missing from SDK-generated Google OAuth URLs. Same-isolate refresh requests coalesce; cross-isolate refresh rotation uses conditional updates and records lineage in `mcp_grant_rotations` so valid rotated tokens are preserved and `Undo` stays safely bound across refreshes.
   * **Outbound SSRF Policy (`worker/src/utils/outbound.ts`):** HTTPS-only, rejects URL userinfo and unsafe headers, blocks localhost/internal/single-label hostnames and private/reserved/mapped IPv4/IPv6 literals, disables automatic redirects (`redirect: "manual"`), and enforces bounded response sizes and timeouts. Note: Cloudflare Workers expose no raw DNS API, so live egress protection against DNS rebinding must be confirmed on the deployed Worker.
3. **Watch Pairing & Device Auth:**
   * `POST /pairing/start` creates a short-lived (600s) pairing attempt with an 8-character code and separate `poll_secret` (IP rate-limited: 10/10m).
   * Browser approves via `POST /setup/devices/link` (CSRF-protected, user rate-limited: 10/10m) in a D1 batch transaction.
   * `POST /pairing/poll` atomically binds `devices.token_hash` and stores AES-GCM encrypted delivery ciphertext derived from `poll_secret` so retries never mint duplicate credentials.
   * All `/v1/*` routes verify `Authorization: Bearer <token>` against `devices.token_hash` via primary-pinned D1 lookup so revocation (`POST /setup/devices/:deviceId/remove`) takes effect immediately.

### 3.3 Implemented HTTP Route Inventory

#### Public & Pairing
| Method & Path | Purpose |
| :--- | :--- |
| `GET /` | `302` redirect to `/setup`. |
| `GET /health` | Returns `{ "status": "ok" }` (no legacy OAuth or Keep fields). |
| `GET /oauth/client-metadata.json` | Serves the OAuth Client ID Metadata Document (CIMD) for MCP servers advertising CIMD support. |
| `POST /pairing/start` | Starts a watch pairing attempt (`attempt_id`, `user_code`, `poll_secret`, `setup_url`, `expires_at`, `expires_in`, `interval_seconds`). |
| `POST /pairing/poll` | Polls pairing status (`202 pending`, `200 linked` with `device_token`, `403 device_revoked`, `410 pairing_expired`). |

#### Browser Portal (`/setup`, session cookie + CSRF on POST)
| Method & Path | Purpose |
| :--- | :--- |
| `GET /setup` | Signed-out Google sign-in landing, or signed-in integration summary, watch linking form, and device list. |
| `GET /setup/signin` · `GET /setup/callback` | Google OpenID Connect sign-in (`openid email` only). |
| `POST /setup/logout` | Deletes session and clears `setup_session` cookie. |
| `POST /setup/devices/link` | Approves an 8-character watch pairing code. |
| `POST /setup/devices/:deviceId/remove` | Revokes a watch owned by the signed-in user. |
| `GET /setup/history` · `GET /setup/history/:conversation_id` | Paginated shared conversation list and thread detail (escaped HTML, historical Keep entries display-only). |
| `GET` / `POST /setup/history/:conversation_id/delete` | Confirmation view and CSRF-protected soft-delete with tombstones (`deleted_conversation_captures`). |
| `GET /setup/integrations` | Integration list (status, endpoint host, enabled tool count, actions). |
| `GET` / `POST /setup/integrations/new` | Add server form; POST probes endpoint and renders `200` auth selection step. |
| `GET /setup/integrations/:id` · `/auth` | Connection detail and auth-step selector. |
| `POST /setup/integrations/:id/connect-none` | Finalizes an unauthenticated (`none`) connection and discovers its tool catalog. |
| `GET` / `POST /setup/integrations/:id/edit` | Updates name/endpoint/auth settings/overrides (invalidating grants/catalog when required). |
| `GET` / `POST /setup/integrations/:id/token` | Saves encrypted Bearer or custom-header token (`303` to `/tools`). |
| `GET` / `POST /setup/integrations/:id/oauth` | Configures CIMD/DCR/manual/profile OAuth and redirects (`302`) to provider authorization URL. |
| `GET /setup/integrations/oauth/callback` | Session-bound single-use OAuth callback; exchanges token, discovers tools, renders connected/step-up/unverified/error outcome. |
| `GET /setup/integrations/:id/tools` | Lists discovered tools, read/write annotation hints, schema diagnostics, and `Deny`/`Ask`/`Allow` controls. |
| `POST /setup/integrations/:id/tools/permission` | Updates a single tool's permission (`deny`, `ask`, `allow`). Setting `deny` cancels pending invocations. |
| `POST /setup/integrations/:id/refresh` | Refreshes remote tool catalog (resets `allow` → `ask` on material schema/identity changes; preserves `deny`). |
| `GET` / `POST /setup/integrations/:id/reconnect` | Re-runs auth selection / OAuth / token setup without affecting device credentials. |
| `GET` / `POST /setup/integrations/:id/disable` · `POST /setup/integrations/:id/enable` | Disables (suppresses tools) or re-enables a connection. |
| `GET` / `POST /setup/integrations/:id/delete` | Confirms and deletes a connection (best-effort RFC 7009 token revocation). |
| `GET /setup/integrations/profiles` · `GET` / `POST /setup/integrations/profiles/new` · `GET` / `POST /setup/integrations/profiles/:profileId` · `POST /setup/integrations/profiles/:profileId/delete` | Manage reusable per-user OAuth profiles (`client_id` masked; `client_secret` never re-displayed; deleting a profile is `POST`-only and revokes/detaches dependent grants). |

#### Watch API (`/v1/*`, `Authorization: Bearer <device_token>`)
| Method & Path | Purpose |
| :--- | :--- |
| `POST /v1/capture` | Accepts `multipart/form-data` (`audio` ≤ 2 MB in `audio/mp4`, `audio/m4a`, `audio/aac`, `audio/ogg`, plus `recorded_at`, `timezone`, `client_capture_id`, optional `previous_client_capture_id`) or `application/json` (`transcript` + same metadata). Requires `Idempotency-Key === client_capture_id`. Supports `X-Approval-Id` + `X-Approval-Decision: allow_once \| deny`. |
| `DELETE /v1/capture/:capture_id` | Reverts reversible MCP adapter entries in reverse order. Supports `X-Approval-Id` + `X-Approval-Decision: allow_once \| deny`. |
| `GET /v1/conversations` | Paginated list (`limit` 1–100 default 20, optional base64url `cursor`). |
| `GET /v1/conversations/:conversation_id` | Ordered conversation turns enriched with live KV Undo progress (`undo_available`, `remaining_count`, `total_reverted_count`). |

Removed legacy routes: `/setup/google/connect`, `/setup/google/callback`, `/admin/keys`, `/auth/login`, `/auth/callback`.

### 3.4 Capture, Permission, Approval, Reconnect & Undo Contracts

#### Tool Permissions (`mcp_connection_tools.permission`)
Explicitly read-only tools (`readOnlyHint: true`) default to `allow`; write and unknown tools default to `ask`. Material changes to write/unknown tools (or transitions away from read-only) reset `allow` → `ask` and invalidate pending approvals; explicit `deny` is preserved across revisions.

| Policy | Exposed to Gemini | Runtime enforcement |
| :--- | :--- | :--- |
| `deny` | Hidden | Rejected with `403 tool_denied` even for cached model calls; cancels pending invocations. |
| `ask` | Visible | Creates a `pending_approval` row bound to exact connection, grant, catalog revision, tool, `material_hash`, and arguments. Requires `allow_once` or `deny` per invocation. Changing `ask` → `allow` does **not** auto-execute an existing pending prompt. |
| `allow` | Visible | Executes immediately subject to schema validation, active grant, and any upstream server-side elicitation (`input_required` / `elicitation/create`), which is always honored independently. |

#### `POST /v1/capture` Response Shape (`CaptureResponse`)
* `capture_id`, `client_capture_id`, optional `conversation_id`, `transcript`
* `actions`: `CaptureAction[]` (`domain`, `op`, `title`, `external_id`, optional `backend`, `detail`, `provider`, `connection_id`, `connection_name`, `reversible`, `undo_reason`)
* Optional `mcp_actions`: `DynamicMcpExecutionSummary[]` (`invocationId`, `connectionId`, `connectionName`, `toolName`, `isReadOnly`, `isError`, `summary`, `truncated`, `undoAvailable: false`)
* `undo_available`: `"available" | "partial" | "unavailable"`
* `irreversible_count`, `confirmed_action_count`
* `outcome`: `"answer" | "completed" | "partial" | "failed" | "unknown" | "no_changes"`
* Optional `answer`, `search_used`, `search_source_count`, live-only `search_suggestions_html` (never persisted to D1/KV)
* Optional error metadata: `error`, `message`, `connection_id`, `connection_name`, `tool_name`
* `display_summary` (≤ 48 chars), `display_subtitle` (≤ 32 chars)

#### Approval Prompt (`409 approval_required`)
```json
{
  "error": "approval_required",
  "display_summary": "Team Notes approval needed",
  "approval": {
    "id": "<uuid>",
    "kind": "mcp_tool",
    "source": "local_permission",
    "service": "Team Notes",
    "connection_id": "<id>",
    "connection_name": "Team Notes",
    "tool": "send_note",
    "action_label": "Send note",
    "message": "...",
    "question": "...",
    "arguments_preview": "...",
    "redacted_arguments": {},
    "allow_once": true
  }
}
```
Google adapter server-side elicitation returns the same structure with `source: "server_elicitation"`. Clients replay the **exact original request** adding `X-Approval-Id: <approval.id>` and `X-Approval-Decision: allow_once | deny` (never modified arguments).

#### Key Error Status Codes
* `400`: `invalid_request`, `empty_transcript`, `invalid_arguments`
* `401`: `unauthorized` (invalid/revoked watch bearer token)
* `403`: `approval_denied`, `google_policy_block`, `google_authorization_required`, `connection_authorization_required`, `connection_disabled`, `authorization_changed`, `tool_denied`
* `404`: `target_not_found`, `context_not_found`, `not_found`
* `409`: `ambiguous_target`, `no_integrations`, `approval_required`, `approval_unavailable`, `approval_invalidated`, `write_outcome_unknown`, `capture_cancelled`, `undo_unavailable`, `stale_capture`, `search_mixed_unavailable`, `search_replay_unavailable`
* `410`: `legacy_integration_removed` (removed Keep or legacy Google REST Undo entries)
* `413`: `payload_too_large` (> 2 MB audio)
* `502`: `upstream_error`, `connection_unavailable`, `tool_unavailable`, `request_rejected`, `google_request_rejected`, `answer_unavailable`, `search_attribution_unavailable`

#### `DELETE /v1/capture/:capture_id` (`UndoResponse`)
* Returns `{ capture_id, undone, reverted_count, undo_available, partial, irreversible_count, reversible_count, remaining_count, total_reverted_count, message? }`.
* **Reversible-only:** reverts Tasks/Calendar MCP entries in reverse order (strictly bound to original `userId`, `connection_id`, and `grant_id` or proven refresh rotation lineage in `mcp_grant_rotations`).
* **Irreversible-only:** returns `undone: false`, `reverted_count: 0`, `partial: false`, `undo_available: "unavailable"` (never claims undone).
* **Mixed reversible + irreversible:** reverts only reversible entries and returns `undone: false`, `partial: true`, `undo_available: "unavailable"`, `message: "Some actions cannot be undone"`.
* **Deleted/disabled/disconnected/changed connection:** fails explicitly (`409 undo_unavailable`, `403 connection_disabled`, or `403 connection_authorization_required`) and never dispatches Undo against a different account or replacement connection.
* **Legacy Keep / REST Undo entries:** return `410 legacy_integration_removed` with zero outbound HTTP calls.

### 3.5 D1 Schema (`migrations/0001`–`0006`) & KV Key Schema

#### D1 Migrations
| Migration | Tables & key indexes |
| :--- | :--- |
| `0001_setup_auth.sql` | `users`, `sessions`, `oauth_transactions` (`idx_sessions_user_id`, `idx_sessions_expires_at`, `idx_oauth_transactions_expires_at`) |
| `0002_watch_pairing.sql` | `devices`, `pairing_attempts`, `rate_limits` (`idx_devices_user_id`, `idx_devices_token_hash`, `idx_pairing_attempts_expires_at`) |
| `0003_conversations.sql` | `conversations`, `conversation_turns`, `deleted_conversation_captures` (`idx_conversations_owner_updated`, `idx_turns_conversation`) |
| `0004_mcp_integrations.sql` | `oauth_profiles`, `mcp_connections`, `mcp_connection_secrets`, `mcp_oauth_transactions`, `mcp_connection_tools` (per-user FKs, `CHECK` constraints on `auth_mode`, `status`, `permission`, `kind`) |
| `0005_mcp_execution_journal.sql` | `mcp_execution_invocations` (`UNIQUE(user_id, client_capture_id, step_key)`, unique partial `idx_mcp_exec_approval_id`, `idx_mcp_exec_user_conn_tool_status`, `idx_mcp_exec_user_capture`) |
| `0006_grant_rotation_lineage.sql` | `mcp_grant_rotations` (`CHECK (old_grant_id != new_grant_id)`) |

#### KV Key Schema (`PIPELINE_KV`)
| Key Pattern | Value | TTL |
| :--- | :--- | :--- |
| `cache:google:oidc:jwks` | Google OIDC public JWKS | `300s` |
| `cache:gtasks:mcp:lists:<userId>:<connectionId>:<grantId>` | Cached Google Task list IDs/titles (`backend: "mcp"`) | `900s` |
| `idem:<userId>:<client_capture_id>` | Serialized capture response (omitted for `search_used`) | `86400s` |
| `context:<userId>:<client_capture_id>` | Short-lived follow-up turns (backup when D1 history unavailable) | `86400s` |
| `work:idem:<userId>:<client_capture_id>:*` / `work:undo:<userId>:<capture_id>:*` | Capture/Undo journal memos & `contractVersion: 1` guard | `86400s` |
| `capture:pending:<userId>:<capture_id>` | Pending capture lock key for partial Undo cancellation | `86400s` |
| `undo:<userId>:<capture_id>` | Serialized `UndoEntry[]` snapshots | `86400s` |
| `undo-meta:<userId>:<capture_id>` | `{ irreversible_count }` for Undo summary | `86400s` |

### 3.6 Worker Directory Structure
```text
worker/
├── wrangler.toml
├── package.json
├── tsconfig.json
├── vitest.config.ts
├── .dev.vars.example
├── migrations/
│   ├── 0001_setup_auth.sql
│   ├── 0002_watch_pairing.sql
│   ├── 0003_conversations.sql
│   ├── 0004_mcp_integrations.sql
│   ├── 0005_mcp_execution_journal.sql
│   └── 0006_grant_rotation_lineage.sql
└── src/
    ├── types/                 # All shared/domain types (`type` over `interface`)
    ├── utils/                 # base64.ts, format.ts, http.ts, outbound.ts, time.ts
    ├── integrations/          # crypto.ts, helpers.ts, registry.ts, oauth.ts, authLifecycle.ts, schema.ts, journal.ts, dispatcher.ts, routes.ts
    ├── sinks/                 # googleAdapter.ts, googleTasks.ts, googleCalendar.ts
    ├── ui/                    # layout.ts, styles.ts, setupView.ts, historyView.ts, integrationsView.ts
    ├── auth.ts                # timingSafeEqual, sha256Hex, requireWatchAuth, minimal /health
    ├── db.ts                  # primaryD1(), users/sessions/oauth_tx/devices/pairing/rate_limits
    ├── oidc.ts                # Google OIDC token exchange & verification
    ├── pairing.ts             # /pairing/start & /pairing/poll + encrypted delivery
    ├── setup.ts               # /setup, /setup/signin, /setup/callback, /setup/history, device management
    ├── history.ts             # Shared D1 conversation storage & tombstones
    ├── history-routes.ts      # /v1/conversations routes
    ├── mcpClient.ts           # @modelcontextprotocol/client@2.6.0 wrapper
    ├── mcp.ts                 # KV Journal + Google elicitation/approval helpers
    ├── tools.ts               # Google adapter Gemini declarations & system prompt
    ├── agent.ts               # Bounded 3-turn Gemini loop & adapter/dynamic dispatch
    ├── undo.ts                # Reverse-order snapshot Undo executor with partial/legacy handling
    └── index.ts               # Hono router
```

---

## 4. Part 2: Wear OS App (`wear-app/`)

* **Targets:** `minSdk = 30`, `targetSdk = 34`, `compileSdk = 35` · Kotlin + Jetpack Compose for Wear OS · OkHttp · WorkManager · Room (`wearos_harness.db`, **version 4**) · Android Keystore encrypted device credential storage (`KeystoreDeviceCredentialStore`).
* **Configuration:** Only `WORKER_BASE_URL` in gitignored root `local.properties` (copied from `local.properties.example`). Never embed API keys in the APK.

### 4.1 Room Schema (`wearos_harness.db`, version `4`)
* **`pending_captures` (`PendingCaptureEntity`):**
  * `clientCaptureId` (PK), `audioFilePath`, `mimeType`, `recordedAtIso`, `timezone`, `ownerUserId`, `status`, `lastError`, `previousClientCaptureId` (migration `1→2`), `createdAtEpochMs`, `connectionId` + `connectionName` (migration `3→4`).
  * Index on `(ownerUserId, status)`.
  * `CaptureSyncStatus`: `QUEUED`, `PAUSED_AUTH`, `PAUSED_GOOGLE_AUTH`, `APPROVAL_REQUIRED`, `UNKNOWN_OUTCOME`, `FAILED_PERMANENT`.
* **`unread_answers` (`UnreadAnswerEntity`, migration `2→3`):**
  * Composite PK `(ownerUserId, clientCaptureId)`, `conversationId`, `isRead`.

### 4.2 UI States & Offline Behavior (`CaptureState`)
* Core capture & history states: `LinkRequired`, `Ready` (with unread dot & paused auth count), `Recording` (fresh or follow-up), `Uploading`, `Answer` (with optional search globe + count, Back, mic follow-up, optional Undo on mixed answers), `HistoryLoading`, `HistoryList`, `HistoryUnavailable`, `ConversationUnavailable`, `QueuedOffline`, `Undoing`, `Undone`, `Error`.
* Wave 11 generic integration states (`WEAR-007`):
  * `ApprovalRequired`: shows provider/connection name, action label, optional server elicitation detail, redacted `arguments_preview`, and `Allow once` / `Deny`.
  * `Declined`: shows provider-specific declined label plus any earlier completed actions and partial Undo option.
  * `ReconnectIntegration` / `ReconnectGoogle`: provider-specific reconnect prompt pointing to `/setup`, pausing queued retries until reconnected.
  * `NoIntegrations`: directs the user to connect a service in browser setup.
  * `Confirmed`: differentiates reversible (4s auto-dismiss with Undo), irreversible (no Undo button), and mixed reversible + irreversible actions (stays open with targeted Undo hint/button).
  * `PartialUndo`: explicitly shows what was reverted and what remains irreversible.
  * `UnknownOutcome`: warns the user to check the integration before retrying (never silently resends writes).

---

## 5. Verification Strategy

* **Automated local suite (zero live external calls):**
  * `worker/`: `npm run typecheck && npm test` (Vitest + Miniflare D1 + mocked KV/`fetch`), including `test/e2e/pipeline.e2e.test.ts`, `test/e2e/migrationRollout.e2e.test.ts`, `test/e2e/legacyUndo.e2e.test.ts`, `test/integrationsRegistry.test.ts`, `test/integrationsAuth.test.ts`, `test/integrationsDashboard.test.ts`, and `test/mcpCatalogDispatcher.test.ts`.
  * `wear-app/`: `:wear-app:testDebugUnitTest :wear-app:assembleDebug` (JUnit + MockWebServer).
* **Separate manual live checks:** live Google Tasks/Calendar MCP, live non-Google HTTPS MCP server, deployed Worker egress check, and physical Galaxy Watch Ultra verification. See [Section 7.5](#75-pending-manual-live-checks).

---

## 6. Per-User Google MCP OAuth Profile Setup

Google Tasks and Calendar are configured **per user** in `/setup/integrations` using the same flow as other OAuth MCP servers (deployment-wide Google Tasks/Calendar consent routes are removed).

1. **Google Cloud Console (integration project):**
   * Enable **Tasks MCP API** (`tasksmcp.googleapis.com`), **Calendar MCP API** (`calendarmcp.googleapis.com`), and **Google Calendar API** (`calendar-json.googleapis.com`).
   * Under **Google Auth Platform → Clients**, create or configure a **Web application** client with **Use this client for an AI-powered agent** enabled. (Keep this separate from the Worker's Google **sign-in** OAuth client.)
   * Add Authorized redirect URI: `http://localhost:8787/setup/integrations/oauth/callback` (and `https://<worker-domain>/setup/integrations/oauth/callback` for production).
   * Configure scopes under **Data Access**: `https://www.googleapis.com/auth/tasks` and `https://www.googleapis.com/auth/calendar.events`.
2. **Create a reusable OAuth profile in the browser portal:**
   * Open `/setup/integrations/profiles/new`, enter a label, issuer `https://accounts.google.com`, your Google Cloud client ID, and client secret. Credentials are encrypted in D1 and masked after saving.
3. **Add Google Tasks / Calendar MCP servers:**
   * Open `/setup/integrations/new`:
     * Google Tasks: `https://tasksmcp.googleapis.com/mcp/v1` (scope `https://www.googleapis.com/auth/tasks`)
     * Google Calendar: `https://calendarmcp.googleapis.com/mcp/v1` (scope `https://www.googleapis.com/auth/calendar.events`)
   * Choose **OAuth 2.0**, supply issuer/endpoints (`https://accounts.google.com`, `https://accounts.google.com/o/oauth2/v2/auth`, `https://oauth2.googleapis.com/token`) if metadata discovery is incomplete, select the saved OAuth profile, and complete consent. The Worker's `augmentGoogleAuthorizationUrl()` adds both `access_type=offline` and `prompt=consent` automatically when missing on Google authorization URLs.
4. **Review tool permissions:** Read-only tools (`readOnlyHint: true`) default to **Allow**; write and unknown tools default to **Ask**. Explicitly choose **Allow** for write/unknown tools you want executed without a watch prompt, **Ask** to require confirmation for a read-only tool, or **Deny** to hide and block any tool.
5. **Non-Google MCP servers:**
   * **Static token / API key:** Enter the HTTPS endpoint, choose **Token / API key**, supply `Authorization` (Bearer) or a validated custom header.
   * **OAuth 2.0 (CIMD / DCR / manual):** Enter the HTTPS endpoint, choose **Auto-detect** or **OAuth 2.0**; the Worker prefers CIMD (`/oauth/client-metadata.json`), falls back to DCR when advertised, or prompts for manual/profile client credentials.

---

## 7. Rollout and Migration

### 7.1 Local D1, Key Configuration & Worker Startup
1. Create `worker/.dev.vars` from `worker/.dev.vars.example` with `GEMINI_API_KEY`, sign-in `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, and a 32-byte base64 `INTEGRATION_ENCRYPTION_KEY`.
2. Apply migrations `0001`–`0006` locally (or add `--remote` for deployed D1):
   ```bash
   cd worker
   npx wrangler d1 migrations apply wearos-harness --local
   npx wrangler d1 migrations list wearos-harness --local
   ```
3. Start the Worker: `npm run dev -- --port 8787`. Confirm `GET http://localhost:8787/health` returns `{ "status": "ok" }`.
4. To deploy: push secrets via `wrangler secret put` (`GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INTEGRATION_ENCRYPTION_KEY`), apply remote D1 migrations, and run `npx wrangler deploy`.

### 7.2 Encryption Key Rotation (`INTEGRATION_ENCRYPTION_KEYS`)
1. Initial state: `INTEGRATION_ENCRYPTION_KEY=<v1-base64-32-bytes>` (registered as `"v1"`).
2. Add new key: set `INTEGRATION_ENCRYPTION_KEYS="v1:<old-base64>,v2:<new-base64>"`. The last entry (`v2`) encrypts new writes; `v1` stays readable for decryption.
3. Re-encrypt existing rows whose key version differs from active (`needsIntegrationReencryption()`).
4. Once no rows reference `v1`, remove `v1` from `INTEGRATION_ENCRYPTION_KEYS` (or move `v2` into `INTEGRATION_ENCRYPTION_KEY="v2:<new-base64>"`).

### 7.3 Existing Data & Compatibility Behavior
* Upgrading an existing deployment **does not** silently delete accounts, watches, or conversation history.
* Existing device credentials and `users` rows remain valid; users configure their own MCP connections in `/setup/integrations`.
* Historical Keep history entries remain readable in `/v1/conversations` and `/setup/history` (display-only).
* Legacy Keep/REST Undo entries return `410 legacy_integration_removed` with zero outbound HTTP calls.
* Incomplete pre-Wave-11 capture journals without `contractVersion: 1` return `409 stale_capture` rather than resuming against a different connection or account.
* Completed idempotent capture responses remain replayable from D1 (`conversation_turns.response_json`) even after KV expires.

### 7.4 Optional Fresh-Start Reset (Manual Only)
> **Warning:** None of the migrations or deployment scripts delete data automatically. Execute these steps **only** if you explicitly decide to wipe an existing local/staging deployment and start clean.

1. **Back up first** (if keeping history/accounts): export D1 via `npx wrangler d1 export wearos-harness --local --output backup.sql` (or `--remote`).
2. **Local reset (isolated persistence):** stop `wrangler dev`, then explicitly delete only your chosen local Wrangler state directory (for example `worker/.wrangler/state` or your custom `--persist-to` directory). Re-run `npx wrangler d1 migrations apply wearos-harness --local` to recreate a clean `0001`–`0006` schema.
3. **Remote fresh-start alternative (non-destructive cutover):** create a **new** D1 database and KV namespace, update `database_id` / `id` in `worker/wrangler.toml`, apply `0001`–`0006` with `--remote`, and deploy. Keep the old database/KV intact until cutover is confirmed.
4. **Watch app after reset:** open **Relink** (or clear app data on the watch), sign in at `/setup`, pair the watch again, and configure integrations in `/setup/integrations`.

### 7.5 Pending Manual Live Checks
Automated local suites are 100% mocked. Perform and record these separately when credentials, servers, and hardware are available:

* **Live Google Tasks & Calendar MCP (`WKR-013`):** Configure per-user Google OAuth profile, verify offline token refresh, task scheduling/deadlines, calendar popups, server-side elicitation approvals, Undo, and Android notification delivery.
* **Live non-Google HTTPS MCP server:** Test static token and/or OAuth (CIMD/DCR), permission changes (`Deny`/`Ask`/`Allow`), irreversible action reporting, and mixed partial Undo against a public HTTPS Streamable HTTP server.
* **Deployed Worker egress protection:** Confirm private/internal destination blocking and DNS-rebinding behavior on the live Cloudflare Workers runtime.
* **Physical Samsung Galaxy Watch Ultra (`WEAR-001` / `WEAR-006` / `WEAR-007`):** Sideload APK, pair/revoke/relink without reinstalling, verify round-screen layouts, rotary scrolling, haptics, offline `WorkManager` delivery with unread History dot, generic approval/reconnect/declined/unknown-outcome flows, and mixed/partial Undo.
* **Experimental Search grounding:** Leave `GEMINI_SEARCH_ENABLED = "false"` until isolated rendering for `search_suggestions_html` is implemented and verified on a paid Gemini project.
