# Design Doc: Wear OS Voice-to-AI Capture Assistant

**Status:** The local schema runs through migration `0022` (Wave 29 encrypted MCP `*_v2` tables; additive until cutover). Deployment is separate. Mocked Worker and Wear OS checks and isolated local D1 migration checks do not establish live notification delivery, live streaming, or live Stop behavior. Live Queue delivery and cron recovery, Gemini generation/embeddings/streaming, Vectorize, deployed dashboard desktop/mobile, live Google Tasks/Calendar MCP and non-Google MCP, deployed Worker egress, round-watch prototype rendering, and physical Galaxy Watch Ultra checks remain manual (see [Section 7.5](#75-pending-manual-live-checks), [Section 10.6](#106-opt-in-physical-watch-verification-checklist), and [Section 11.5](#115-automated-verification-vs-manual-checks)).

**Related docs:** [Wave 11 MCP plan & spike findings](custom-mcp-plan.md) · [Implementation tickets](tickets.md) · [Quick Start](../README.md) · [Agent workflow](agent-workflow.md)

**Target Hardware:** Samsung Galaxy Watch Ultra (Wi-Fi / Bluetooth only, no cellular)  
**Core Stack:** Kotlin + Jetpack Compose for Wear OS · Cloudflare Workers (TypeScript + Hono + `@modelcontextprotocol/client@2.6.0`) · Cloudflare D1 (`0001`–`0022`, no KV) · Room (`v5`) · Gemini API

---

## 1. System Overview & Goals

### Problem
Default Wear OS voice assistants use lightweight models that struggle with compound utterances, technical vocabulary, relative date/time extraction, conversational follow-ups, and multi-service actions.

### Solution
Decouple voice capture from AI reasoning and remote tool execution:
1. **Wear OS App (`wear-app/`):** Thin client that records compressed mono AAC audio (`.m4a`) with the local `recorded_at` timestamp and IANA `timezone`, uploads it directly to the Worker over HTTPS, renders answers, follow-ups (including conversational `"undo that"` via **Reply**), shared conversation history, generic integration approvals, reconnect prompts, unknown write outcomes, and offline queues.
2. **Cloudflare Worker (`worker/`):** Authenticates watches via primary-pinned D1 device token hashes, runs a bounded Gemini loop with lazy-loaded, user-scoped MCP tools (including Google Tasks and Calendar MCP servers directly), enforces `Deny` / `Ask` / `Allow` permissions and server-side elicitation, persists atomic invocation claims, approval IDs, capture workflow leases/memos, and shared conversation history in D1.
3. **Browser Setup Portal (`/setup`):** Uses Google OpenID Connect sign-in for identity only, lets users manage remote HTTPS Streamable HTTP MCP integrations (`/setup/integrations`) and reusable OAuth profiles (`/setup/integrations/profiles`), configure per-tool `Deny` / `Ask` / `Allow` permissions, review/delete shared conversation history (`/setup/history`), and link or revoke watches.

### Capabilities Matrix
| Surface | Execution path | Capabilities |
| :--- | :--- | :--- |
| **General Q&A** | Gemini directly (no integrations required) | Informational questions with plain-text `answer`, zero mutations (`outcome: "answer"`) |
| **Web lookup** | User-connected MCP tools | Discover a suitable read tool by capability, reuse findings and verify missing information before dependent actions. |
| **Google Tasks & Calendar** | Optional user-managed MCP connections (`https://tasksmcp.googleapis.com/mcp/v1`, `https://calendarmcp.googleapis.com/mcp/v1`) | Exposed directly through the generic dynamic MCP catalog (including `list_task_lists`). No hardcoded Google adapter or KV task-list prompt injection. |
| **Generic MCP servers** | Any user-managed remote HTTPS Streamable HTTP server (`2026-07-28` stateless or legacy session-based) | Dynamic namespaced Gemini declarations via `parametersJsonSchema` (standard JSON Schema), bounded sanitizer, Workers-safe JSON Schema validation, `Deny`/`Ask`/`Allow`, server-side approval elicitation, conversational undo via **Reply** |
| **Google Keep & one-tap Undo** | **Removed** | Keep bridge, Google adapters, `PIPELINE_KV`, and `DELETE /v1/capture/:capture_id` removed. Historical history entries remain readable (display-only). |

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
   * Checks durable history (`conversation_turns`) and D1 `capture_state` using a SHA-256 request fingerprint, validates `X-Approval-Id` (`mcp_invocation_approvals`) and `previous_client_capture_id` (`conversation_turns`) before acquiring a cross-isolate D1 in-flight lease.
   * Builds a compact catalog from the authenticated user's enabled, non-denied MCP tools via `listEnabledCatalogToolsForUser()`. Gemini requests full typed declarations for selected tools using the local `load_tools` function.
   * Allows at most **5 execution/final turns plus 2 discovery turns** within a 45s budget. Invalid discovery responses can be retried once per turn within that budget. Tools execute sequentially so local `Ask` or upstream server elicitation can pause the request cleanly. Journaled discovery preserves selected tool names and replies during retries.
   * Accumulates Gemini's reported input token counts on `capture_state.prompt_tokens` for fresh model responses, then copies the count to `conversation_turns.prompt_tokens` when saving history.
   * Atomically claims each invocation in D1 (`mcp_execution_invocations`) to prevent double-dispatch across isolates.
5. **Result & Reply (Watch):** Displays answers and confirmations with prominent circular **Reply** mic buttons (no one-tap Undo and no auto-dismiss on confirmations, so users can say `"undo that"` as a follow-up), per-invocation approval prompts (`Allow once` / `Deny`), provider-specific reconnect prompts, `No integrations` guidance, or `Unknown outcome` warnings without auto-resending writes.

---

## 3. Part 1: Cloudflare Worker Backend (`worker/`)

### 3.1 Stack, Bindings & Configuration
* **Runtime:** Cloudflare Workers (`compatibility_date = "2025-01-01"`, no `nodejs_compat` required). Zero Node.js-only runtime imports in `worker/src/`.
* **MCP SDK:** `@modelcontextprotocol/client@2.6.0` (exact pin). Supports stateless `2026-07-28` and legacy session-based Streamable HTTP (`2025-11-25`, `2025-06-18`, `2025-03-26`).
* **D1 Database (`DB`, `database_name = "wearos-harness"`, `migrations_dir = "migrations"`):** Single Cloudflare storage binding (no KV namespace). Uses primary-pinned reads (`withSession("first-primary")` via `primaryD1()`) and conditional SQL updates / `db.batch()` transactions for auth, pairing, integrations, invocation journaling, durable approvals, capture workflow leases/memos, and conversation history.

#### Environment Variables & Secrets (`worker/wrangler.toml` + `worker/.dev.vars.example`)
| Name | Source | Description |
| :--- | :--- | :--- |
| `GEMINI_MODEL` | Dashboard / local `npm run dev` | Local example: `"gemini-3.5-flash-lite"`. |
| `GOOGLE_SIGNIN_REDIRECT_URI` | Dashboard / local `npm run dev` | OIDC sign-in callback URI (`http://localhost:8787/setup/callback` locally, `https://<worker-domain>/setup/callback` in production). |
| `ENROLLMENT_MODE` | Dashboard / local `npm run dev` | Local example: `"open"`. Any value other than `"open"` (e.g., `"restricted"`, or unset) enforces `ALLOWED_GOOGLE_SUBS`. |
| `ALLOWED_GOOGLE_SUBS` | `.dev.vars` / Worker secret (`[secrets].required`) | Comma-separated verified Google `sub` allowlist used when `ENROLLMENT_MODE` is not `"open"`. |
| `MCP_OAUTH_REDIRECT_URI` | Optional env var (`env.ts`) | Overrides the default integration OAuth callback `<origin>/setup/integrations/oauth/callback`. |
| `MCP_OAUTH_CLIENT_METADATA_URL` | Optional env var (`env.ts`) | Overrides the default CIMD URL `<origin>/oauth/client-metadata.json`. |
| `GEMINI_API_KEY` | `.dev.vars` / Worker secret (`[secrets].required`) | Gemini API key. |
| `GOOGLE_CLIENT_ID` | `.dev.vars` / Worker secret (`[secrets].required`) | Google OAuth 2.0 Web Client ID for **OIDC sign-in only** (separate from per-user MCP OAuth profiles). |
| `GOOGLE_CLIENT_SECRET` | `.dev.vars` / Worker secret (`[secrets].required`) | Google OAuth 2.0 Web Client Secret for **OIDC sign-in only**. |
| `INTEGRATION_ENCRYPTION_KEY` | `.dev.vars` / Worker secret (`[secrets].required`) | 32-byte base64 or base64url AES-256-GCM key used as version `"v1"` (also accepts `version:base64`). |
| `INTEGRATION_ENCRYPTION_KEYS` | Optional `.dev.vars` / secret | Comma-separated `version:base64` rotation keyring. The last entry is active for new encryptions and takes precedence over `INTEGRATION_ENCRYPTION_KEY` (earlier versions remain readable for decryption). |

Removed legacy variables/secrets (no longer read anywhere): `KEEP_BRIDGE_URL`, `KEEP_BRIDGE_TOKEN`, `DEFAULT_TASKS_LIST`, `DEFAULT_CALENDAR_ID`, `GOOGLE_CONNECT_REDIRECT_URI`, `AUTH_SETUP_SECRET`.

### 3.2 Authentication, Encryption & Security

1. **Browser Identity Sign-In (Google OIDC):** `/setup/signin` → `/setup/callback` requests `openid email` only, verifies the RS256 ID token signature/issuer/audience/expiry/nonce against Google JWKS (5-minute per-isolate in-memory cache with refresh on `kid` miss), maps verified `sub` to a stable internal `user_id`, enforces `ENROLLMENT_MODE` / `ALLOWED_GOOGLE_SUBS`, and issues an `HttpOnly; Path=/setup; SameSite=Lax` cookie (`setup_session`, `Secure` on HTTPS, 7-day TTL) with a per-session CSRF token checked on all state-changing POST routes.
2. **Per-User Integration Credentials (D1 + AES-256-GCM):**
   * **Modes:** `auto`, `none`, `token` (Bearer or validated custom header), and `oauth` (CIMD via `/oauth/client-metadata.json`, DCR fallback, manual pre-registered credentials, or reusable per-user OAuth profiles).
   * **Encryption (`worker/src/integrations/crypto.ts`):** Versioned AES-256-GCM envelopes. Wave 29 replaces secret-only `v: 1` (`wearos-mcp-v1`) encryption with full-row `v: 2` (`wearos-mcp-v2`) envelopes across all 6 MCP `*_v2` tables, binding AAD to `(keyVersion, table, userId, recordId)`. See [Wave 29 — Encrypted MCP Integrations (`0022`)](#wave-29--encrypted-mcp-integrations-0022) for the exact allowlist, AAD tuples, and secret endpoint policy. Saved secrets and full endpoint URLs are never returned in HTML views, logs, prompts, or capture journals.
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
| `GET /v1/conversations` | Paginated list (`limit` 1–100 default 20, optional base64url `cursor`). |
| `GET /v1/conversations/:conversation_id` | Ordered conversation turns from D1. |

Removed legacy routes: `DELETE /v1/capture/:capture_id`, `/setup/google/connect`, `/setup/google/callback`, `/admin/keys`, `/auth/login`, `/auth/callback`.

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
* Optional `answer` and `memory_recall_count`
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
* `403`: `approval_denied`, `google_policy_block`, `connection_authorization_required`, `connection_disabled`, `authorization_changed`, `tool_denied`
* `404`: `target_not_found`, `context_not_found`, `not_found`
* `409`: `ambiguous_target`, `no_integrations`, `approval_required`, `approval_unavailable`, `approval_invalidated`, `write_outcome_unknown`, `undo_unavailable`
* `410`: `legacy_integration_removed` (historical invocation error code compatibility)
* `413`: `payload_too_large` (> 2 MB audio)
* `502`: `upstream_error`, `connection_unavailable`, `tool_unavailable`, `request_rejected`, `answer_unavailable`

#### Conversational Undo
One-tap `DELETE /v1/capture/:capture_id` has been removed. Users tap **Reply** on any answer, confirmation, or reopened history turn and speak a follow-up (e.g., `"undo that"`), chaining `previous_client_capture_id` so Gemini calls the appropriate remote MCP tool using conversation history.

### 3.5 D1 Schema (`migrations/0001`–`0022`)

#### D1 Migrations
| Migration | Tables & key indexes |
| :--- | :--- |
| `0001_setup_auth.sql` | `users`, `sessions`, `oauth_transactions` (`idx_sessions_user_id`, `idx_sessions_expires_at`, `idx_oauth_transactions_expires_at`) |
| `0002_watch_pairing.sql` | `devices`, `pairing_attempts`, `rate_limits` (`idx_devices_user_id`, `idx_devices_token_hash`, `idx_pairing_attempts_expires_at`) |
| `0003_conversations.sql` | `conversations`, `conversation_turns`, `deleted_conversation_captures` (`idx_conversations_owner_updated`, `idx_turns_conversation`) |
| `0004_mcp_integrations.sql` | `oauth_profiles`, `mcp_connections`, `mcp_connection_secrets`, `mcp_oauth_transactions`, `mcp_connection_tools` (per-user FKs, `CHECK` constraints on `auth_mode`, `status`, `permission`, `kind`) |
| `0005_mcp_execution_journal.sql` | `mcp_execution_invocations` (`UNIQUE(user_id, client_capture_id, step_key)`, unique partial `idx_mcp_exec_approval_id`, `idx_mcp_exec_user_conn_tool_status`, `idx_mcp_exec_user_capture`) |
| `0006_grant_rotation_lineage.sql` | `mcp_grant_rotations` (`CHECK (old_grant_id != new_grant_id)`) |
| `0007_capture_workflow.sql` | `capture_state` (cross-isolate lease, fingerprint, non-history `response_json`, `idx_capture_state_expires_at`), `capture_journal_steps` (`gemini-<turn>` memos, `idx_capture_steps_expires_at`), `mcp_invocation_approvals` (durable approval-ID history, `idx_mcp_invocation_approvals_capture`) |
| `0008_gemini_token_usage.sql` | Nullable `prompt_tokens` columns on `capture_state` and `conversation_turns` for input token counts |
| `0009_memories.sql` | Notes storage: `memories`, `memory_tags`, `memory_fts`, `memory_mutation_replay`, `memory_index_work` |
| `0010_memory_index_leases.sql` | Per-note index processing leases (`memory_index_leases`) and submitted mutation tracking |
| `0011_assistant_memories.sql` | Assistant Memory storage: `assistant_memories`, `assistant_memory_fts`, `assistant_memory_index_work`, `assistant_memory_index_leases`, `assistant_memory_mutation_replay` |
| `0012_assistant_memory_plans.sql` | Deterministic mutation plans (`assistant_memory_plans`) and recall target evidence (`assistant_memory_target_evidence`) |
| `0013_assistant_memory_import.sql` | Reviewable Memory import state (`assistant_memory_imports`) |
| `0014_assistant_memory_source.sql` | Additive nullable `assistant_memories.source` provenance column (`manual`, `import`, `explicit`, `auto`; legacy rows stay `NULL`) |
| `0015_outbox.sql` | Shared transactional outbox and retained state-only extraction transcript |
| `0016_push_devices.sql` | Authenticated watch push registrations |
| `0017_push_outbox.sql` | Grouped memory events and notification outbox intent |
| `0018_notification_targets.sql` | Per-registration notification outcomes |
| `0019_capture_stop.sql` | Stop requests and partial transcripts |
| `0020_output_tokens.sql` | Per-capture and per-turn output usage |
| `0021_remove_gemini_grounding.sql` | Retire native search metadata and preserve replay protection |
| `0022_mcp_encrypted_schema.sql` | Additive Wave 29 encrypted `*_v2` tables (`oauth_profiles_v2`, `mcp_connections_v2`, `mcp_connection_secrets_v2`, `mcp_oauth_transactions_v2`, `mcp_connection_tools_v2`, `mcp_execution_invocations_v2`, `mcp_invocation_approvals_v2`, `mcp_grant_rotations_v2`) and `mcp_encryption_migration_state` (legacy tables dropped only at maintenance cutover) |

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
│   ├── 0006_grant_rotation_lineage.sql
│   ├── 0007_capture_workflow.sql
│   ├── 0008_gemini_token_usage.sql
│   ├── 0009_memories.sql
│   ├── 0010_memory_index_leases.sql
│   ├── 0011_assistant_memories.sql
│   ├── 0012_assistant_memory_plans.sql
│   ├── 0013_assistant_memory_import.sql
│   ├── 0014_assistant_memory_source.sql
│   ├── 0015_outbox.sql
│   ├── 0016_push_devices.sql
│   ├── 0017_push_outbox.sql
│   ├── 0018_notification_targets.sql
│   ├── 0019_capture_stop.sql
│   ├── 0020_output_tokens.sql
│   ├── 0021_remove_gemini_grounding.sql
│   └── 0022_mcp_encrypted_schema.sql
└── src/
    ├── types/                 # All shared/domain types (`type` over `interface`)
    ├── utils/                 # base64.ts, format.ts, http.ts, outbound.ts, streamingJson.ts, time.ts
    ├── memories/              # Notes declarations, repository, search, indexing, routes, dispatch
    ├── assistant-memory/      # Assistant Memory repository, search, indexing, tools, extract, background, import, routes
    ├── integrations/          # crypto.ts, helpers.ts, registry.ts, oauth.ts, authLifecycle.ts, schema.ts, journal.ts, dispatcher.ts, routes.ts
    ├── ui/                    # layout.ts, styles.ts, setupView.ts, historyView.ts, memoriesView.ts, assistantMemoryView.ts, memoryImportView.ts, integrationsView.ts, pairingInput.ts
    ├── auth.ts                # timingSafeEqual, sha256Hex, requireWatchAuth, minimal /health
    ├── db.ts                  # primaryD1(), users/sessions/oauth_tx/devices/pairing/rate_limits/capture_state/capture_journal_steps
    ├── index-work.ts          # Shared durable Vectorize index queue processor with leases
    ├── memory-provider.ts     # Gemini embedding + namespaced Vectorize helpers for Notes & Memory
    ├── oidc.ts                # Google OIDC token exchange & verification (in-memory JWKS cache)
    ├── pairing.ts             # /pairing/start & /pairing/poll + encrypted delivery
    ├── setup.ts               # /setup, /setup/signin, /setup/callback, /setup/history, device management
    ├── history.ts             # Shared D1 conversation storage & tombstones
    ├── history-routes.ts      # /v1/conversations routes
    ├── mcpClient.ts           # @modelcontextprotocol/client@2.6.0 wrapper
    ├── tools.ts               # Generic MCP system prompt builder
    ├── agent.ts               # Bounded Gemini loop, lazy tool loading & dynamic MCP dispatch
    └── index.ts               # Hono router
```

---

## 4. Part 2: Wear OS App (`wear-app/`)

* **Targets:** `minSdk = 30`, `targetSdk = 34`, `compileSdk = 35` · Kotlin + Jetpack Compose for Wear OS · OkHttp · WorkManager · Room (`wearos_harness.db`, **version 4**) · Android Keystore encrypted device credential storage (`KeystoreDeviceCredentialStore`).
* **Configuration:** Only `WORKER_BASE_URL` in gitignored `wear-app/local.properties` (copied from `wear-app/local.properties.example`). Never embed API keys in the APK.

### 4.1 Room Schema (`wearos_harness.db`, version `4`)
* **`pending_captures` (`PendingCaptureEntity`):**
  * `clientCaptureId` (PK), `audioFilePath`, `mimeType`, `recordedAtIso`, `timezone`, `ownerUserId`, `status`, `lastError`, `previousClientCaptureId` (migration `1→2`), `createdAtEpochMs`, `connectionId` + `connectionName` (migration `3→4`).
  * Index on `(ownerUserId, status)`.
  * `CaptureSyncStatus`: `QUEUED`, `PAUSED_AUTH`, `PAUSED_GOOGLE_AUTH`, `APPROVAL_REQUIRED`, `UNKNOWN_OUTCOME`, `FAILED_PERMANENT`.
* **`unread_answers` (`UnreadAnswerEntity`, migration `2→3`):**
  * Composite PK `(ownerUserId, clientCaptureId)`, `conversationId`, `isRead`.

### 4.2 UI States & Offline Behavior (`CaptureState`)
* Core capture & history states: `LinkRequired`, `Ready` (with unread dot, paused auth count & tappable offline queued pill), `Recording` (fresh or follow-up, calibration & auto-send/no-speech bezel rings), `Uploading`, `Answer` (with Back, circular Reply mic), `HistoryLoading`, `HistoryList`, `HistoryUnavailable`, `ConversationUnavailable`, `QueuedOffline`, `Error`.
* Integration states (`WEAR-007`, updated in `WEAR-012`):
  * `ApprovalRequired`: shows provider/connection name, action label, optional server elicitation detail, redacted `arguments_preview`, and `Allow once` / `Deny`.
  * `Declined`: shows provider-specific declined label plus any earlier completed actions and `Close`.
  * `ReconnectIntegration` / `ReconnectGoogle`: provider-specific reconnect prompt pointing to `/setup`, pausing queued retries until reconnected.
  * `NoIntegrations`: directs the user to connect a service in browser setup.
  * `Confirmed`: stays visible (no auto-dismiss) with top `Close` button, rotary-scrollable summary or multi-action list, and bottom circular **Reply** mic button so users can speak `"undo that"` directly.
  * `UnknownOutcome`: warns the user to check the integration before retrying (never silently resends writes).

### 4.3 Watch Settings (WEAR-017/018)

Ready exposes Settings below History, and Link watch also exposes Settings. Relink lives in Settings. The rotary-scrollable settings list persists preferences with SharedPreferences.

Capture controls include auto-send (default on), trailing silence from 0.5 to 5 seconds in 0.5-second steps (default 1 second), an independent auto-cancel toggle, and a wait-for-speech timeout from 1 to 10 seconds (default 2 seconds). Maximum recording duration ranges from 15 to 60 seconds in 15-second steps (default 60 seconds); 60 seconds remains a hard cap. Haptics and auto-record-on-gesture are toggles. Speech sensitivity offers Low, Normal and High presets; Normal retains current thresholds.

The endpoint editor accepts input through the system keyboard, validates a base URL (HTTPS, or HTTP for localhost, private/local IPv4 addresses and the existing build default) and can request `GET /health` before saving or resetting to the build default. A normalized endpoint is an identity boundary for credentials and queued captures. Keep app data isolated per endpoint, associate legacy installs and their data with the initial build default, and use the same selected endpoint for foreground capture and background queue delivery. Changing endpoints requires re-pairing; old endpoint credentials and pending captures must never be used against the newly selected endpoint.

---

## 5. Verification Strategy

* **Automated local suite (zero live external calls):**
  * `worker/`: `npm run typecheck && npm test` (Vitest + Miniflare D1 + mocked `fetch`), including `test/e2e/pipeline.e2e.test.ts`, `test/e2e/migrationRollout.e2e.test.ts`, `test/e2e/notesAndMemory.e2e.test.ts`, `test/integrationsRegistry.test.ts`, `test/integrationsAuth.test.ts`, `test/integrationsDashboard.test.ts`, and `test/mcpCatalogDispatcher.test.ts`.
  * `wear-app/`: `./gradlew testDebugUnitTest assembleDebug` (JUnit + MockWebServer).
* **Separate manual live checks:** live Gemini generation/embeddings, live Vectorize index operations, deployed dashboard desktop/mobile visual check (`/setup/notes`, `/setup/memory`, `/setup/memory/import`), live Google Tasks/Calendar MCP, live non-Google HTTPS MCP server, deployed Worker egress check, and physical Galaxy Watch Ultra verification. See [Section 7.5](#75-pending-manual-live-checks).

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
2. Apply migrations `0001`–`0021` locally (or add `--remote` for deployed D1):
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
* Completed idempotent capture responses are replayed from D1 (`conversation_turns.response_json`, or `capture_state.response_json` for non-history completions and mid-execution deleted threads).
* `PIPELINE_KV` is no longer used or bound in `worker/wrangler.toml`.

### 7.4 Optional Fresh-Start Reset (Manual Only)
> **Warning:** None of the migrations or deployment scripts delete data automatically. Execute these steps **only** if you explicitly decide to wipe an existing local/staging deployment and start clean.

1. **Back up first** (if keeping history/accounts): export D1 via `npx wrangler d1 export wearos-harness --local --output backup.sql` (or `--remote`).
2. **Local reset (isolated persistence):** stop `wrangler dev`, then explicitly delete only your chosen local Wrangler state directory (for example `worker/.wrangler/state` or your custom `--persist-to` directory). Re-run `npx wrangler d1 migrations apply wearos-harness --local` to recreate a clean `0001`–`0021` schema.
3. **Remote fresh-start alternative (non-destructive cutover):** create a **new** D1 database, update `database_id` in `worker/wrangler.toml`, apply `0001`–`0021` with `--remote`, and deploy. Keep the old database intact until cutover is confirmed.
4. **Watch app after reset:** open **Relink** (or clear app data on the watch), sign in at `/setup`, pair the watch again, and configure integrations in `/setup/integrations`.

### 7.5 Pending Manual Live Checks
Automated local suites are 100% mocked. Perform and record these separately when credentials, servers, and hardware are available:

* **Live Google Tasks & Calendar MCP (`WKR-013`):** Configure per-user Google OAuth profile, verify offline token refresh, dynamic tool discovery (including `list_task_lists`), multi-step task/calendar calls, server-side elicitation approvals, and conversational undo via **Reply**.
* **Live non-Google HTTPS MCP server:** Test static token and/or OAuth (CIMD/DCR), permission changes (`Deny`/`Ask`/`Allow`), and conversational undo against a public HTTPS Streamable HTTP server.
* **Deployed Worker egress protection:** Confirm private/internal destination blocking and DNS-rebinding behavior on the live Cloudflare Workers runtime.
* **Physical Samsung Galaxy Watch Ultra (`WEAR-001` / `WEAR-006` / `WEAR-007` / `WEAR-012`):** Sideload APK, pair/revoke/relink without reinstalling, verify round-screen layouts, rotary scrolling, haptics, auto-send/relaunch-to-stop, offline `WorkManager` delivery with unread History dot, generic approval/reconnect/declined/unknown-outcome flows, and Reply-first conversational undo on confirmations and history turns.
* **Live Gemini & Vectorize (Notes + Memory + Import + Background Extraction):** Opt in separately to verify real `gemini-embedding-2` (768-dim) embeddings, Vectorize upsert/query/delete across both hashed namespaces, Queue delivery and scheduled outbox recovery, direct-audio Note/Memory tool behavior, single-call Memory import extraction, and deployed Queue background extraction (timing, prompt fidelity, secret exclusion, and downstream indexing).
* **Deployed dashboard visual check (desktop & mobile):** Visually inspect `/setup/notes` (and confirm `/setup/memories` returns 404), `/setup/memory` (including `Auto` / `Explicit` / `Imported` / `Manual` provenance badges and omitted badges on legacy `NULL` rows), and `/setup/memory/import` (paste, review, conflict/capacity states, completion) in real desktop and mobile viewports.

### Notes and Memory indexing and rollout

Notes and their tags are canonical in D1 (`0009`–`0010`), Assistant Memory uses dedicated tables (`0011`–`0012`), reviewable imports use `0013`, and source provenance uses `0014`. Wave 20 adds a shared transactional `outbox` (`0015`). Notes and Assistant Memory share `MEMORY_VECTORS` with distinct hashed namespaces and global vector IDs. Mutations write durable index job intents in the same D1 transaction as canonical data, FTS and replay state. Eligible completed captures write extraction intent in their finalization transaction. After commit, the Worker publishes references to the two Cloudflare Queues, whose targeted consumers claim jobs, checkpoint progress and verify provider operations. The five-minute recovery schedule reconciles abandoned or expired deliveries. Search falls back to FTS during vector outages. See [Queue cutover and recovery](notes-migration.md#queue-cutover-and-recovery) for provisioning, rebuild and rollback.


## 8. Wave 18: Notes and Assistant Memory

Wave 18 is implemented locally on `feat/memory` (`WKR-039`–`WKR-044`; not deployed). The existing personal knowledge library is **Notes**: deliberate capture of knowledge, ideas and observations, retaining search, tags, CRUD, provenance and history. `/setup/notes` is canonical; the removed `/setup/memories` alias returns 404, while `/setup/memory` hosts the distinct Memory feature. Existing physical records, indexes, IDs and vector namespaces are retained behind the Notes adapter; legacy `memory_*` tool names and journals continue to replay safely without repeating mutations (see [`docs/notes-migration.md`](notes-migration.md)).

**Memory** holds assistant-learned durable personal facts and preferences in dedicated, user-scoped records (`0011`–`0012`, with additive nullable `source` provenance in `0014`). D1/FTS and embedding/Vectorize infrastructure are shared with type and user isolation, canonical hydration, versioned durable indexing, deletion and lexical fallback. A bounded core profile of ~500 estimated tokens (`ceil(UTF-8 bytes / 3) + 4` per record) is automatically included in assistant context as untrusted data; other memories are recalled on demand. Capacity is enforced atomically when adding, editing, pinning, or confirming imports. The signed-in dashboard (`/setup/memory`) supports add, edit, pin/unpin and permanent deletion. Native `remember`, `recall` and `forget` tools use deterministic targets, versions and replay safeguards, avoid duplicates, and clarify ambiguous changes. Explicit user intent selects Notes or Memory. As of Wave 19 (see [Section 9](#9-wave-19-async-background-memory-extraction)), main-loop `remember` handles explicit saves and corrections while incidental personal facts are extracted asynchronously from durable capture extraction intents.

### Memory import

The Memory dashboard (`/setup/memory/import`) offers an Import memories button and a copyable provider-neutral prompt, following the interaction pattern in [Claude’s memory import guide](https://support.claude.com/en/articles/12123587-import-and-export-your-memory-from-claude). The user runs it in another assistant and pastes the plain-text result:

> List the durable information you remember about me from saved memories and prior conversations. Include personal details, preferences, recurring goals, relationships, work and tools, and instructions about how I like you to respond. Give one fact per line, with a date if known, in one plain-text code block. Preserve specifics, distinguish uncertain information, and omit passwords, secrets and irrelevant chat history. Tell me if your list is incomplete.

One bounded Gemini structured extraction proposes facts and core/non-core choices. The review identifies possible duplicates against existing memories and within the batch; users can edit or discard candidates and adjust core status. Pasted text and model output are untrusted; validate bounds and schema, and show failures without saving. Nothing is mutated until explicit confirmation. Commit revalidates edited rows, duplicates, ownership, core capacity and concurrent versions (guarded by D1's bound-parameter limit via compact `[memory_id, version]` snapshots), and uses the normal durable storage/indexing pipeline with retry safety and clear conflict feedback.

DES-004 covers the responsive Notes and Memory dashboard, import and minimal watch result changes on the existing Figma pages. WKR-039–044 sequence compatibility, storage, tools, dashboard, import and end-to-end rollout verification; live provider, deployed dashboard visual checks, and physical watch checks remain separate.

---

## 9. Wave 19: Async Background Memory Extraction

Wave 19 introduced asynchronous background extraction and migration `0014`. Wave 20 moves this work onto Cloudflare Queues with transactional outbox migration `0015`. Incidental personal facts are extracted from completed capture transcripts independently of the main agent loop.

### 9.1 Explicit Main-Loop Scope & `memorySummary()` Fix
* **Main-loop tools (`worker/src/tools.ts`, `worker/src/assistant-memory/tools.ts`):** The system prompt and `remember` tool description reserve main-loop `remember` for explicit save requests or corrections to existing memories (`recall` first to obtain `memory_id` and `version`), and `forget` for explicitly identified targets. The agent no longer stalls answering or web search to call `remember` first for passing/incidental facts. `worker/src/assistant-memory/tools.ts` reuses `normalizeMemoryText` and `tokenizeMemoryText` from `importRules.ts`.
* **`display_summary` behavior (`worker/src/agent.ts`):** When `actions.length && !mcpActions.length && parsed.status === "ok"`, `memorySummary()` (`"Memory saved"` / `"Note saved"`) is returned even when `parsed.answer` is non-empty, so watch confirmations remain truthful when a save accompanies an answer (no Wear OS change required).

### 9.2 Shared Structured Extraction & Background Job
* **Shared helper (`worker/src/assistant-memory/extract.ts`):** `import.ts` and `background.ts` share `EXTRACTION_RESPONSE_SCHEMA`, tag-escaping `wrapUntrustedTag` (supporting `extraTagsToEscape` for cross-tag spoofing protection across opening, closing, whitespace, attribute, and self-closing variants), `parseExtractionPayload` (filtering `thought: true` parts, strict JSON schema, tightened `finishReason === "STOP"` check, key/count/length validation, and optional `usageMetadata.promptTokenCount`), and `requestStructuredMemoryExtraction` (`temperature: 0`, `AbortSignal.timeout`, and body-read timeout/abort mapping to `MemoryImportError('upstream_error', 502)` with original `cause`). `import.ts` preserves existing import limits (`MAX_IMPORT_CANDIDATES = 20`, `MAX_IMPORT_CANDIDATE_LENGTH = 2000`) and error mapping.
* **Trigger rules (`worker/src/index.ts`):** A `memory.extract` intent is committed with capture finalization and published after commit when all of the following hold:
  1. `!threadDeleted` (skips captures whose conversation was deleted mid-flight)
  2. `result.status === "ok"`
  3. `result.failure === undefined` (note: integration tool errors surfaced solely as `mcpActions[].isError` without `result.failure` are not excluded)
  4. `result.transcript.trim().length > 0`
  5. `!result.actions.some((action) => action.domain === "assistant-memory")` (avoids resurrecting an explicit `forget` or racing an explicit `remember`/update; note: non-mutating/no-op `remember`/`forget` calls emit no `action`)
  * Replay, approval pauses and missing conversation context skip extraction.
* **Extraction rules, safety, and indexing (`worker/src/assistant-memory/background.ts`):**
  * **Bounds & framing:** `12_000` ms timeout, `maxCandidates = 5`, `maxCandidateLength = 500`, `maxOutputTokens = 1024`. Wraps only the current capture's `result.transcript` (never prior conversation `context`) in `<untrusted_transcript>` tags and passes existing `coreProfile` in `<untrusted_core_profile>` so already-known core facts are skipped, passing `extraTagsToEscape` in both directions to neutralize cross-tag spoofing. Prompt instructs omission of one-off plans, transient states, hypotheticals, questions without stated facts, and all secrets/passwords/API keys/tokens/credentials.
  * **Core default & deduplication:** Forces `core: false` on every extracted candidate so implicit extraction never crowds the ~500-token core profile. Dispatches sequentially via `dispatchAssistantMemory(..., "bg-memory-${index}", "remember", { content, core: false }, { source: "auto" })`, relying on D1 idempotency (`changed: false` for exact duplicates, `ambiguous_target` without overwriting for similar/semantic matches).
  * **Idempotency & deletion safety:** A fenced outbox claim and checkpoint support retries. Candidate writes use deterministic replay keys and verify the active extraction claim and capture deletion state.
  * **Error isolation, token accounting & indexing:** Extraction checkpoints retain candidates and prompt token usage. The consumer dispatches candidate mutations with the existing provenance and replay rules, publishing durable index intents after commit. Retry deadlines and terminal outcomes are recorded in D1.

### 9.3 Source Provenance (`0014_assistant_memory_source.sql`)
* **Schema:** Adds nullable `source TEXT CHECK (source IN ('manual', 'import', 'explicit', 'auto'))` to `assistant_memories`. Pre-migration rows remain `NULL` rather than being mislabeled.
* **Write paths:** Dashboard `POST /setup/memory/new` sets `"manual"`; import confirm sets `"import"` on newly inserted rows (preserving existing `source` on replaced rows); main-loop `remember` defaults to `"explicit"` (internal parameter, **not** exposed in the Gemini tool schema); background extraction sets `"auto"`. Edits and pin/unpin updates preserve the existing row's `source`.
* **UI & isolation:** `/setup/memory` cards and detail metadata render escaped provenance badges (`Auto`, `Explicit`, `Imported`, `Manual`) and omit the badge when `source` is `NULL`. `source` is excluded from Core profile prompt injection and Wear OS payloads.

Live Gemini/Vectorize checks, deployed Cloudflare Queue verification, and deployed dashboard desktop/mobile visual checks (including provenance badges) remain separate manual checks (see [Section 7.5](#75-pending-manual-live-checks)).

### Memory notification deployment and privacy

Memory notifications are opt-in per paired watch. Background extraction groups newly created automatic memories into one durable event per capture, and delivery uses an opaque event identifier and registration generation. Notification data and lock-screen previews contain no memory facts; the authenticated watch retrieves current content for review and uses a versioned forget operation. A provider acceptance is not proof of display, and duplicate delivery is possible across a send/checkpoint crash; the watch deduplicates using the event identity.

Firebase project registration, Wear OS build values, Worker credentials, queue and migration ordering, disabled-mode behavior, rollback, and a physical-watch verification checklist are documented in [FCM setup](fcm-setup.md).

---

## 10. Wave 22: Streaming Capture Responses (SSE)

Foreground watch captures request live progress updates and incremental answer delivery over Server-Sent Events (SSE) on `POST /v1/capture`, while background `UploadCaptureWorker` retries and legacy clients continue using the exact existing atomic JSON contract. All automated verification for Wave 22 uses mocked Gemini SSE, mocked MCP HTTP, and local D1/JUnit suites with zero live provider calls.

### 10.1 `POST /v1/capture` SSE Event Protocol

* **Content negotiation (`wantsEventStream` in `worker/src/capture-routes.ts`):** When the `Accept` header explicitly includes `text/event-stream` with positive quality (`0 < q <= 1`, defaulting to `1`), the Worker enters SSE mode. Wildcards alone (such as `*/*`), missing `Accept`, `q=0`, or duplicate/invalid `q` parameters remain on the atomic JSON path.
* **Response headers:** SSE responses return HTTP `200` with:
  * `Content-Type: text/event-stream; charset=utf-8`
  * `Cache-Control: no-cache, no-transform`
  * `X-Accel-Buffering: no`
* **Pre-stream failures:** Auth and request-validation failures (`400`, `401`, `404`, `413`, invalid approval headers, deleted conversation, missing follow-up context) and active-capture conflicts return normal HTTP JSON responses *before* opening the SSE stream.
* **Framing (`formatSseEvent` in `worker/src/utils/http.ts`):** Each frame is UTF-8 encoded as:
  ```text
  event: <type>
  data: <single JSON object>

  ```
* **Event types (`CaptureStreamEvent` in `worker/src/types/capture.ts`):**

  | Event | Payload | Semantics |
  | :--- | :--- | :--- |
  | `stage` | `{ stage: "analyzing" \| "loading_tools" \| "running_tool" \| "generating", label: string }` | Sanitized Layer 1 progress label (deduplicated for consecutive identical stage/label pairs). |
  | `transcript` | `{ text: string }` | Provisional spoken utterance, emitted at most once per stream (early on Turn 0 tool call when usable, or from final JSON otherwise). |
  | `answer_delta` | `{ text: string }` | Incremental unescaped answer text; append verbatim including whitespace. |
  | `result` | Full `CaptureResponse` | Terminal success event. `result.transcript` is authoritative. |
  | `approval_required` | Partial `CaptureResponse` fields + `{ error: "approval_required", display_summary, approval }` | Terminal approval event matching the HTTP `409` JSON approval payload. |
  | `error` | `{ status: number, body: ApiErrorResponse \| CaptureResponse }` | Terminal error event carrying the equivalent HTTP status and full JSON error body (preserving partial writes, `confirmed_action_count`, `outcome`, unknown outcomes, and `connection_id` / `connection_name` / `tool_name`). |

* **Terminal semantics & replay:** Each connected stream that completes emits **exactly one** terminal event (`result`, `approval_required`, or `error`). Completed idempotent replays (`priorResponse`, `existingState.response_json`, or `saved.response_json`) return a single terminal SSE frame with zero synthetic `stage`, `transcript`, or `answer_delta` events.
* **JSON compatibility:** `Accept: application/json` (used by `UploadCaptureWorker` and legacy clients) continues calling non-streaming `:generateContent` and returns standard HTTP `200`/`201`/`4xx`/`5xx` JSON bodies unchanged.
* **Backpressure & stalled-writer bounds:** The stream uses a `TransformStream` capped at `32` buffered events, `32` pending writes, `256 KiB` pending bytes, and a `5_000 ms` per-write timeout. Exceeding bounds or hitting client abort detaches the writer silently without interrupting agent execution, persistence, or lease release.

### 10.2 Best-Effort Initial `transcript` Injection & Reconciliation

* **When enabled:** On Turn 0 only of a live (non-journaled) SSE **audio** capture (`isInitialLiveAudioTurn` in `worker/src/agent.ts`), declarations sent to Gemini (`load_tools`, native Note/Memory tools, and any exposed MCP tools) are cloned with an added required string parameter `transcript` instructing Gemini to include the full spoken utterance in its original language.
* **Collision skipping & scope:** Any built-in declaration whose `parameters.properties` already defines `transcript`, or any MCP `parametersJsonSchema` declaration whose root is not `type: "object"`, defines `transcript`, specifies non-string/invalid `required`, or uses constraining root keywords (`oneOf`/`anyOf`/`allOf`/`$ref`/`maxProperties`/`not`/`if`/`then`/`else`/`dependentRequired`/`dependentSchemas`/`dependencies`/`propertyNames`/`unevaluatedProperties`), is skipped untouched to preserve its real schema contract. Later turns, journaled replays, and JSON-mode requests are never augmented. No separate transcription/STT Gemini call is made.
* **Validation, stripping & privacy:** Before tool validation, approval, journaling, argument hashing, logging, or dispatch, `stripInjectedTranscript()` removes only the injected `transcript` key from augmented calls while preserving call IDs and thought signatures. Only a nonblank string within `16_384` chars (`MAX_EARLY_TRANSCRIPT_CHARS`) is accepted; missing, blank, malformed, or oversized values do not invalidate the tool call.
* **Single-emit & authoritative reconciliation:** At most one `transcript` event is emitted per stream. When usable on Turn 0, it is emitted *before* `loading_tools`, `running_tool`, or dispatch. Otherwise (direct answer, or invalid/missing injected metadata), it falls back to the final JSON `"transcript"` field. The terminal `result.transcript` (persisted in D1 history) is always authoritative even when it differs from the earlier provisional transcript.
* **Redaction:** `stage` labels and console logs never include API keys, OAuth tokens, raw tool arguments, tool outputs, transcripts, or memory contents. Connection display names in stage labels are sanitized and capped at `40` chars.

### 10.3 Live vs Buffered `answer_delta` Eligibility

* Gemini SSE calls use `streamGeminiGenerateContent()` (`:streamGenerateContent?alt=sse`, `worker/src/utils/http.ts`) with bounded frame/stream sizes (`512 KiB` / `2 MiB`) and merge chunks into the standard `GeminiGenerateResponse` (including `usageMetadata.promptTokenCount`, `finishReason`, and function-call parts).
* `createStreamingJsonExtractor()` (`worker/src/utils/streamingJson.ts`) incrementally extracts `"transcript"` and unescaped `"answer"` chunks across arbitrary chunk splits (escapes, `\uXXXX`, UTF-16 surrogate pairs). It stops producing candidates without throwing on unexpected key ordering, markdown fences/prose before JSON, malformed JSON, or buffer overflow, leaving validation to `parseModelJson`.
* **Current behavior (important):** Today, `MEMORY_TOOLS` and `ASSISTANT_MEMORY_TOOLS` remain declared on every turn, so `tools.length` is always non-zero and `canStreamFinalJson` is `false` on every current capture turn. Consequently, **`answer_delta` events are buffered** (up to `65_536` chars) until the complete turn passes tool-call, retry, and `parseModelJson` checks, then flushed in order immediately before `result`. No extra model call is added solely for streaming; `stage` events and the early injected `transcript` stream live before tool execution.
* Late function calls, rejected discovery and invalid JSON discard buffered text before it reaches the watch.

### 10.4 Disconnect Safety, `waitUntil` Limit & Lease Recovery

* **Detached execution:** After opening an SSE stream, `capture-routes.ts` runs `runCaptureAgent`, D1 persistence, outbox publication, and lease release inside a single promise passed to `c.executionCtx.waitUntil(...)`. `inFlight.delete(lockKey)` executes in `finally` after the entire work promise settles (not when the HTTP writer closes early).
* **30-second `waitUntil` vs 45-second budget & 60-second lease:** [Cloudflare limits HTTP `waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/) to **30 seconds** after client disconnect, which is shorter than `AGENT_TIME_BUDGET_MS` (`45_000 ms`) and `CAPTURE_LEASE_MS` (`60_000 ms`). Post-disconnect completion and `finally` cleanup are therefore **best-effort**, not guaranteed.
* **Recovery after interruption:** When a disconnected client retries with the same `client_capture_id` and request fingerprint:
  1. Completed responses in `conversation_turns` or `capture_state` replay first (single terminal SSE event).
  2. Active unexpired leases return conflict (`409 capture_in_progress` for SSE; `502 upstream_error` for JSON).
  3. After the 60-second lease expires, `claimCaptureState()` atomically reclaims the row. Journaled `capture_journal_steps` and `mcp_execution_invocations` prevent duplicate writes and preserve `write_outcome_unknown` safeguards.
  4. `releaseCaptureLease()` and conditional updates require matching `lease_token`, so a stale owner cannot overwrite or clear a newer claim.
* Captures without a saved history turn use the ordinary capture response and status for retries. A deleted thread stays deleted.

### 10.5 `409 capture_in_progress` (SSE) vs `502 upstream_error` (JSON)

Both isolate-local `inFlight` contention and cross-isolate D1 `!claimed` active-lease contention return the same mode-specific conflict response before opening a stream:

| Request mode | HTTP status | JSON body | Watch client handling |
| :--- | :--- | :--- | :--- |
| SSE (`Accept: text/event-stream`) | `409` | `{"error":"capture_in_progress","display_summary":"Still working..."}` | `RetryableError("Still working...")`, preserves queued retry |
| JSON (`Accept: application/json`, default, `UploadCaptureWorker`) | `502` | `{"error":"upstream_error","display_summary":"Upstream error"}` | Retryable upstream error (unchanged legacy/background behavior) |

### 10.6 Opt-In Physical Watch Verification Checklist

> **Not yet verified.** The items below require a deployed Worker, real Gemini/MCP credentials, and a physical Wear OS watch. Record device model, OS/app version, Worker version, and observed outcome without personal transcripts or secrets.

- [ ] **Live stage progression:** Trigger a multi-step audio request on the watch (e.g., Google Calendar lookup + answer) and confirm `Thinking...` → `Loading Google Calendar...` → `Checking Google Calendar...` → answer transition smoothly on the round display.
- [ ] **Early provisional transcript & final correction:** Confirm the spoken transcript appears while the tool call is still running, remains visible across stage updates into `StreamingAnswer`, and updates to the authoritative final transcript when `result` arrives.
- [ ] Verify a direct answer without tools and a web lookup via MCP. Check that tool progress and the final transcript appear without partial tool payloads.
- [ ] **Approval mid-flow:** Trigger an `Ask` or server-elicitation write; verify transition straight to `ApprovalRequired`, and test both `Allow once` and `Deny`.
- [ ] **Disconnect & background recovery:** Start a streaming capture, drop Wi-Fi/Bluetooth mid-flight, confirm the watch queues the capture (`QueuedOffline` / `"Still working…"`), reconnect, and verify `UploadCaptureWorker` (`Accept: application/json`) reconciles the saved result or approval prompt without duplicate writes.
- [ ] **Cancel & stale callback safety:** Cancel or start a new capture mid-stream and confirm no stale `stage`, `transcript`, or `answer_delta` events overwrite the active UI.
- [ ] **Long answer readability & scrolling:** Verify rotary and touch scrolling, pulsing indicator visibility, and smooth transition from `StreamingAnswer` to `Answer`.

---

## 11. Wave 23: Stop a Streaming Response

One tap stops an active foreground capture. The watch immediately freezes incoming SSE updates and persists a durable stop intent; the Worker records Stop durably in D1 (`0019_capture_stop.sql`), aborts in-flight Gemini reads where possible, rejects new tool calls after Stop commits, lets already-dispatched writes settle without retries or another model turn, and reports the actual outcome separately alongside `"You stopped this response."`.

### 11.1 `POST /v1/capture/stop` Contract

* **Authentication & request:** Authenticated with existing device credentials (`Authorization: Bearer <token>`). Accepts `Content-Type: application/json` (max `4_096` bytes) with `{ "client_capture_id": "<UUID>" }`, scoped strictly to the authenticated `userId`.
* **Responses:**
  | Status | Body | Semantics |
  | :--- | :--- | :--- |
  | `202` | `{ "status": "stopping", "client_capture_id": "<UUID>" }` | Stop is durably recorded and finalization is still pending (e.g., active unexpired lease or in-flight write settling). |
  | `200` | Full `CaptureResponse` (`outcome: "stopped"`, or original completed capture outcome) | Settled authoritative outcome. If a capture completed before Stop was recorded, the completed outcome wins unchanged. |
  | `404` | `{ "error": "context_not_found", "display_summary": "Conversation unavailable" }` | Capture belongs to a deleted conversation or its parent conversation was deleted with no committed side effects. |
  | `400` | `{ "error": "invalid_request", "display_summary": "Invalid request" }` | Invalid content type, body size/JSON, or non-UUID `client_capture_id`. |
  | `401` | `{ "error": "unauthorized", ... }` | Missing or invalid device Bearer token. |
* **Idempotency & replay:** Repeated `POST /v1/capture/stop` requests are safe and return the authoritative settled outcome without uploading audio. Stop before upload inserts a durable tombstone so later `POST /v1/capture` (SSE or JSON) returns `outcome: "stopped"` without invoking Gemini or any tool and without cluttering history.

### 11.2 Server Cutoff & Durable Serialization

* **Schema (`worker/migrations/0019_capture_stop.sql`):** After migration 0021, three nullable stop fields remain in `capture_state`:
  * `stop_requested_at TEXT`
  * `previous_client_capture_id TEXT`
  * `stopped_transcript TEXT`
* **Atomic stop tombstone & completion-first race (`requestCaptureStop` in `worker/src/db.ts`):** Inserts an early-stop tombstone (when no row exists yet) or sets `stop_requested_at = COALESCE(stop_requested_at, now)` on an unsettled row in a single batch. Guards exclude rows with `response_json IS NOT NULL`, active history turns, and `deleted_conversation_captures`, so a completed capture always wins over a late Stop.
* **Work admission & lease guards:** `admitCaptureWork()` performs a primary-pinned D1 check (`lease_token = ? AND stop_requested_at IS NULL AND response_json IS NULL`) before every Gemini request, correction, retry, discovery call, and individual tool dispatch (native Note, Assistant Memory, and MCP), again after awaits and immediately before external dispatch. `saveHistoryTurn()` and `saveCaptureResponse()` enforce the same `lease_token` and `stop_requested_at IS NULL` conditions when `requireNotStopped: true`.
* **In-flight cancellation & batch cutoff:** When Stop is recorded in the same isolate, `inFlightControllers` aborts the capture's `AbortController` with `CaptureStoppedError`, cancelling the active Gemini SSE reader immediately and suppressing late deltas/tool calls/approval prompts. Across isolates, the configured CAPTURE_COORDINATOR Durable Object serializes Stop and outbound requests by user and capture ID. It checks D1 and starts each Gemini, embedding, MCP or OAuth request before releasing the mutex. Stop can commit while a provider response is pending. The deployment requires the binding and its Wrangler migration. Unbound test environments use direct dispatch. Pending approvals are invalidated via `invalidatePendingApprovalsForCapture()`.
* **Already-dispatched writes & approval resubmission:** A write that already passed pre-dispatch admission is allowed to settle without a second Gemini turn or automatic retry. Confirmed outcomes (`confirmed_action_count`, `mcp_actions`, `actions`) or uncertain outcomes (`write_outcome_unknown`) are preserved. If Stop wins during an `X-Approval-Id` / `X-Approval-Decision: allow_once` resubmission (e.g., before remote MCP dispatch completes), the pending approval is cancelled with error code `approval_invalidated`, zero remote MCP calls execute, and subsequent retries return `outcome: "stopped"`.
* **Expired-lease recovery (`claimStopFinalizationLease`):** Once any previous lease is absent or expired (`CAPTURE_LEASE_MS = 60_000 ms`), `POST /v1/capture/stop` or a subsequent `POST /v1/capture` atomically claims a stop finalization lease and settles the capture directly from D1.

### 11.3 Watch Pending State & Offline Reconciliation (`WEAR-023`)

* **Room v5 (`wear-app/src/main/java/com/wearosharness/data/AppDatabase.kt`):** Adds `CaptureSyncStatus.STOP_PENDING` and migrates `pending_captures` from `v4` to `v5` with nullable `transcript TEXT` so early provisional transcripts survive offline restarts.
* **UI states & Figma references:** Adds a one-tap Stop control to `Uploading` and `StreamingAnswer` throughout foreground SSE capture, including approval resubmission, while keeping Back as navigation. Design references: [Stop during streaming (`65:148`)](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=65-148), [Stop sheet/pending (`71:129`)](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=71-129), [Stop pending (`71:134`)](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=71-134), [Stopped (`71:140`)](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=71-140), [No transcript (`71:145`)](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=71-145), [Confirmed action (`71:150`)](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=71-150), and [History (`71:156`)](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=71-156).
* **Immediate freeze & reconciliation loop:** Tapping Stop immediately freezes late SSE events and transitions `Stopping…` → `Stop pending` (on connection loss or exhausted `202` polls) → `Stopped` (or the completed result if it won the race). The stop intent is persisted locally before retrying; on reconnect or process restart, `CaptureQueueManager` retries **only** `POST /v1/capture/stop` while suppressing queued audio uploads and approval retries for that `clientCaptureId`.
* **Account isolation & callback safety:** `STOP_PENDING` rows remain scoped to the original `ownerUserId` across relink. Duplicate taps, stale callbacks, and newer captures cannot clobber the active screen or trigger cross-account requests.

### 11.4 Stopped Turn & History Semantics

* **Canonical stopped response:** Persists a single terminal `outcome: "stopped"` with `display_summary: "You stopped this response."` (and `undo_available: "unavailable"`), returned via SSE `result` (or SSE `error` with `status: 409` and full `CaptureResponse` in `data.body` when paired with `error: "write_outcome_unknown"`), JSON replay, and `POST /v1/capture/stop` reconciliation.
* **Transcript & unfinished answer handling:** Preserves the best available transcript (including the early Turn 0 tool-call transcript persisted to `stopped_transcript`). If none arrived, the web history omits the user bubble, uses `"Stopped response"` as the conversation title, and displays `"You stopped this response."` alone. Unfinished `answer` text is discarded (`answer` omitted from API response and forced to `null` by `historyTurn()`). No transcription call is ever made after Stop.
* **Interrupted finalization recovery:** `reconcileStoppedCaptureEffects()` reconstructs completed MCP invocations, native Note mutations, Assistant Memory mutations, and `claimed`/`unknown_outcome` failures purely from durable D1 tables (`mcp_execution_invocations`, `memory_mutation_replay`, `assistant_memory_mutation_replay`) without invoking Gemini or repeating any tool call.
* **Both history views:** Watch JSON (`GET /v1/conversations/:conversation_id`) and web HTML (`GET /setup/history/:conversation_id`) display `"You stopped this response."` separately alongside confirmed actions, action counts (`"1 action completed before stop"`), and any `write_outcome_unknown` alert warning (`role="alert"`, `"Outcome unknown; check the integration before retrying"`).
* **Context & background side effects:** Follow-up turns (`previous_client_capture_id`) exclude unfinished answer text and `"You stopped this response."` from Gemini prompt context, keeping only any non-empty question and recorded actions/integrations. Background memory extraction (`extract: false`) and push notifications (`memory.notify`) are skipped for stopped turns. Original conversation threads are preserved, and thread deletion is respected.

### 11.5 Automated Verification vs Manual Checks

#### Automated Verification (Mocked)
* Worker unit & integration suites: `worker/test/capture-stop.test.ts` (`WKR-070`), `worker/test/capture-stop-agent.test.ts` (`WKR-071`), `worker/test/capture-stop-history.test.ts` (`WKR-072`), and `worker/test/e2e/migrationRollout.e2e.test.ts` (`0019` rollout).
* Worker full E2E suite: `worker/test/e2e/stopCapture.e2e.test.ts` (`WKR-073`) covering Stop before upload, Stop during Gemini SSE generation, Stop between calls in a multi-tool batch, Stop during confirmed and uncertain (`write_outcome_unknown`) writes, Stop during approval resubmission (expired-token OAuth refresh race), disconnect + expired-lease recovery, completion-first race, follow-up context exclusion, deleted conversations, and both history views (JSON and HTML).
* Wear OS unit tests: `wear-app/src/test/java/com/wearosharness/StopCaptureFlowTest.kt`, `WorkerApiClientStreamingTest.kt`, and `HistoryAnswerMapperTest.kt` (`WEAR-023`).

#### Unverified / Opt-In Round-Watch Prototype & Physical Watch Checklist
> **Not yet verified.** These checks require the round-watch prototype / emulator and a physical Wear OS watch against a deployed Worker with real Gemini/MCP credentials.

- [ ] **Round-watch prototype visual check:** Compare live renders of `Uploading` / `StreamingAnswer` Stop control (`65:148`), `Stop pending` (`71:134`), `Stopped` (`71:140`), no-transcript (`71:145`), confirmed action (`71:150`), and history (`71:156`) on a 240 × 240 round watch viewport and smaller/larger font scales.
- [ ] **Online Stop latency:** Start a live streaming response on a physical watch, tap Stop mid-generation, and confirm immediate UI freeze, `"Stopping…"` feedback, and settlement to `"You stopped this response."` without leftover partial answer text.
- [ ] **Offline Stop & restart reconciliation:** Tap Stop while Wi-Fi/Bluetooth is disconnected, confirm `"Stop pending"` persists across app kill/relaunch, reconnect, and verify only `POST /v1/capture/stop` runs with no duplicate audio upload or approval retry.
- [ ] **In-flight write & completion-first race:** Trigger Stop during a real MCP write and confirm the watch displays the settled actual outcome (or `write_outcome_unknown` warning) separately alongside `"You stopped this response."`, or displays the completed answer if it won first.

## 12. Wave 24 — Reading answers on Wear OS

Use local fixtures for each check. Record the device, viewport in dp, font scale and input method for each run. Run the checklist separately on the round emulator and the physical watch.

- [x] **Emulator (`Wear_OS_Large_Round`, Android 17, 240×240 dp / 480×480 px @ 320 dpi, font scale 1.0, touch + rotary):** Verified opening answer (`01_calendar_opening_240dp`: exact 2-line question, 3-line answer with `letterSpacing = 0.sp`, `maxScroll = 0`, no indicator), blank question + short reply (`02_short_reply_240dp`), live streaming 5 lines + pulsing dot at `(156, 34)` (`03_streaming_live_240dp`), and saved thread with both badges + stopped summary + action summary + unknown outcome (`07_history_badges_mixed_240dp`).
- [x] **Emulator (192×192 dp, font scale 1.4, touch):** Verified `BoxWithConstraints` scaling with zero Back/Reply overlap (`08_large_font_192dp`), reaching bottom `maxValue`, live stream drag-back canceling auto-follow, delta + corrected transcript anchoring within 1 px, and capture replacement resetting scroll/auto-follow.
- [x] **Emulator (`mainClock` controlled):** Verified coffee rest (`04_coffee_rest_240dp`), text-only scrolling (`05_coffee_text_only_240dp`: exact 7 complete lines, controls disabled/hidden), restored controls (`06_coffee_restored_240dp`: middle 5 lines, ≤ 1 px anchor drift mid-fade and restored), renewed scroll resetting the 500 ms timer, first tap consuming and restoring controls, and second tap triggering Reply. Single labeled `"Back"` accessibility target verified (48 dp hit target wrapping 44 dp circle).
- [ ] **Physical watch:** Verify hardware round bezel, crown/rotary haptics, TalkBack focus traversal, system Back while hidden, reduced motion (`ANIMATOR_DURATION_SCALE = 0`), and live streaming-to-completion transition on device.

## Wave 26 rollout

Web lookup uses ordinary MCP discovery, tool permissions, progress, journals and approvals. Configure a remote server in Integrations and grant only needed tools. No connection is required for general questions. Treat results as untrusted data and keep relevant links with answers. Check the provider’s usage and retention rules before enabling a tool.

Migration 0021 strips native search fields from saved responses. Existing conversation history remains available. For a formerly guarded capture without a usable live history response, the migration retains a durable HTTP 409 receipt (`capture_retired`) with recorded actions and discards the old answer. An interrupted Stop stays protected for normal reconciliation. These records prevent stale clients from repeating a write after the previous expiry. A retired response requires checking the destination before issuing a new request.

1. Stage matching Worker and watch builds. Back up D1, pause new captures, drain active work and resolve outstanding approvals or uncertain writes against the external service. Record a final consistent backup before migration.
2. Apply migrations through 0021. Verify counts, foreign keys and replay protection for existing capture IDs. Keep older binaries offline after the schema change.
3. Deploy the matching Worker, remove the retired `GEMINI_SEARCH_ENABLED` variable from Cloudflare and update the watch. Test a direct question without integrations, an MCP lookup and a controlled approved action. Retry the capture ID and verify only one write before reopening traffic.
4. If checks fail, keep traffic paused. Reconcile external effects from smoke tests before restoring the backup with the matching previous Worker and watch. Do not replay external writes from a restored queue without checking their outcomes.

## Wave 29 — Encrypted MCP Integrations (`0022`)

Wave 29 (`WKR-096`–`WKR-100`) encrypts MCP integration data at rest using the existing `INTEGRATION_ENCRYPTION_KEY` / `INTEGRATION_ENCRYPTION_KEYS` keyring. Production cutover completed on `2026-12-28` and the one-time migration scripts were removed; the Worker reads and writes only the `*_v2` tables.

### Schema & Plaintext Exception Allowlist (`worker/migrations/0022_mcp_encrypted_schema.sql`)

| Table | Plaintext columns (exceptions) | Encrypted column & contents |
| :--- | :--- | :--- |
| `oauth_profiles_v2` | `id`, `user_id`, `credentials_key_version`, `created_at`, `updated_at` | `credentials_ciphertext` (name, issuer, client ID, masked client ID, optional client secret, `hasClientSecret`) |
| `mcp_connections_v2` | `id`, `user_id`, `auth_mode`, `status`, `enabled`, `oauth_profile_id`, `active_grant_id`, `catalog_revision`, `catalog_fetched_at`, `metadata_key_version`, `created_at`, `updated_at` | `metadata_ciphertext` (name, `endpointUrl`, `endpointHost`, issuer, auth/token/registration URLs, scopes, custom header name, protocol version, `lastError`) |
| `mcp_connection_secrets_v2` | `grant_id`, `connection_id`, `user_id`, `kind`, `key_version`, `expires_at`, `revoked_at`, `created_at`, `updated_at` | `ciphertext` (token + header or OAuth access/refresh tokens, issuer, scope, client credentials/mode, endpoints, resource) |
| `mcp_oauth_transactions_v2` | `id`, `user_id`, `session_id`, `connection_id`, `state_hash`, `key_version`, `expires_at`, `consumed_at`, `created_at` | `pkce_ciphertext` (code verifier, issuer, redirect URI, scopes, client/profile fields, endpoints, resource, discovery state) |
| `mcp_connection_tools_v2` | `tool_id`, `user_id`, `connection_id`, `material_hash`, `catalog_revision`, `permission`, `present_in_catalog`, `key_version`, `updated_at` | `tool_ciphertext` (remote `toolName`, title, description, input schema, annotations) |
| `mcp_execution_invocations_v2` | `invocation_id`, `user_id`, `client_capture_id`, `step_key`, `connection_id`, `grant_id`, `catalog_revision`, `tool_id`, `material_hash`, `is_read_only`, `local_approved`, `approval_id`, `status`, `key_version`, `created_at`, `updated_at` | `payload_ciphertext` (`connectionName`, `toolName`, `argumentsJson`, `elicitationJson`, `resultJson`, `errorCode`, `errorMessage`) |
| `mcp_invocation_approvals_v2` | `user_id`, `client_capture_id`, `approval_id`, `invocation_id`, `created_at` | None — opaque IDs, scoping keys, and timestamps only |
| `mcp_grant_rotations_v2` | `user_id`, `connection_id`, `old_grant_id`, `new_grant_id`, `created_at` | None — opaque IDs, scoping keys, and timestamps only |

The singleton operational table `mcp_encryption_migration_state` (`id`, `status`, `run_id`, `schema_version`, `table_cursors_json`, `source_counts_json`, `target_counts_json`, `last_error`, `started_at`, `updated_at`, `completed_at`) tracks migration progress and completion with sanitized error summaries only.

### Envelope, AAD Format & Opaque `tool_id`

* **Envelope (`worker/src/integrations/crypto.ts`):** `{ v: 2, iv, ct }` encrypted with AES-256-GCM. Decryption checks the envelope version, key version, AAD, and strict payload schema validators, failing closed on any mismatch or tampering.
* **AAD (`wearos-mcp-v2`):** UTF-8 JSON array bound to key version, table name, user ID, and record identity:
  * `oauth_profiles_v2`: `["wearos-mcp-v2", keyVersion, "oauth_profiles_v2", userId, profileId]`
  * `mcp_connections_v2`: `["wearos-mcp-v2", keyVersion, "mcp_connections_v2", userId, connectionId]`
  * `mcp_connection_secrets_v2`: `["wearos-mcp-v2", keyVersion, "mcp_connection_secrets_v2", userId, connectionId, grantId]`
  * `mcp_oauth_transactions_v2`: `["wearos-mcp-v2", keyVersion, "mcp_oauth_transactions_v2", userId, connectionId, transactionId]`
  * `mcp_connection_tools_v2`: `["wearos-mcp-v2", keyVersion, "mcp_connection_tools_v2", userId, connectionId, toolId]`
  * `mcp_execution_invocations_v2`: `["wearos-mcp-v2", keyVersion, "mcp_execution_invocations_v2", userId, invocationId]`
* **Opaque `tool_id`:** Remote tool names are removed from primary keys and indexes. Each tool row receives a server-generated opaque ID (`tol_<uuid>` via `createOpaqueToolId()`) with `PRIMARY KEY (user_id, connection_id, tool_id)` and `UNIQUE (tool_id)`. Refresh and key-rotation updates preserve existing `tool_id` values (and therefore permissions and invocation links) without duplicating tools per connection.

### Secret Endpoint Policy

* Full MCP endpoint URLs are treated as secrets: encrypted at rest in `mcp_connections_v2.metadata_ciphertext` and omitted from HTML forms, hidden inputs, logs, API errors, and model context.
* `endpointHost` (derived from `url.host`) remains visible in the dashboard UI (saved-endpoint indicator) and model tool summaries.
* Leaving the endpoint field blank on edit retains the saved URL and active grant; supplying a replacement URL validates it, invalidates the saved grant, and clears the tool catalog.
* OAuth discovery strips query/hash secrets, and redirects/error messages scrub endpoint URLs.
* **Caveat (RFC 9728 / RFC 8707):** For OAuth-enabled MCP servers using RFC 9728 path-based discovery or RFC 8707 `resource` identifiers, avoid placing secrets in the URL path segment because the path may be sent on same-origin `.well-known` discovery requests or as `resource` to the authorization server.
