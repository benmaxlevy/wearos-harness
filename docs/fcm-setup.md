# Firebase Cloud Messaging setup

Use separate Firebase projects, service accounts, Cloudflare Workers, D1 databases, and queues for testing and production. Never commit service-account keys, device registration tokens, `google-services.json`, or `wear-app/local.properties`. Automated tests use mocks; completing them does not prove a watch displayed a notification.

## Firebase and Wear OS

1. Create a Firebase project and register an Android app with package name **`com.wearosharness`**. Download its `google-services.json` locally and select the `client` whose `client_info.android_client_info.package_name` matches that package. Do not commit the file.
2. In `wear-app/local.properties`, set `WORKER_BASE_URL` to the target Worker URL and add the Firebase values from that matching client:

   | Property | JSON field |
   | --- | --- |
   | `FIREBASE_APPLICATION_ID` | `client[].client_info.mobilesdk_app_id` |
   | `FIREBASE_API_KEY` | `client[].api_key[0].current_key` |
   | `FIREBASE_PROJECT_ID` | `project_info.project_id` |
   | `FIREBASE_SENDER_ID` | `project_info.project_number` |

   All four values are optional for builds that do not use FCM; configure all four for delivery. Firebase client configuration identifies the project; it is not a substitute for server credentials.
3. Build with `cd wear-app && ./gradlew testDebugUnitTest assembleDebug`; install the resulting debug APK with `adb install -r build/outputs/apk/debug/wear-app-debug.apk`. Pair the watch to the intended Worker and account, grant notification permission when prompted, and enable memory notifications in the app. A denied or revoked permission prevents display until granted again.

## Server identity and deployment

1. Enable the Firebase Cloud Messaging API (HTTP v1) in the Google Cloud project associated with Firebase. Create a dedicated service account for that environment. Grant a role containing `cloudmessaging.messages.create`, scoped to the target Firebase project. The built-in `Firebase Cloud Messaging API Admin` role (`roles/firebasecloudmessaging.admin`) includes it; use a custom send-only role if you need narrower permissions. See the [FCM HTTP v1 authorization guide](https://firebase.google.com/docs/cloud-messaging/auth-server) and [Firebase Cloud Messaging IAM roles](https://cloud.google.com/iam/docs/roles-permissions/firebasecloudmessaging). Create a JSON key only where the Worker requires one, and handle it as a secret.
2. Provision the complete service-account JSON as the Worker secret `FCM_SERVICE_ACCOUNT_JSON`, for example from a protected local file: `cd worker && npx wrangler secret put FCM_SERVICE_ACCOUNT_JSON < /secure/path/service-account.json`. Never paste the JSON into source, logs, tickets, or chat. For rotation, create and grant a replacement key, update the secret, deploy and verify, then disable and delete the old key; keep a secure recovery path until verification succeeds.
3. Create the Cloudflare queue with `npx wrangler queues create wearos-memory-notify`, then uncomment the optional `FCM_QUEUE` producer and `wearos-memory-notify` consumer in `worker/wrangler.toml`. Keep `wearos-memory-index` and `wearos-memory-extract` available. Apply D1 migrations through `0018` before deploying the Worker, using the intended database/environment: `npx wrangler d1 migrations apply wearos-harness --remote` (use the environment's actual database name). Verify pending extraction and indexing jobs before rollout. Then deploy with `npx wrangler deploy`.
4. There is no separate push feature flag. Without `FCM_SERVICE_ACCOUNT_JSON`, notification delivery is disabled and pending notification jobs are cancelled; capture, memory extraction and indexing continue. Adding credentials later does not automatically recreate cancelled notifications. Registration and watch opt-in are separate prerequisites. Monitor sanitized job status and retry/recovery counts, never token or memory content; redrive only eligible, unexpired work according to the deployed consumer's policy.

## Verification and rollback

Run Worker checks locally with `cd worker && npm run typecheck && npm test`; run Wear OS unit and build checks as above. Test both empty and seeded incremental D1 migrations in an isolated local database. Local automated tests must mock FCM and model traffic; do not use live credentials or infer device display from provider acceptance.

For an explicitly opted-in physical-watch test, use a test project and test account with synthetic facts. Record environment, watch model, OS and app versions, test time and pass/fail without recording token values or personal content. Check permission grant, denial and revocation; pairing and opt-in; token refresh; a capture that creates multiple memories; foreground/background delivery and restart; a generic lock-screen preview; tap, review and versioned forget; opt-out and device revocation; offline/reconnect and retry. Verify the screen on the device: FCM acceptance alone is not evidence of display. Confirm duplicates do not create misleading extra alerts and another account cannot review the event.

To stop sends, remove the FCM secret or disable the notification consumer, and disable notification opt-in on test watches as appropriate. Preserve the database and existing extraction/indexing queues. If rolling back to a Worker that predates push jobs, first stop the notification consumer: the previous publisher handles only its known job types and cannot deliver `memory.notify` jobs. Leave those jobs isolated for a compatible Worker, or cancel them according to the deployed recovery policy; never route them to the index or extraction queues. Keep migrations in place during code rollback, and verify capture, extraction and indexing continue. Do not assume an older Worker can process the new job type.
