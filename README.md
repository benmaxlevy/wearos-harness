# wearos-harness

Voice-to-AI capture assistant for Wear OS powered by user-managed remote HTTPS **MCP integrations** (including Google Tasks and Google Calendar via pure dynamic MCP), backed by a Cloudflare Worker (`worker/`) and a standalone Jetpack Compose Wear OS app (`wear-app/`).

- Firebase push setup and live verification: [`docs/fcm-setup.md`](docs/fcm-setup.md)
- Architecture, API contracts & runbook: [`docs/design-doc.md`](docs/design-doc.md)
- Wave 11 MCP platform plan & spike findings: [`docs/custom-mcp-plan.md`](docs/custom-mcp-plan.md)
- Implementation backlog & status: [`docs/tickets.md`](docs/tickets.md)
- Agent workflow & engineering standards: [`docs/agent-workflow.md`](docs/agent-workflow.md)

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
   - `GOOGLE_SIGNIN_REDIRECT_URI = "http://localhost:8787/setup/callback"`
   - `ENROLLMENT_MODE = "open"` in the template; set `ENROLLMENT_MODE = "restricted"` (along with `ALLOWED_GOOGLE_SUBS` as a secret) for a private owner-only deployment.
   - Optional overrides (supported in `worker/src/types/env.ts`, unset by default): `MCP_OAUTH_REDIRECT_URI` (defaults to `<origin>/setup/integrations/oauth/callback`) and `MCP_OAUTH_CLIENT_METADATA_URL` (defaults to `<origin>/oauth/client-metadata.json`).
   - `[secrets].required` lists `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INTEGRATION_ENCRYPTION_KEY`, and `ALLOWED_GOOGLE_SUBS`.
3. In Google Cloud Console for the **sign-in** OAuth client, register `http://localhost:8787/setup/callback` (and `https://<worker-domain>/setup/callback` for production). No deployment-wide Tasks/Calendar scopes are required on this sign-in client.
4. In the dashboard, set the deployed variables and add `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `INTEGRATION_ENCRYPTION_KEY`, and `ALLOWED_GOOGLE_SUBS` as secrets (also `INTEGRATION_ENCRYPTION_KEYS` during rotation). Select **Deploy** to apply dashboard changes. From `worker/`, run `npx wrangler deploy` to deploy the code while preserving these values. For local variable overrides, run `npx wrangler dev --var NAME:value` with the desired values; unlisted `.dev.vars` entries are ignored while `[secrets].required` is configured.

### Optional web search

In **Integrations**, add a trusted HTTPS MCP server that offers web search. Choose the authentication method documented by its operator, discover the catalog and enable only the read tools you need. Keep writes set to **Ask** while testing. Try a current factual question and check the source links, then try a lookup followed by an approved action. The assistant can answer general questions without a search connection. For time-sensitive facts it should explain when verification is unavailable.

**Upgrading an existing deployment?** Follow the [Wave 26 coordinated rollout](docs/design-doc.md#wave-26-rollout) before applying migration 0021. (Wave 29 `0022` cutover is already complete — see [Wave 29 — Encrypted MCP Integrations](#wave-29--encrypted-mcp-integrations).)

### 2. Apply D1 Migrations & Start the Local Worker

```bash
cd worker
npm install
npx wrangler d1 migrations apply wearos-harness --local
npm run dev -- --port 8787
```

This applies migrations `0001_setup_auth.sql` through `0022_mcp_encrypted_schema.sql` in order. Verify readiness with `GET http://localhost:8787/health` (returns `{ "status": "ok" }`). For a fresh local database, see the note under [Wave 29 fresh DB initialization](#fresh-database-initialization).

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
     Debug builds permit cleartext HTTP to any host, including LAN addresses, for local development. Release builds deny all cleartext traffic. The CI-distributed debug APK has the same debug policy; use HTTPS for deployed endpoints.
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

### GitHub Actions

Pull requests run the Worker typecheck, tests, and local D1 migrations, plus the Wear unit tests and debug build. Pushes to `master` run the same checks. Once the CI workflow succeeds, a separate CD workflow publishes the tested APK and applies pending remote D1 migrations and deploys the Worker from the tested commit. Migrations change the production database and are not undone by rolling back Worker code; write migrations that are compatible with the deployed version and have a recovery plan.

To enable deployment, add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub Actions repository secrets. The token needs access to deploy the Worker and apply migrations to its D1 database. Worker application secrets and variables remain managed in Cloudflare.

The CD workflow publishes the tested debug APK to its run's **Artifacts** section in GitHub Actions for 30 days. Download and install it manually. Set the GitHub Actions repository variable `WORKER_BASE_URL` to the deployed HTTPS Worker URL to include it in the APK; otherwise the app defaults to the emulator's local address. Optional repository variables `FIREBASE_APPLICATION_ID`, `FIREBASE_API_KEY`, `FIREBASE_PROJECT_ID`, and `FIREBASE_SENDER_ID` enable the corresponding Firebase build configuration. Without a persistent signing key, APKs from different runners may not install as updates over one another; uninstalling an existing app removes its local data. This artifact is not a signed production release or a Play Store deployment.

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

Apply D1 migrations `0001`–`0022` and follow the [Queue cutover procedure](docs/notes-migration.md#queue-cutover-and-recovery). Provision the Vectorize index `wearos-harness-memories` with **768 dimensions** and **cosine** distance and bind it as `MEMORY_VECTORS`. Notes and Assistant Memory share it with separate hashed namespaces and vector IDs. D1 retains durable index and capture extraction jobs in `outbox`. The Worker publishes committed job references to `MEMORY_INDEX_QUEUE` and `MEMORY_EXTRACT_QUEUE`. Queue consumers run provider operations and the five-minute scheduled recovery publisher reconciles abandoned deliveries. Keyword (FTS) search remains available during indexing outages.

From `worker/`, provision the required Cloudflare resources for a new environment:

```sh
npx wrangler vectorize create wearos-harness-memories --dimensions=768 --metric=cosine
npx wrangler queues create wearos-memory-index
npx wrangler queues create wearos-memory-extract
```

For index rebuilds, failed-job redrive, retention, and rollback, see [the operational guide](docs/notes-migration.md#queue-cutover-and-recovery). Locally, use isolated D1 and mock queue/provider bindings. Live Queue, cron, Gemini, Vectorize, dashboard, and physical watch verification are separate opt-in checks.

### Optional memory notification registration

Firebase Messaging is optional. For a configured build, add `FIREBASE_APPLICATION_ID`, `FIREBASE_API_KEY`, `FIREBASE_PROJECT_ID`, and `FIREBASE_SENDER_ID` to `wear-app/local.properties` using the values for the intended Firebase project and Android app. Builds without these settings remain usable and show notifications as unavailable. Memory notifications default to on; whenever the app starts with memory notifications enabled and Android notification permission missing, it requests permission. Do not commit local configuration.

Physical watch verification is separate from unit tests: install a build configured for a test Firebase project, link the watch, enable memory notifications, and grant notification permission. Verify registration and token rotation using a test backend without recording tokens or credentials. Deny and restore permission in system settings, disable notifications, relink, and switch endpoints while offline; confirm the old registration is eventually revoked and that the current account alone receives test messages. No live Firebase traffic is required by the automated test suite.

Memory notification UI verification on a physical watch is separate from automated tests. With a configured test project and linked watch, deliver a generic test notification, confirm duplicate deliveries produce one alert, and tap it both from a cold start and while the app is running. Verify the review screen shows only authenticated current memories, requires confirmation to forget, and handles an offline retry. Check disabled permission, relinking, and account changes reject old notifications. These checks require test infrastructure; automated builds do not contact Firebase.

---

## Wave 29 — Encrypted MCP Integrations

- **Encrypted `*_v2` schema (`worker/migrations/0022_mcp_encrypted_schema.sql`):** All 6 MCP integration tables use encrypted `*_v2` tables (`oauth_profiles_v2`, `mcp_connections_v2`, `mcp_connection_secrets_v2`, `mcp_oauth_transactions_v2`, `mcp_connection_tools_v2`, `mcp_execution_invocations_v2`), paired with `mcp_invocation_approvals_v2` and `mcp_grant_rotations_v2`.
- **Authenticated row encryption (`worker/src/integrations/crypto.ts`):** Encrypted payloads use versioned AES-256-GCM JSON envelopes (`{ v: 2, iv, ct }`) with `wearos-mcp-v2` AAD bound to `(keyVersion, table, userId, recordId)` (exact per-table tuples are documented in [`docs/design-doc.md`](docs/design-doc.md#wave-29--encrypted-mcp-integrations-0022)). Reuses `INTEGRATION_ENCRYPTION_KEY` / `INTEGRATION_ENCRYPTION_KEYS`.
- **Full MCP endpoint URL treated as a secret:** The full URL is encrypted at rest and never rendered in HTML inputs, hidden fields, logs, or API error bodies. `endpointHost` (via `url.host`) remains visible in the dashboard UI and model tool summaries. On edit, leaving the URL blank retains the saved URL and active grant; entering a replacement URL validates it, invalidates the saved grant, and clears the tool catalog. Discovery strips query/hash secrets, and redirects/errors scrub endpoint URLs.
  > **OAuth path caveat:** For OAuth-enabled MCP servers using RFC 9728 path-based discovery or RFC 8707 `resource` identifiers, avoid putting secrets in the URL path segment because the path may be sent on same-origin `.well-known` discovery requests or as the `resource` parameter to the authorization server.
- **Cutover complete:** Production data was migrated and cut over on `2026-12-28`, and all one-time migration scripts/helpers were removed.
