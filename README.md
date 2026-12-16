# wearos-harness

Voice-to-AI capture pipeline for Wear OS (**Google Tasks**, **Google Calendar**, and **Google Keep**) backed by a Cloudflare Worker (`worker/`) and a standalone Jetpack Compose Wear OS app (`wear-app/`).

- Architecture & API contract: [`docs/design-doc.md`](docs/design-doc.md)
- Implementation backlog & status: [`docs/tickets.md`](docs/tickets.md)

---

## Quick Start Guide

### 1. Start the Local Worker (`worker/`)

1. Create `worker/.dev.vars` from [`worker/.dev.vars.example`](worker/.dev.vars.example) and fill in your `AUTH_SETUP_SECRET`, `GEMINI_API_KEY`, `GOOGLE_CLIENT_ID`, and `GOOGLE_CLIENT_SECRET` (leave `KEEP_BRIDGE_TOKEN` empty if Keep is unused).
2. Install dependencies, apply local D1 migrations, and start Wrangler on port `8787`:

   ```powershell
   cd worker
   npm install
   npx wrangler d1 migrations apply wearos-harness --local
   npm run dev -- --port 8787
   ```

> For Google OAuth redirect URIs and restricted owner enrollment settings, see [`docs/design-doc.md`](docs/design-doc.md#71-local-d1--oauth-setup).

---

### 2. Open the Android Project in Android Studio

1. Open the **repository root** (`wearos-harness`), **not** the `wear-app/` subfolder.
2. In **Settings (`Ctrl+Alt+S`) → Build, Execution, Deployment → Build Tools → Gradle**, set **Gradle JDK** to a JDK between **Java 1.8 and 22** (e.g., **JDK 21** — Gradle 8.9 does not run on Java 25).
3. Copy [`local.properties.example`](local.properties.example) to `local.properties` at the repo root and include your Android SDK path and `WORKER_BASE_URL` (see Option A or Option B below).
4. Run **File → Sync Project with Gradle Files**.

---

### 3. Add a Watch Target (Choose Option A or Option B)

#### Option A: Physical Samsung Galaxy Watch Ultra (Wi-Fi)

1. **Enable Wireless Debugging on the watch:**
   - Open **Settings → About watch → Software information** and tap **Software version** 7 times to unlock **Developer options**.
   - Open **Settings → Developer options** and enable **ADB debugging** and **Wireless debugging** (keep the watch and PC on the same Wi-Fi).
   - Tap **Wireless debugging → Pair new device** to view the IP, pairing port, and pairing code.
2. **Pair and connect to Android Studio:**
   - Use **Device Manager → Physical → Pair using Wi-Fi** in Android Studio, **or** run in PowerShell:
     ```powershell
     & "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" pair <WATCH_IP>:<PAIRING_PORT>
     & "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" connect <WATCH_IP>:<DEBUG_PORT>
     ```
     *(The debug port on the main **Wireless debugging** screen differs from the pairing port.)*
3. **Configure `WORKER_BASE_URL` for a physical watch:**
   - `10.0.2.2` only works on emulators. For tethered local testing over ADB, set `WORKER_BASE_URL` in root `local.properties` (then re-sync Gradle):
     ```properties
     sdk.dir=C\:\\Users\\Ben\\AppData\\Local\\Android\\Sdk
     WORKER_BASE_URL=http://localhost:8787
     ```
   - Forward port `8787` from the watch to your PC:
     ```powershell
     & "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" reverse tcp:8787 tcp:8787
     ```
   - *(For untethered use away from ADB, point `WORKER_BASE_URL` to your deployed `https://<worker>.workers.dev` URL, or your PC's LAN IP with `wrangler dev --ip 0.0.0.0`.)*

#### Option B: Wear OS Emulator in Android Studio

1. Open **Device Manager** → **+** → **Create Virtual Device**.
2. Select **Wear OS** on the left → choose **Wear OS Large Round** → **Next**.
3. Download and select a **Wear OS** system image (for example, **API 34 / Wear OS 5**, x86_64) → **Next** → **Finish**.
4. Set `WORKER_BASE_URL` in root `local.properties` (this is also the default in `wear-app/build.gradle.kts`):
   ```properties
   sdk.dir=C\:\\Users\\Ben\\AppData\\Local\\Android\\Sdk
   WORKER_BASE_URL=http://10.0.2.2:8787
   ```
   Inside the emulator, `10.0.2.2` routes directly to `127.0.0.1` on your PC.

---

### 4. Start & Pair the Watch App

1. In Android Studio's toolbar, select **`wear-app`** and your watch or emulator, then click **Run (`▶`)** (or install via `./gradlew :wear-app:installDebug` once `gradle-wrapper.jar` is present).
2. On first launch, the watch displays **Link watch** with an **8-character code**.
3. In your **desktop browser**, open **`http://localhost:8787/setup`** *(always use `localhost`, not `10.0.2.2`, so OAuth cookies and redirect URIs match)*:
   - Click **Sign in with Google**.
   - Click **Connect Google** and grant Google Tasks and Google Calendar access.
   - Enter the 8-character code from the watch under **Link watch** and submit.
4. The watch transitions to **Ready**, requests microphone permission on first run, and starts recording. Tap anywhere on the screen to stop and send (and optionally tap **Undo** on the confirmation card).

---

## Automated Tests

- **Worker (TypeScript + Vitest, mocked KV/D1/fetch):**
  ```powershell
  cd worker
  npm run typecheck
  npm test
  ```
- **Wear OS App (JUnit + MockWebServer):**
  Run `:wear-app:testDebugUnitTest` from Android Studio (using JDK 21) or via Gradle.
