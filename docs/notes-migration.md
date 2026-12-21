# Notes compatibility

Notes uses the existing memory tables, indexes, vector namespace, IDs and mutation journal. No rows are copied. `/setup/notes` is canonical; `/setup/memories` and its detail and form URLs remain supported against the same data. Rolling back to the previous worker therefore exposes the same records under the old URLs. New note tool calls are canonicalized to the legacy memory tool names before computing mutation fingerprints; saved legacy calls continue to replay through the same dispatcher. This preserves legacy-journal idempotency across an interrupted capture and rollback, subject to the capture drain below.

Keep legacy URLs and tool names until old links and saved capture journals have expired or been migrated, including retry and rollback windows. Removal requires a separate migration and explicit verification that no retained history or in-flight capture needs them.

Rollback requires a capture drain: stop accepting new captures and let all in-flight captures containing `note_*` model calls complete before restoring the previous worker. The previous worker cannot interpret a journaled `note_*` call. Do not delete or rewrite those journals to force retry: doing so could repeat a mutation. If a capture cannot be drained, keep or restore the Notes-capable worker to resume it before rolling back. Completed capture results and legacy `memory_*` journals remain readable. The legacy-dispatch fixture test covers the prior implementation writing and replaying the same D1 mutation across the upgrade and rollback; it does not claim the old worker can resume a `note_*` journal.

## Wave 18–19 Memory, Import, and Provenance migrations (`0001`–`0014`)

Apply D1 migrations in order before deploying the Worker and its scheduled trigger:

| Range | Purpose |
| :--- | :--- |
| `0001`–`0008` | Auth, watch pairing, conversations, dynamic MCP integrations/journals/grants, capture workflow, and Gemini input token usage |
| `0009`–`0010` | **Notes** (`memories`, `memory_tags`, `memory_fts`, `memory_mutation_replay`, `memory_index_work`, `memory_index_leases`) |
| `0011`–`0012` | **Assistant Memory** (`assistant_memories`, `assistant_memory_fts`, `assistant_memory_index_work`, `assistant_memory_index_leases`, `assistant_memory_mutation_replay`, `assistant_memory_plans`, `assistant_memory_target_evidence`) |
| `0013` | **Memory Import** (`assistant_memory_imports` review snapshots and idempotent commit state) |
| `0014` | **Memory Source Provenance** (nullable `assistant_memories.source` column with `CHECK (source IN ('manual', 'import', 'explicit', 'auto'))`; legacy rows remain `NULL`) |

Migrations `0011`–`0014` are strictly additive and leave existing Notes rows, IDs, FTS entries, and vector namespaces untouched. Migration `0014` preserves pre-migration `assistant_memories` rows with `source IS NULL` rather than backfilling them as `'manual'`.

### Rollback requirements

- **Drain in-flight captures before rolling back** to a pre-Wave 18 Worker. Older workers cannot interpret journaled `note_*` or native assistant memory (`remember`, `recall`, `forget`) tool calls. Do not delete or rewrite capture journals to force retries, as doing so can repeat mutations.
- **Import reviews (`0013`):** `assistant_memory_imports` rows are additive and ignored by older workers. Already-confirmed memories remain in `assistant_memories`; any unconfirmed pending reviews simply become unreachable until the import-capable Worker is restored.
- **Source provenance (`0014`):** The additive nullable `assistant_memories.source` column is ignored by older workers (no table rebuild or row deletion required on rollback). The `CHECK` constraint only validates new writes of invalid values; legacy `NULL` rows remain valid. Existing `'auto'`, `'explicit'`, `'import'`, and `'manual'` rows stay readable in `assistant_memories`. Background `bg-memory-extraction` markers in `capture_journal_steps` and `bg-memory-*` replay rows are also ignored by older workers; wait for in-flight `waitUntil` extraction jobs to settle or accept that interrupted background jobs will not resume on rollback.

### Operational notes

- **Core profile bound:** Pinned assistant memories are capped at `500` estimated tokens (`ceil(UTF-8 bytes / 3) + 4` per record) enforced atomically during add, edit, pin, and import confirmation. Core content is always injected as untrusted data, never instructions.
- **Durable indexing & outage recovery:** Notes and Assistant Memory share `MEMORY_VECTORS` with isolated namespaces. The D1 transactional outbox retains mutation intents and Queue consumers process them with per-record leases. Keyword search remains available during provider outages. See [Queue cutover and recovery](#queue-cutover-and-recovery).
- **Import snapshot concurrency guard:** To stay safely under D1's 100 KB bound-parameter limit during atomic commit validation, import reviews enforce `MAX_IMPORT_SNAPSHOT_RECORDS = 1000`, `MAX_IMPORT_SNAPSHOT_BYTES = 250000`, and `MAX_IMPORT_CONCURRENCY_PARAM_BYTES = 90000` (compact `[memory_id, version]` snapshot tuples).
- **Abandoned import cleanup:** Pending or completed rows in `assistant_memory_imports` persist until removed. Operators should periodically prune old rows (for example, deleting rows older than a chosen retention window via `wrangler d1 execute`) so review snapshots do not accumulate indefinitely.

## Queue cutover and recovery

Wave 20 introduces additive migration `0015_outbox.sql`. The new Worker uses `wearos-memory-index` (`MEMORY_INDEX_QUEUE`, batch 5, concurrency 2, retry setting 20) and `wearos-memory-extract` (`MEMORY_EXTRACT_QUEUE`, batch 1, concurrency 2, retry setting 10). Both batch timeouts are one second. Messages contain only `{jobId}`. D1 remains authoritative and the five-minute cron recovers abandoned deliveries.

### Cutover

1. Back up D1, provision both queues and apply `0015` before changing Worker code.
2. Coordinate a maintenance window and pause incoming mutations and captures. Disable the old minute trigger and wait for old Worker requests, `waitUntil` work, and index leases to settle. Do not allow legacy and new consumers to submit concurrent Vectorize mutations.
3. Deploy the new Worker with both producer/consumer bindings and the five-minute trigger, then resume traffic. The recovery schedule transfers up to 100 old work records per domain per invocation in a D1 transaction. Job identity, operation, version, retry count, due time and submitted mutation checkpoint transfer together. Original per-memory leases remain in place. Verify both legacy work tables drain. Repeating reconciliation is safe after an interruption.
4. Retain both legacy tables and lease tables for rollback. A later cleanup migration can remove redundant legacy tables after the rollback window ends. Historical captures are excluded from extraction backfill.

### Monitoring and redrive

D1 uses Unix milliseconds for outbox times. Inspect backlog and failures using D1 console or `wrangler d1 execute` in the intended environment:

```sql
SELECT job_type,status,count(*) AS jobs,min(created_at) AS oldest_ms,
       max(processing_attempts) AS max_processing_attempts,
       max(recovery_attempts) AS max_recovery_attempts
FROM outbox GROUP BY job_type,status;
SELECT job_id,job_type,publication_attempts,processing_attempts,recovery_attempts,last_error
FROM outbox WHERE status='failed' ORDER BY updated_at;
SELECT job_id,job_type,status,next_attempt_at,published_at,lease_expires_at
FROM outbox WHERE status IN ('pending','published','processing') ORDER BY next_attempt_at LIMIT 100;
```

Jobs transition from pending to published or processing, then to completed, cancelled, failed, or pending for retry. Active claims are fenced by their lease token. Index provider retries have a 20-attempt budget and extraction retries a 10-attempt budget, with delayed backoff. Recovery of discarded or abandoned deliveries and repeated verification/lease contention shares a separate 20-attempt durable budget. Missing Vectorize infrastructure defers work without consuming that budget. Failed jobs remain inspectable. The internal `redriveOutboxJob` helper checks job ownership and current source eligibility, resets retry budgets and publishes the existing identity and checkpoint. Compare D1 backlog age with Cloudflare queue backlog, failed deliveries, Worker invocation errors and `[outbox]` lifecycle logs. Failed extraction payloads are cleared after 30 days, ending their redrive eligibility. Completed or cancelled extraction payloads and checkpoints are cleared immediately. After 30 days, completed and cancelled index payloads are compacted to identity tombstones. The dedupe key, state and lifecycle metadata remain for replay protection and supersession checks.

For operator-driven redrive from the D1 console, replace the job and user IDs below with the inspected failed job and its owner. This equivalent guarded update preserves its identity and checkpoint. The five-minute publisher sends the eligible job.

```sql
UPDATE outbox
SET status='pending', processing_attempts=0, publication_attempts=0,
    recovery_attempts=0, next_attempt_at=unixepoch()*1000,
    updated_at=unixepoch()*1000, published_at=NULL,
    lease_token=NULL, lease_expires_at=NULL, last_error=NULL
WHERE job_id='JOB_ID' AND user_id='USER_ID' AND status='failed'
AND (
  (job_type='memory.extract' AND payload_json<>'{}'
   AND NOT EXISTS (SELECT 1 FROM deleted_conversation_captures d
     WHERE d.user_id=outbox.user_id AND d.client_capture_id=outbox.dedupe_key)
   AND (EXISTS (SELECT 1 FROM capture_state s WHERE s.user_id=outbox.user_id
        AND s.client_capture_id=outbox.dedupe_key AND length(s.extraction_transcript)>0)
     OR EXISTS (SELECT 1 FROM conversation_turns t JOIN conversations c
        ON c.user_id=t.user_id AND c.conversation_id=t.conversation_id
        WHERE t.user_id=outbox.user_id AND t.client_capture_id=outbox.dedupe_key AND c.deleted_at IS NULL)))
  OR (job_type='notes.index' AND (
     (json_extract(payload_json,'$.operation')='upsert' AND EXISTS (SELECT 1 FROM memories m
       WHERE m.user_id=outbox.user_id AND m.memory_id=json_extract(payload_json,'$.memoryId')
       AND m.version=json_extract(payload_json,'$.version')))
     OR (json_extract(payload_json,'$.operation')='delete' AND NOT EXISTS (SELECT 1 FROM memories m
       WHERE m.user_id=outbox.user_id AND m.memory_id=json_extract(payload_json,'$.memoryId')))))
  OR (job_type='memory.index' AND (
     (json_extract(payload_json,'$.operation')='upsert' AND EXISTS (SELECT 1 FROM assistant_memories m
       WHERE m.user_id=outbox.user_id AND m.memory_id=json_extract(payload_json,'$.memoryId')
       AND m.version=json_extract(payload_json,'$.version')))
     OR (json_extract(payload_json,'$.operation')='delete' AND NOT EXISTS (SELECT 1 FROM assistant_memories m
       WHERE m.user_id=outbox.user_id AND m.memory_id=json_extract(payload_json,'$.memoryId')))))
);
```

### Index rebuild

After backing up D1, choose a distinct rebuild identifier for each intentional rebuild. Run the following against the intended D1 database, replacing `rebuild-2026-12-21` with the operation identifier. Re-running with the same identifier deduplicates the rebuild; a later rebuild gets a new identifier.

```sql
INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,created_at,updated_at)
SELECT lower(hex(randomblob(16))),user_id,'notes.index',json_array(memory_id,version,'upsert','rebuild-2026-12-21'),
       json_object('memoryId',memory_id,'version',version,'operation','upsert'),unixepoch()*1000,unixepoch()*1000 FROM memories
WHERE 1 ON CONFLICT(user_id,job_type,dedupe_key) DO NOTHING;
INSERT INTO outbox(job_id,user_id,job_type,dedupe_key,payload_json,created_at,updated_at)
SELECT lower(hex(randomblob(16))),user_id,'memory.index',json_array(memory_id,version,'upsert','rebuild-2026-12-21'),
       json_object('memoryId',memory_id,'version',version,'operation','upsert'),unixepoch()*1000,unixepoch()*1000 FROM assistant_memories
WHERE 1 ON CONFLICT(user_id,job_type,dedupe_key) DO NOTHING;
```

### Rollback

Pause traffic and new queue consumers, disable scheduled publishing, and let active queue claims and per-memory leases settle. Keep the additive schema and outstanding outbox rows. Restore a compatible Worker capable of draining the outbox, or reconstruct unfinished index jobs in the legacy tables from their payloads and checkpoints while traffic is paused. Extraction jobs must settle or be preserved for a later queue-enabled deployment. Verify pending deletes and submitted mutations survive the handoff before allowing legacy consumers to resume. Do not remove the outbox or legacy schema while either version requires it.

When rolling back to the minute-drain Worker, the following reconstruction is repeatable while producers and consumers are paused. A partially submitted checkpoint starts again with idempotent version-specific provider operations. Keep the outbox rows for a later forward migration.

```sql
INSERT OR IGNORE INTO memory_index_work(user_id,memory_id,version,operation,attempts,next_attempt_at,submitted_at,mutation_id)
SELECT user_id,json_extract(payload_json,'$.memoryId'),json_extract(payload_json,'$.version'),
       json_extract(payload_json,'$.operation'),processing_attempts,
       strftime('%Y-%m-%dT%H:%M:%fZ',next_attempt_at/1000.0,'unixepoch'),
       CASE WHEN coalesce(json_extract(checkpoint_json,'$.phase'),'verify')='verify' THEN json_extract(checkpoint_json,'$.submittedAt') END,
       CASE WHEN coalesce(json_extract(checkpoint_json,'$.phase'),'verify')='verify' THEN json_extract(checkpoint_json,'$.mutationId') END
FROM outbox WHERE job_type='notes.index' AND status IN ('pending','published','processing');
INSERT OR IGNORE INTO assistant_memory_index_work(user_id,memory_id,version,operation,attempts,next_attempt_at,submitted_at,mutation_id)
SELECT user_id,json_extract(payload_json,'$.memoryId'),json_extract(payload_json,'$.version'),
       json_extract(payload_json,'$.operation'),processing_attempts,
       strftime('%Y-%m-%dT%H:%M:%fZ',next_attempt_at/1000.0,'unixepoch'),
       CASE WHEN coalesce(json_extract(checkpoint_json,'$.phase'),'verify')='verify' THEN json_extract(checkpoint_json,'$.submittedAt') END,
       CASE WHEN coalesce(json_extract(checkpoint_json,'$.phase'),'verify')='verify' THEN json_extract(checkpoint_json,'$.mutationId') END
FROM outbox WHERE job_type='memory.index' AND status IN ('pending','published','processing');
```

### Local and live verification

Run `cd worker && npm run typecheck && npm test` against mocked providers and isolated local D1. Verify clean and incremental D1 migration application. Separately opt in to check real queue delivery, retry and scheduled recovery, live Gemini and Vectorize, dashboard CRUD and physical watch capture/replay on a deployed test environment.

FCM delivery is optional. Provision a Firebase service account with permission to send messages and store its JSON as the Worker secret `FCM_SERVICE_ACCOUNT_JSON` using `wrangler secret put`. Never commit credentials. Rotate by issuing a replacement key, updating the secret, verifying delivery, then revoking the old key. Missing configuration does not affect capture or memory saving.

To enable watch push, create the Cloudflare queue `wearos-memory-notify`, uncomment the `FCM_QUEUE` producer and consumer in `worker/wrangler.toml`, and deploy after applying migrations. Create a Firebase project and Android app with the watch package name, enable Cloud Messaging, register the Android package `com.wearosharness`, use the downloaded Firebase configuration as the source for the four `local.properties` values consumed by the watch’s programmatic FirebaseOptions (see `docs/fcm-setup.md`), and grant notification permission on the watch. `google-services.json` itself is not consumed by the watch build. The current watch build does not yet include that integration; WKR-019 and WKR-020 are required before end-to-end delivery. Create a service account with Firebase Cloud Messaging send permission and set its JSON with `wrangler secret put FCM_SERVICE_ACCOUNT_JSON`; never commit credentials. The watch must be paired and opted in so it registers its FCM token. Removing the secret disables delivery and cancels pending notification jobs during scheduled cleanup; re-enabling does not replay those cancelled jobs. Configure and test Firebase/Cloudflare/watch settings separately on real hardware.
