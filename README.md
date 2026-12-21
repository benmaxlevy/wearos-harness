# wearos-harness

Voice-to-AI capture assistant for Wear OS powered by user-managed remote HTTPS **MCP integrations** (including Google Tasks and Google Calendar via pure dynamic MCP), backed by a Cloudflare Worker (`worker/`) and a standalone Jetpack Compose Wear OS app (`wear-app/`).

- Architecture, API contracts & runbook: [`docs/design-doc.md`](docs/design-doc.md)
- Wave 11 MCP platform plan & spike findings: [`docs/custom-mcp-plan.md`](docs/custom-mcp-plan.md)
- Implementation backlog & status: [`docs/tickets.md`](docs/tickets.md)
- Agent workflow & engineering standards: [`docs/agent-workflow.md`](docs/agent-workflow.md)

> **Wave 13–18 summary:** The Google Tasks/Calendar adapters, `PIPELINE_KV`, and one-tap Undo (`DELETE /v1/capture/:capture_id`) have been removed. All storage is now in Cloudflare D1 (`0001`–`0013`), all MCP servers run through the generic dynamic tool catalog, and users undo actions conversationally by tapping **Reply** and saying `"undo that"`. Wave 18 renames the personal knowledge library to **Notes** (`/setup/notes`, keeping legacy `/setup/memories` compatible), adds a distinct **Memory** store (`/setup/memory`) with a ~500 estimated-token pinned core profile and native `remember` / `recall` / `forget` tools, and adds reviewable **Memory import** (`/setup/memory/import`). Historical rows remain readable (display-only).

> **Watch settings (WEAR-017/018):** Settings are available below History and from Link watch, with Relink inside Settings. Preferences use SharedPreferences. The Worker endpoint can be overridden at runtime; HTTPS is required except for local development addresses and the existing build default. Endpoint credentials and queued captures remain isolated by normalized endpoint, including the legacy build-default endpoint.

---

## Quick Start Guide

### 1. Configure Secrets and Variables (`worker/`)

1. Copy [`worker/.dev.vars.example`](worker/.dev.vars.example) to `worker/.dev.vars` (never commit `.dev.vars`) and fill in:
   - `GEMINI_API_KEY`: Gemini API key.
   - `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`: Google OAuth 2.0 Web Client used **only for Google OpenID Connect sign-in** (`/setup/signin` → `/setup/callback`). Per-user Google Tasks/Calendar MCP grants are configured separately inside `/setup/integrations`.
   - `ALLOWED_GOOGLE_SUBS`: Comma-separated verified Google `sub` allowlist used when `ENROLLMENT_MODE` is not `"open"` (leave empty for local `"open"` development; set to `"<OWNER_GOOGLE_SUB>"` for a private owner-only deployment).
   - `INTEGRATION_ENCRYPTION_KEY`: Base64/base64url-encoded 32-byte AES-256-GCM key used (as version `v1`) to encrypt saved MCP tokens, OAuth grants, OAuth profiles, and PKCE verifiers in D1.
     - Generate one locally with `openssl rand -base64 32` (or `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`).
     - Optional rotation keyring: `INTEGRATION_ENCRYPTION_KEYS="v1:<old>,v2:<new>"` (the last entry is active for new encryptions while older versions remain readable until re-encrypted). When `[secrets].required` is configured in `worker/wrangler.toml`, `wrangler dev` ignores unlisted `.dev.vars` keys, so temporarily add `INTEGRATION_ENCRYPTION_KEYS` there if testing rotation locally.
2. The `npm run dev` script supplies local variable defaults; [`worker/wrangler.toml`](worker/wrangler.toml) retains them as commented examples. Manage deployed values in **Workers & Pages → wearos-harness → Settings → Variables and Secrets**. `keep_vars = true` preserves dashboard variables on deploy; keep dashboard-managed variables out of the active `[vars]` section:
   - `GEMINI_MODEL = "gemini-3.5-flash-lite"`
   - `GEMINI_SEARCH_ENABLED = "true"` enables experimental Search grounding; isolated grounded search-suggestion rendering still needs verification.
   - `GOOGLE_SIGNIN_REDIRECT_URI = "http://localhost:8787/setup/callback"`
   - `ENROLLMENT_MODE = "open"` in the template; set `ENROLLMENT_MODE = "restricted"` (along with `ALLOWED_GOOGLE_SUBS` as a secret) for a private owner-only deployment.
   - Optional overrides (supported in `worker/src/types/env.ts`, unset by default): `MCP_OAUTH_REDIRECT_URI` (defaults to `<origin>/setup/integrations/oauth/callback`) and `MCP_OAUTH_CLIENT_METADATA_URL` (defaults to `<origin>/oauth/client-metadata.json`).
   - `[secrets].required` lists `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INTEGRATION_ENCRYPTION_KEY`, and `ALLOWED_GOOGLE_SUBS`.
3. In Google Cloud Console for the **sign-in** OAuth client, register `http://localhost:8787/setup/callback` (and `https://<worker-domain>/setup/callback` for production). No deployment-wide Tasks/Calendar scopes are required on this sign-in client.
4. In the dashboard, set the deployed variables and add `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INTEGRATION_ENCRYPTION_KEY`, and `ALLOWED_GOOGLE_SUBS` as secrets (also `INTEGRATION_ENCRYPTION_KEYS` during rotation). Select **Deploy** to apply dashboard changes. From `worker/`, run `npx wrangler deploy` to deploy the code while preserving these values. For local variable overrides, run `npx wrangler dev --var NAME:value` with the desired values; unlisted `.dev.vars` entries are ignored while `[secrets].required` is configured.

### 2. Apply D1 Migrations & Start the Local Worker

```bash
cd worker
npm install
npx wrangler d1 migrations apply wearos-harness --local
npm run dev -- --port 8787
```

This applies migrations `0001_setup_auth.sql` through `0013_assistant_memory_import.sql` in order. Verify readiness with `GET http://localhost:8787/health` (returns `{ "status": "ok" }`).

> Full D1 schema, key rotation, per-user Google MCP OAuth profile registration, and the optional fresh-start reset procedure are documented in [`docs/design-doc.md`](docs/design-doc.md#7-rollout-and-migration).

---

### 3. Open the Android Project in Android Studio

1. Open the **`wear-app/`** directory as a standalone Android Studio project.
2. In **Settings (`Ctrl+Alt+S`) → Build, Execution, Deployment → Build Tools → Gradle**, set **Gradle JDK** to a JDK between **Java 17 and 22** (e.g., **JDK 21** — Gradle 8.9 does not run on Java 25).
3. Copy [`wear-app/local.properties.example`](wear-app/local.properties.example) to `wear-app/local.properties` and include your Android SDK path and `WORKER_BASE_URL` (see Option A or Option B below).
4. Run **File → Sync Project with Gradle Files**.

If upgrading an existing checkout, move your previous root `local.properties` into `wear-app/` to preserve your SDK path and endpoint.

---

### 4. Add a Watch Target (Choose Option A or Option B)

#### Option A: Physical Samsung Galaxy Watch Ultra (Wi-Fi)

1. **Enable Wireless Debugging on the watch:**
   - Open **Settings → About watch → Software information** and tap **Software version** 7 times to unlock **Developer options**.
   - Open **Settings → Developer options** and enable **ADB debugging** and **Wireless debugging** (keep the watch and PC on the same Wi-Fi).
   - Tap **Wireless debugging → Pair new device** to view the IP, pairing port, and pairing code.
2. **Pair and connect to Android Studio:**
   - Use **Device Manager → Physical → Pair using Wi-Fi** in Android Studio, **or** run:
     ```bash
     adb pair <WATCH_IP>:<PAIRING_PORT>
     adb connect <WATCH_IP>:<DEBUG_PORT>
     ```
     *(The debug port on the main **Wireless debugging** screen differs from the pairing port.)*
3. **Configure `WORKER_BASE_URL` for a physical watch:**
   - Set `WORKER_BASE_URL=http://localhost:8787` in `wear-app/local.properties`, re-sync Gradle, and forward port `8787`:
     ```bash
     adb reverse tcp:8787 tcp:8787
     ```
   - *(For untethered use away from ADB, point `WORKER_BASE_URL` to your deployed `https://<worker>.workers.dev` URL.)*

##### Linux CLI Equivalent (`adb` + Port Forwarding + Install/Launch)

If you are running from a Linux terminal (with the local Worker running on port `8787`):

```bash
# 1. Add Android platform-tools to PATH if `adb` is not already available
export PATH="$PATH:${ANDROID_HOME:-$HOME/Android/Sdk}/platform-tools"

# 2. Pair and connect over Wireless Debugging (debug port != pairing port)
adb pair <WATCH_IP>:<PAIRING_PORT>
adb connect <WATCH_IP>:<DEBUG_PORT>
adb devices -l

# 3. Forward watch localhost:8787 -> host localhost:8787 (re-run after reconnect/reboot)
#    (Add `-s <WATCH_IP>:<DEBUG_PORT>` before `reverse`/`install`/`shell` if multiple devices are attached)
adb reverse tcp:8787 tcp:8787
adb reverse --list

# 4. Ensure wear-app/local.properties points at your Linux SDK and localhost Worker
#    sdk.dir=/home/<USER>/Android/Sdk
#    WORKER_BASE_URL=http://localhost:8787

# 5. Build, install, and launch the app (requires JDK 17–22, e.g. JDK 21)
cd wear-app
./gradlew installDebug
adb shell am start -n com.wearosharness/.ui.CaptureActivity
```

- If you already built the APK with `./gradlew assembleDebug`, install it directly from `wear-app/` with:
  ```bash
  adb install -r build/outputs/apk/debug/wear-app-debug.apk
  ```
- Because `adb reverse` tunnels over the ADB connection itself, you do not need to open port `8787` in your Linux firewall (e.g. `ufw`).
- Remove the port forward later with `adb reverse --remove tcp:8787` (or `adb reverse --remove-all`).

#### Option B: Wear OS Emulator in Android Studio

1. Open **Device Manager** → **+** → **Create Virtual Device** → **Wear OS** → **Wear OS Large Round**.
2. Download and select a **Wear OS** system image (for example, **API 34 / Wear OS 5**, x86_64).
3. Set `WORKER_BASE_URL=http://10.0.2.2:8787` in `wear-app/local.properties` (this is also the default in `local.properties.example`).

---

### 5. Sign In, Configure Integrations & Pair the Watch

1. Install and launch `wear-app` on your watch or emulator. On first launch, the watch displays **Link watch** with an **8-character code**.
2. In your **desktop browser**, open **`http://localhost:8787/setup`** *(always use `localhost`, not `10.0.2.2`, so OAuth cookies and redirect URIs match)*:
   - Click **Sign in with Google** (Google OpenID Connect identity only).
   - Enter the 8-character code under **Link watch** and submit. Ordinary informational questions now work immediately with zero integrations configured.
3. Open **Integrations** (`/setup/integrations`) to add remote HTTPS Streamable HTTP MCP servers:
   - **Static token / API key:** Select **Token / API key**, enter `Authorization` (Bearer token) or a validated custom header. Saved values are encrypted and never displayed again.
   - **Generic OAuth (CIMD / DCR / manual / reusable profile):** Select **OAuth 2.0** (or **Auto-detect**). Providers requiring registered client credentials (including **Google Tasks MCP** `https://tasksmcp.googleapis.com/mcp/v1` and **Google Calendar MCP** `https://calendarmcp.googleapis.com/mcp/v1`) can reuse a per-user OAuth profile created at `/setup/integrations/profiles/new` with `<origin>/setup/integrations/oauth/callback` registered in that provider's console.
   - **Tool permissions:** Newly discovered read-only tools (`readOnlyHint: true`) auto-allow (**Allow**); write and unknown tools default to **Ask**. Configure each tool as **Deny** (hidden + rejected), **Ask** (per-invocation watch approval), or **Allow** (executes immediately, still honoring upstream server-side elicitation).
4. Optional fresh-start reset: rollout **never** silently deletes existing data. See [`docs/design-doc.md#74-optional-fresh-start-reset-manual-only`](docs/design-doc.md#74-optional-fresh-start-reset-manual-only) if you deliberately want to wipe a local or staging instance.

---

## Automated Tests

- **Worker (TypeScript + Vitest, mocked `fetch` + local Miniflare D1):**
  ```bash
  cd worker
  npm run typecheck
  npm test
  ```
- **Local D1 migration dry check (isolated persistence directory):**
  ```bash
  cd worker
  npx wrangler d1 migrations apply wearos-harness --local --persist-to /tmp/d1-check
  npx wrangler d1 migrations list wearos-harness --local --persist-to /tmp/d1-check
  rm -rf /tmp/d1-check
  ```
- **Wear OS App (JUnit + MockWebServer):**
  ```bash
  cd wear-app
  ./gradlew testDebugUnitTest assembleDebug
  ```

### Notes and Memory search deployment

Apply all D1 migrations (`0001`–`0013`) before deploying the Worker. Create a Cloudflare Vectorize index named `wearos-harness-memories` with **768 dimensions** and **cosine** distance, and bind it as `MEMORY_VECTORS` in the target Wrangler environment. Both **Notes** (`/setup/notes`, legacy `/setup/memories`) and **Memory** (`/setup/memory`, `/setup/memory/import`) share this binding with distinct hashed namespaces and vector IDs. The Worker uses `GEMINI_API_KEY` for embeddings (and for the single bounded extraction request on Memory import). Deploy the configured minute cron trigger as well: it processes both durable indexing queues (`memory_index_work` and `assistant_memory_index_work`) and retries failures with lease protection (`memory_index_leases`, `assistant_memory_index_leases`). D1 is the source of truth. Keyword (FTS) search remains available in degraded mode while embeddings or Vectorize are unavailable. Create the index from the Worker directory with `npx wrangler vectorize create wearos-harness-memories --dimensions=768 --metric=cosine`. Local development can use keyword-only mode by omitting the Vectorize binding from a local Wrangler configuration; a separate test index is needed to exercise the live semantic provider.

After an index is lost or recreated with the same embedding model, enqueue the current D1 records for rebuilding (first back up D1; choose `--local` or `--remote` deliberately):

```sh
npx wrangler d1 execute wearos-harness --remote --command "INSERT OR IGNORE INTO memory_index_work(user_id,memory_id,version,operation,next_attempt_at) SELECT user_id,memory_id,version,'upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM memories; INSERT OR IGNORE INTO assistant_memory_index_work(user_id,memory_id,version,operation,next_attempt_at) SELECT user_id,memory_id,version,'upsert',strftime('%Y-%m-%dT%H:%M:%fZ','now') FROM assistant_memories"
```

The cron drains this work in batches; inspect `memory_index_work` and `assistant_memory_index_work` for pending attempts and check Worker logs and provider configuration if either does not drain. Periodically prune abandoned or old `assistant_memory_imports` rows once no longer needed. Replacing an embedding model requires a separate compatible index and a planned full reindex before cutover; do not mix vectors from different models. See [`docs/notes-migration.md`](docs/notes-migration.md) for compatibility, rollback capture-drain rules, and operational limits. Local/mock tests do not prove live provider access: separately opt in to test live Gemini generation/embeddings and Vectorize write/query/delete, inspect the deployed dashboard on desktop and mobile, and verify save, recall, edit, delete and reply on a physical Galaxy Watch.
