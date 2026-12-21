# Notes compatibility

Notes uses the existing memory tables, indexes, vector namespace, IDs and mutation journal. No rows are copied. `/setup/notes` is canonical; `/setup/memories` and its detail and form URLs remain supported against the same data. Rolling back to the previous worker therefore exposes the same records under the old URLs. New note tool calls are canonicalized to the legacy memory tool names before computing mutation fingerprints; saved legacy calls continue to replay through the same dispatcher. This preserves legacy-journal idempotency across an interrupted capture and rollback, subject to the capture drain below.

Keep legacy URLs and tool names until old links and saved capture journals have expired or been migrated, including retry and rollback windows. Removal requires a separate migration and explicit verification that no retained history or in-flight capture needs them.

Rollback requires a capture drain: stop accepting new captures and let all in-flight captures containing `note_*` model calls complete before restoring the previous worker. The previous worker cannot interpret a journaled `note_*` call. Do not delete or rewrite those journals to force retry: doing so could repeat a mutation. If a capture cannot be drained, keep or restore the Notes-capable worker to resume it before rolling back. Completed capture results and legacy `memory_*` journals remain readable. The legacy-dispatch fixture test covers the prior implementation writing and replaying the same D1 mutation across the upgrade and rollback; it does not claim the old worker can resume a `note_*` journal.

## Wave 18–19 Memory, Import, and Provenance migrations (`0001`–`0014`)

Apply D1 migrations in order before deploying the Worker and minute cron trigger:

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
- **Durable indexing & outage recovery:** Notes (`memory_index_work` / `memory_index_leases`) and Assistant Memory (`assistant_memory_index_work` / `assistant_memory_index_leases`) share the same Vectorize index (`MEMORY_VECTORS`, 768 dims, cosine) with distinct hashed namespaces and global vector IDs (`assistant-memory` domain). Saves and keyword (FTS) fallback continue to work during Gemini embedding or Vectorize outages; failed items remain queued with exponential backoff and lease protection until the minute cron drains and confirms the Vectorize watermark. Dashboard POSTs, confirmed imports, `POST /v1/capture`, and Wave 19 background `waitUntil` extraction (when `savedCount > 0`) trigger immediate `waitUntil` processing for each mutated domain (`processMemoryIndexWork` / `processAssistantMemoryIndexWork`), backed by the minute `scheduled()` cron. Deleted/superseded records are checked against canonical D1 state and cannot be resurrected.
- **Import snapshot concurrency guard:** To stay safely under D1's 100 KB bound-parameter limit during atomic commit validation, import reviews enforce `MAX_IMPORT_SNAPSHOT_RECORDS = 1000`, `MAX_IMPORT_SNAPSHOT_BYTES = 250000`, and `MAX_IMPORT_CONCURRENCY_PARAM_BYTES = 90000` (compact `[memory_id, version]` snapshot tuples).
- **Abandoned import cleanup:** Pending or completed rows in `assistant_memory_imports` persist until removed. Operators should periodically prune old rows (for example, deleting rows older than a chosen retention window via `wrangler d1 execute`) so review snapshots do not accumulate indefinitely.
