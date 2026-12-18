# Agentic Loop Workflow: wearos-harness (`worker/` API)

**Purpose:** Autonomous, walk-away execution protocol for an **Orchestrator** managing subagents to implement and test the `worker/` Cloudflare Worker API and `wear-app/` locally on PC.

---

## 1. Roles & Responsibilities

### Orchestrator (Runs on `master`)
- Owns the integration branch (`master`), `docs/tickets.md`, and git worktree lifecycle.
- Never writes feature code directly on `master`.
- Dispatches ready tickets in parallel **waves** based on the dependency DAG.
- Creates one isolated git worktree per active ticket.
- Runs automated verification gates (`tsc --noEmit`, `vitest run`) and performs a strict code-quality review (**KISS**, **DRY**, **TypeScript conventions**, **Acceptance Criteria**) on every subagent submission.
- Drives the **feedback loop** (up to 3 attempts per ticket) and merges passing tickets to `master` with **one commit per ticket**.
- **No remote push:** All commits stay local (`master`).

### 6.1 Terra Subagents (Run in `.worktrees/<ticket-id>`)
- Each subagent is assigned **exactly one ticket** in an isolated git worktree (`feat/<ticket-id>`).
- Reads `docs/tickets.md`, the Design Doc (`Wear OS Voice-to-AI Capture Pipeline v2 — Full CRUD`), and existing `worker/src/types/` files before coding.
- Implements only the files scoped to its ticket, writes unit/integration tests using mocks (zero live network calls), and runs `npm run typecheck && npm test` before reporting completion.
- Responds to Orchestrator review feedback in the same worktree until `PASS` or `BLOCKED`.

---

## 2. Repository Layout & Git Rules

```text
wearos-harness/                   # Monorepo root (branch: master)
├── docs/
│   ├── design-doc.md             # Wear OS Voice-to-AI Capture Pipeline (v2)
│   ├── agent-workflow.md         # This document
│   └── tickets.md                # Ticket backlog & acceptance criteria
├── worker/                       # Milestone 1 (Active scope)
│   ├── wrangler.toml
│   ├── package.json
│   ├── tsconfig.json
│   ├── vitest.config.ts
│   ├── .dev.vars.example
│   ├── src/
│   │   ├── types/                # ALL shared & domain types live here
│   │   ├── utils/
│   │   ├── sinks/
│   │   ├── auth.ts
│   │   ├── tools.ts
│   │   ├── agent.ts
│   │   ├── undo.ts
│   │   └── index.ts
│   └── test/
└── .worktrees/                   # Ephemeral git worktrees (gitignored)
```

### Git Hygiene
- **Base branch:** `master` (local only; never `git push`).
- **Worktree naming:** `.worktrees/<TICKET-ID>` on branch `feat/<TICKET-ID>`.
- **Commit convention:** One squash/merge commit per passed ticket on `master`:
  `feat(worker): <TICKET-ID> <short summary>`
- **Cleanup:** Always `git worktree remove .worktrees/<TICKET-ID>` and `git branch -D feat/<TICKET-ID>` after merging.

---

## 3. Non-Negotiable Engineering Standards

The Orchestrator **must reject** any submission that violates these rules:

1. **TypeScript & Types Isolation:**
   - Strict mode enabled (`strict: true`, `noImplicitAny: true`, `noUncheckedIndexedAccess: true`).
   - **All shared/domain types must live in `worker/src/types/`** (never define API contracts, sink payloads, or Gemini schemas inline inside implementation files).
   - **Use `type` over `interface`** everywhere unless `interface` is strictly required (e.g., module augmentation).
2. **KISS & DRY:**
   - Keep functions small, single-purpose, and readable without deep nesting.
   - Extract shared HTTP/JSON/error-mapping helpers (`src/utils/http.ts`) rather than duplicating `fetch()` + status-check + `502` wrapping across `oidc.ts`, `sinks/googleTasks.ts`, `sinks/googleCalendar.ts`, and `integrations/`.
   - No speculative abstractions, unused parameters, or over-engineered class hierarchies.
3. **Cloudflare Workers Constraints:**
   - Use Web Standards APIs and Cloudflare bindings (`KVNamespace`, `D1Database`). Zero Node.js-only runtime imports (`fs`, `path`, `Buffer`, `process`).
   - **Base64 rule:** Audio buffers must be encoded in **8 KB chunks** (`src/utils/base64.ts`). Never use `String.fromCharCode(...new Uint8Array(buf))`.
   - **Account and device auth:**
     - The browser setup uses D1 (`0001`–`0006`) for account mappings, sessions, sign-in OAuth transactions, pairing attempts, device credential hashes, conversation history, reusable OAuth profiles, MCP connections/secrets/tools, execution invocation claims (`mcp_execution_invocations`), and grant rotation lineage (`mcp_grant_rotations`). Use transactions and conditional updates for pairing, revocation, and atomic invocation claims (`primaryD1()`).
     - Resolve `userId` from a verified browser session or active device credential. Keep encrypted integration credentials in D1 using `INTEGRATION_ENCRYPTION_KEY` / `INTEGRATION_ENCRYPTION_KEYS` (AES-256-GCM with AAD binding), keep durable MCP invocation claims and execution journals in D1 (`mcp_execution_invocations`), and keep idempotency responses, KV journal memos, list caches, and Undo snapshots under per-user key prefixes in `PIPELINE_KV`.
     - Store deployment secrets in Worker Secrets or local `.dev.vars` (never commit secrets). The watch app stores its credential at runtime using Android Keystore-backed encryption.
   - **Bounded loop:** Hard cap of **3 Gemini turns** per capture request.
4. **Testing Policy (Local PC, Zero Live Calls):**
   - Run Worker tests via `vitest` with Hono's `app.request()`, an in-memory KV mock, and mocked `fetch`. Verify actual D1 migrations and transaction behavior against a local test binding. Keep the live owner and Galaxy Watch checks separate.
   - **Zero real HTTP calls** to Google, Gemini, or remote MCP servers during `npm test`.

---

## 4. Orchestrator Execution Loop

```text
  [Read tickets.md]
         │
         ▼
  [Find Wave of Ready Tickets] ──(None left)──► [Run Final Full Suite & Summary]
         │
         ▼
  [Create Worktrees & Dispatch 6.1 Terra Subagents in Parallel]
         │
         ▼
  [Subagent Implements + Self-Tests in .worktrees/<ID>]
         │
         ▼
  [Orchestrator Review Gate]
    ├── 1. npm run typecheck (tsc --noEmit)
    ├── 2. npm test (vitest run)
    ├── 3. Diff Audit: Acceptance Criteria, Types in src/types/, `type` > `interface`, KISS & DRY
    │
    ├── PASS ──────────────────► [Merge to master (1 commit), Remove Worktree, Mark DONE]
    │
    └── FAIL (attempt < 3) ────► [Send Exact Feedback to Subagent] ──► (Loop back to Subagent)
         │
         └── (attempt == 3) ───► [Mark BLOCKED, Log Reason, Park/Clean Worktree]
```

### Step-by-Step Orchestrator Protocol

1. **Wave Selection:**
   - Scan `docs/tickets.md` for tickets with `Status: TODO` whose `Depends On` tickets are all `DONE`.
   - Dispatch all tickets in the current wave concurrently (their file scopes are disjoint to prevent merge conflicts).
2. **Worktree Creation:**
   ```bash
   git worktree add .worktrees/<TICKET-ID> -b feat/<TICKET-ID> master
   ```
3. **Subagent Dispatch:**
   - Pass the Subagent Prompt Template (Section 7) with the exact ticket block and relevant `src/types/` paths.
4. **Verification Gate (Run by Orchestrator inside `.worktrees/<TICKET-ID>`):**
   ```bash
   cd .worktrees/<TICKET-ID>/worker
   npm run typecheck
   npm test
   ```
   - Inspect `git diff master...feat/<TICKET-ID>` against the Review Checklist (Section 8).
5. **Feedback Loop (Max 3 Attempts):**
   - If any gate or checklist item fails, reply to the subagent with:
     - The exact failing command/test output or diff line.
     - The specific rule violated (e.g., *"DRY violation: `googleCalendar.ts` duplicates the Bearer+JSON fetch wrapper in `utils/http.ts`"* or *"Type `CalendarEventRecord` was defined inline instead of `src/types/sinks.ts`"*).
   - After 3 failed attempts on the same ticket, mark it `BLOCKED` and halt dependent waves.
6. **Merge & Commit (On `PASS`):**
   ```bash
   git checkout master
   git merge --squash feat/<TICKET-ID>
   git commit -m "feat(worker): <TICKET-ID> <ticket title>"
   git worktree remove .worktrees/<TICKET-ID>
   git branch -D feat/<TICKET-ID>
   ```
   - Update `docs/tickets.md` status to `DONE` and advance to the next wave.

---

## 5. Parallel Execution Waves (DAG)

| Wave | Tickets (Run in Parallel within Wave) | Depends On | Focus |
| :--- | :--- | :--- | :--- |
| **Wave 1** | `WKR-001` | — | Repo scaffold, Hono, Vitest, `KVNamespace` mock, `types/env.ts` |
| **Wave 2** | `WKR-002`, `WKR-003`, `WKR-004` | `WKR-001` | Domain/API types · Base64/Format/HTTP utils · Per-key Auth & Google OAuth |
| **Wave 3** | `WKR-005`, `WKR-006`, `WKR-007` | `WKR-002`, `WKR-003`, `WKR-004` | Google Tasks sink · Google Calendar sink · Google Keep adapter |
| **Wave 4** | `WKR-008` | `WKR-002` | 12 Gemini FunctionDeclarations & system prompt |
| **Wave 5** | `WKR-009` | `WKR-005`, `WKR-006`, `WKR-007`, `WKR-008` | Bounded 3-turn Gemini loop & parallel tool dispatcher |
| **Wave 6** | `WKR-010` | `WKR-004`, `WKR-009` | Router wiring, `/v1/capture`, idempotency, snapshot `DELETE` undo |
| **Wave 7** | `WKR-011` | `WKR-010` | Full mocked E2E acceptance test suite (incl. multi-user isolation) |
| **Wave 8** | `WKR-012` | `WKR-011` | Google Tasks and Calendar MCP, approvals, and backwards-compatible Undo |
| **Wave 9** | `WKR-014` → `WKR-015` → `WEAR-001` → `WKR-016` | `WKR-012` | Setup page, Google sign-in and consent, runtime watch pairing, and owner migration |

Wave 9 follows the dependencies in the [pairing tickets](tickets.md#wave-9--web-setup-and-watch-pairing). Before the owner rollout, exercise two isolated accounts in tests and verify linking, revocation, and relinking on the same watch install. Keep enrollment restricted to the owner until the public rollout work is complete. [Rollout and migration](design-doc.md#7-rollout-and-migration)

---

## 5.1 Wave 11 execution and review

**Figma page organization:** Organize the file by permanent product surface, never by implementation wave or ticket. Keep all watch designs on the existing Wear OS page and all browser administration designs on the Dashboard page. Add or update frames within these pages, keeping historical and new states organized by flow. Merge temporary design pages into the relevant product page before review.

After owner approval, follow the [Wave 11 tickets](tickets.md#wave-11--user-managed-mcp-integrations) and [MCP plan](custom-mcp-plan.md). The ticket-specific dependency graph governs ordering. Complete the Figma design ticket after plan approval and before UI implementation. Use Terra or Luna subagents for implementation and review, returning concrete feedback and rechecking until the review gate passes or the documented retry limit is reached. Run local SDK/Worker runtime and D1 checks, Worker typecheck/tests, Wear tests, and separate live integration/watch checks. Coordinate tickets that overlap files sequentially.

## 6. Historical Google MCP migration review (`WKR-012`)

This checklist records the original Wave 8 Google Tasks/Calendar migration review (Google Keep was subsequently removed and Google Workspace consent moved to user-managed integrations in Wave 11):

- Verify discovery and execution separately in the mock requests. Both Google endpoints use `tools/list` and `tools/call` with the documented Streamable HTTP headers, stateless client metadata, JSON-RPC correlation, and JSON/SSE parsing.
- Review midnight UTC and DST cases against the original `recorded_at` and IANA `timezone`. Tasks set the actual scheduled fields and use a separate deadline. Calendar sends the capture's local start/end and supports an explicit popup.
- Check lookup evidence before updates and deletes. Confirm Google's write before recording success. Show approval as pending and verify that the decision replays the exact saved call, with no second write on an ordinary retry. Treat an unknown write outcome as a separate state.
- Check Undo with MCP records and verify explicit `410 legacy_integration_removed` handling for removed legacy REST/Keep records. Verify Task schedule and Calendar reminder restoration, Task undelete, Calendar recreation, and pending approvals during capture and Undo.
- Run `npm run typecheck` and `npm test` from `worker/` before local integration. Follow the current [Wave 11 rollout and verification guide](design-doc.md#7-rollout-and-migration). Track live Google account, non-Google MCP server, and Galaxy Watch checks separately.

## 7. Subagent Prompt Template

```markdown
You are a 6.1 Terra Subagent working in an isolated git worktree: `.worktrees/<TICKET-ID>` (branch `feat/<TICKET-ID>`).

Read:
1. `docs/design-doc.md` (Worker sections)
2. `docs/agent-workflow.md` (Engineering Standards)
3. Ticket `<TICKET-ID>` in `docs/tickets.md`
4. Existing files in `worker/src/types/`

Rules:
- Stay strictly within the files specified by `<TICKET-ID>`.
- Put all new/shared types in `worker/src/types/` and use `type` (not `interface`).
- Follow KISS and DRY; reuse `worker/src/utils/` helpers.
- Write comprehensive Vitest tests using mocks only (zero real HTTP calls).
- Before finishing, run `cd worker && npm run typecheck && npm test` and verify 100% pass.

Report back with:
1. Files created/modified
2. Output of `npm run typecheck` and `npm test`
3. Line-by-line confirmation of each Acceptance Criterion
```

---

## 8. Orchestrator Review Checklist

Before merging any ticket to `master`, verify all 6 items:
- [ ] `npm run typecheck` exits `0` with zero errors.
- [ ] `npm test` exits `0` with all tests passing and zero live network calls.
- [ ] Every acceptance criterion in `docs/tickets.md` has both implementation and test coverage.
- [ ] All types are in `worker/src/types/` and use `type` over `interface`.
- [ ] No duplicated fetch/auth/error boilerplate (DRY) and no unnecessary complexity (KISS).
- [ ] No Node.js-only APIs or unsafe `String.fromCharCode(...bytes)` patterns.
