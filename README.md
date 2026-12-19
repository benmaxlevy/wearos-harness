# wearos-harness

Voice-to-AI capture assistant for Wear OS powered by user-managed remote HTTPS **MCP integrations** (including optional **Google Tasks** and **Google Calendar** adapters), backed by a Cloudflare Worker (`worker/`) and a standalone Jetpack Compose Wear OS app (`wear-app/`).

- Architecture, API contracts & runbook: [`docs/design-doc.md`](docs/design-doc.md)
- Wave 11 MCP platform plan & spike findings: [`docs/custom-mcp-plan.md`](docs/custom-mcp-plan.md)
- Implementation backlog & status: [`docs/tickets.md`](docs/tickets.md)
- Agent workflow & engineering standards: [`docs/agent-workflow.md`](docs/agent-workflow.md)

> **Google Keep removed:** The deployment Keep Bridge sidecar, Keep tools, and Keep configuration have been removed. Historical Keep history rows remain readable (display-only) and legacy Keep/REST Undo records fail explicitly with `410 legacy_integration_removed`.

---

## Quick Start Guide

### 1. Configure Secrets and Variables (`worker/`)

1. Copy [`worker/.dev.vars.example`](worker/.dev.vars.example) to `worker/.dev.vars` (never commit `.dev.vars`) and fill in:
   - `GEMINI_API_KEY`: Gemini API key.
   - `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`: Google OAuth 2.0 Web Client used **only for Google OpenID Connect sign-in** (`/setup/signin` → `/setup/callback`). Per-user Google Tasks/Calendar MCP grants are configured separately inside `/setup/integrations`.
   - `INTEGRATION_ENCRYPTION_KEY`: Base64/base64url-encoded 32-byte AES-256-GCM key used (as version `v1`) to encrypt saved MCP tokens, OAuth grants, OAuth profiles, and PKCE verifiers in D1.
     - Generate one locally with `openssl rand -base64 32` (or `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`).
     - Optional rotation keyring: `INTEGRATION_ENCRYPTION_KEYS="v1:<old>,v2:<new>"` (the last entry is active for new encryptions while older versions remain readable until re-encrypted).
2. Review [`worker/wrangler.toml`](worker/wrangler.toml) (`[vars]`):
   - `GEMINI_MODEL = "gemini-3.5-flash-lite"`
   - `GEMINI_SEARCH_ENABLED = "false"` (leave disabled until isolated grounded search-suggestion rendering is addressed)
   - `GOOGLE_SIGNIN_REDIRECT_URI = "http://localhost:8787/setup/callback"`
   - `ENROLLMENT_MODE = "open"` in the template; set `ENROLLMENT_MODE = "restricted"` and `ALLOWED_GOOGLE_SUBS = "<OWNER_GOOGLE_SUB>"` for a private owner-only deployment.
   - Optional overrides (supported in `worker/src/types/env.ts`, unset by default): `MCP_OAUTH_REDIRECT_URI` (defaults to `<origin>/setup/integrations/oauth/callback`) and `MCP_OAUTH_CLIENT_METADATA_URL` (defaults to `<origin>/oauth/client-metadata.json`).
3. In Google Cloud Console for the **sign-in** OAuth client, register `http://localhost:8787/setup/callback` (and `https://<worker-domain>/setup/callback` for production). No deployment-wide Tasks/Calendar scopes are required on this sign-in client.
4. For production deployments, store secrets via `wrangler secret put GEMINI_API_KEY`, `wrangler secret put GOOGLE_CLIENT_ID`, `wrangler secret put GOOGLE_CLIENT_SECRET`, and `wrangler secret put INTEGRATION_ENCRYPTION_KEY` (or `INTEGRATION_ENCRYPTION_KEYS`).

### 2. Apply D1 Migrations & Start the Local Worker

```bash
cd worker
npm install
npx wrangler d1 migrations apply wearos-harness --local
npm run dev -- --port 8787
```

This applies migrations `0001_setup_auth.sql` through `0006_grant_rotation_lineage.sql` in order. Verify readiness with `GET http://localhost:8787/health` (returns `{ "status": "ok" }`).

> Full D1 schema, key rotation, per-user Google MCP OAuth profile registration, and the optional fresh-start reset procedure are documented in [`docs/design-doc.md`](docs/design-doc.md#7-rollout-and-migration).

---

### 3. Open the Android Project in Android Studio

1. Open the **repository root** (`wearos-harness`), **not** the `wear-app/` subfolder.
2. In **Settings (`Ctrl+Alt+S`) → Build, Execution, Deployment → Build Tools → Gradle**, set **Gradle JDK** to a JDK between **Java 1.8 and 22** (e.g., **JDK 21** — Gradle 8.9 does not run on Java 25).
3. Copy [`local.properties.example`](local.properties.example) to `local.properties` at the repo root and include your Android SDK path and `WORKER_BASE_URL` (see Option A or Option B below).
4. Run **File → Sync Project with Gradle Files**.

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
   - Set `WORKER_BASE_URL=http://localhost:8787` in root `local.properties`, re-sync Gradle, and forward port `8787`:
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

# 4. Ensure root local.properties points at your Linux SDK and localhost Worker
#    sdk.dir=/home/<USER>/Android/Sdk
#    WORKER_BASE_URL=http://localhost:8787

# 5. Build, install, and launch the app (requires JDK 1.8–22, e.g. JDK 21)
#    (If `gradlew` isn't executable, use `sh gradlew` or `chmod +x gradlew`;
#     if `gradle-wrapper.jar` is missing, run `gradle` 8.9 instead of `./gradlew`.)
./gradlew :wear-app:installDebug
adb shell am start -n com.wearosharness/.ui.CaptureActivity
```

- If you already built the APK with `./gradlew :wear-app:assembleDebug`, install it directly with:
  ```bash
  adb install -r wear-app/build/outputs/apk/debug/wear-app-debug.apk
  ```
- Because `adb reverse` tunnels over the ADB connection itself, you do not need to open port `8787` in your Linux firewall (e.g. `ufw`).
- Remove the port forward later with `adb reverse --remove tcp:8787` (or `adb reverse --remove-all`).

#### Option B: Wear OS Emulator in Android Studio

1. Open **Device Manager** → **+** → **Create Virtual Device** → **Wear OS** → **Wear OS Large Round**.
2. Download and select a **Wear OS** system image (for example, **API 34 / Wear OS 5**, x86_64).
3. Set `WORKER_BASE_URL=http://10.0.2.2:8787` in root `local.properties` (this is also the default in `local.properties.example`).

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

- **Worker (TypeScript + Vitest, mocked KV/fetch + local Miniflare D1):**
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
  ./gradlew :wear-app:testDebugUnitTest :wear-app:assembleDebug
  ```
  *(If `gradle-wrapper.jar` is unavailable locally, invoke Gradle 8.9 directly or run from Android Studio with JDK 21.)*

---

## Verification Status (`WKR-028`)

### Verified locally (automated, zero live external calls)

- **Worker TypeScript strict check (`npm run typecheck`):** Strict mode (`strict`, `noImplicitAny`, `noUncheckedIndexedAccess`), zero errors.
- **Worker test suite (`npm test`):** Mocked `fetch` / KV + real local Miniflare D1 across unit, integration, dashboard, catalog/dispatcher, legacy Undo/Keep removal, concurrency/atomic invocation claims (`mcp_execution_invocations`), and end-to-end fresh-deployment rollout (`worker/test/e2e/migrationRollout.e2e.test.ts`).
- **Local D1 migrations (`0001`–`0006`):** Verified ordered application via both Miniflare (`createMockD1`) and `wrangler d1 migrations apply --local --persist-to ...` on a fresh database (all 16 tables, indexes, FK, and CHECK constraints).
- **Wear OS unit tests & APK build:** `:wear-app:testDebugUnitTest` and `:wear-app:assembleDebug` covering Room `v4` migrations, pairing/relinking, account isolation, generic approval/reconnect/results, partial Undo, unknown outcome, and offline queue delivery.

### Remaining manual live checks & environment blockers

These checks were **not** executed in this headless verification environment:

| Check | Prerequisites | Environment status / blocker |
| :--- | :--- | :--- |
| Live **Google Tasks MCP** & **Google Calendar MCP** (OAuth profile, offline refresh, scheduling, reminders, server elicitation, Undo, Android notifications) | Google Cloud project with Tasks MCP & Calendar MCP enabled, AI-agent Web OAuth client registering `/setup/integrations/oauth/callback`, live `GEMINI_API_KEY`, `INTEGRATION_ENCRYPTION_KEY`, and test Google account | Blocked in headless CI/local sandbox: no live credentials or external network calls permitted |
| Live **non-Google remote HTTPS Streamable HTTP MCP server** (static token and/or OAuth CIMD/DCR, permissions, irreversible action, partial Undo) | Reachable public HTTPS MCP server (non-private IP; outbound SSRF guard blocks localhost/private IPs) + valid credentials | Blocked: no live external MCP server URL/credentials provided |
| Live **Cloudflare Worker egress protection / DNS rebinding check** | Deployed Worker environment | Requires live deployed Worker (local `workerd` has no raw DNS API; see [`docs/custom-mcp-plan.md`](docs/custom-mcp-plan.md#spike-findings-wkr-021)) |
| Physical **Samsung Galaxy Watch Ultra** (`WEAR-001` / `WEAR-006` / `WEAR-007` visual + rotary + haptics + offline sync + pairing/revocation/relink) | Physical watch on same Wi-Fi, Wireless Debugging, `adb`, deployed or ADB-forwarded Worker | Blocked: `adb` is present at `$ANDROID_HOME/platform-tools/adb` (not on `$PATH`), and `adb devices -l` reports no physical Galaxy Watch attached in this environment |
| Optional **Google Search grounding** (`GEMINI_SEARCH_ENABLED = "true"`) | Paid Gemini project + compliant isolated rendering for `search_suggestions_html` | Intentionally disabled (`"false"`) until rendering/policy UX is completed |
