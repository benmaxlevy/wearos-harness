# Wave 11 — User-managed MCP integrations

**Status:** Owner-approved plan. Designs are organized in the [Wear OS page](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=0-1) and [Dashboard page](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=14-43). Implementation is tracked separately. See [implementation tickets](tickets.md#wave-11--user-managed-mcp-integrations).

## 1. Product scope

Turn the harness into a configurable voice assistant with remote MCP connections. Keep Google OpenID Connect sign-in for harness identity and watch pairing. Replace the dedicated Google Workspace consent flow with user-managed integrations. Remove Google Keep's execution bridge, tools, credentials and configuration. Google Tasks and Calendar become optional connections using the same setup and credential model as other servers. Preserve their scheduling, target resolution and Undo behaviors through service-specific adapters using the common MCP client.

Support remote HTTPS Streamable HTTP only, including JSON and streamed HTTP responses. Support both current stateless and earlier session-based Streamable HTTP protocol revisions that the selected SDK supports. Exclude stdio, legacy HTTP+SSE endpoints, local process launch, gateway hosting, arbitrary MCP Apps rendering, and generic resources/prompts support from this wave. Retain Gemini knowledge answers, optional existing Search, pairing, offline capture, and conversation follow-ups/history.

A fresh deployment is acceptable. Existing Google integration credentials need not be imported. Preserve existing account/history data where practical; a deliberate reset can instead be used during rollout. No reset is part of the documentation task. Retained legacy Keep records must remain readable and must not invoke the removed bridge. Pending captures/Undo from an incompatible deployment must terminate explicitly rather than replay against a different connection or account.

## 2. Browser experience

The authenticated `/setup` portal gains an Integrations area with a list of the user's servers, connection name, endpoint host, connection/authentication state, enabled tool count and actions to configure, reconnect, refresh tools, disable or delete. Account sign-in and watch management remain available. A user can create, edit and remove reusable OAuth profiles independently, with credentials masked after saving.

### Add connection

1. Enter a display name and HTTPS MCP URL. Probe using the SDK with bounded time and response sizes.
2. Choose Auto-detect (default), None, Token/API key, or OAuth 2.0. Discover standard OAuth metadata when available. Display an actionable error when HTTP transport or discovery is unsupported; allow explicit OAuth even when anonymous tool listing succeeds.
3. For OAuth, show the authorization issuer and scopes when discovered. Use automatic client identification/registration when advertised, or select/create a reusable OAuth profile when manual credentials are required. Allow optional scope and endpoint overrides for providers with incomplete metadata. Explicit overrides must be validated and bound to the intended issuer.
4. For static token/API key, accept a bearer token or validated custom authentication header. Never expose its value after saving. For OAuth, redirect the browser to the provider and resume the setup after consent. On successful authorization, discover tools and distinguish discovery from verified authorization; some tools may need additional scopes.
5. Show the discovered tool catalog and its permissions. The user can revise settings and refresh the catalog at any time. Connection status includes authorization required, connected, unavailable, disabled, and error. Failed setup can be retried without duplicating connections.

### Tool permissions

Each tool row has three mutually exclusive options, enforced by the Worker on every dispatch. Permissions are stored per user, connection and exact remote tool identity. New tools default to Ask unless a user explicitly sets Allow for a read tool (or any other tool). Server-provided annotations are informational. Default Ask applies to unknown and write tools; the owner may deliberately choose Allow for either through the dashboard.

| Policy | Agent catalog | Execution |
| --- | --- | --- |
| Deny | Hidden | Reject even when a cached model response requests it |
| Ask | Visible | Show an approval prompt for each individual invocation; approval applies once to that exact invocation |
| Allow | Visible | Execute immediately subject to server-side authorization/approval and ordinary validation |

A dashboard tool row displays its name, description, available read/write hints, and Deny / Ask / Allow controls. A saved Allow setting persists until the user changes it or a material tool revision requires review. A new invocation under Ask always needs a new decision; replays of that same approved invocation reuse the decision. Material changes to tool identity, schema or behavior invalidate pending approvals and reset an existing Allow permission to Ask for review. Preserve an explicit Deny across revisions of the same tool. Disabling a connection suppresses all its tools. Tool output and descriptions are untrusted data and do not authorize additional calls.

## 3. OAuth and connection state

Use the official TypeScript MCP SDK, selecting a release after validating the stateless 2026-07-28 and older Streamable HTTP client paths in the actual Cloudflare Worker runtime. Current v2 client documentation uses `@modelcontextprotocol/client`; pin a compatible version after the spike. If either protocol era or Google approval support cannot be demonstrated, record the specific SDK limitation as a blocker and resolve it before implementation proceeds. Implement an SDK authorization provider backed by user-scoped persistent storage for credentials, access/refresh tokens, issuer metadata and PKCE verifier. The browser callback resumes the corresponding SDK authorization flow.

| Configuration | Source |
| --- | --- |
| Authorization issuer, metadata, endpoints | Discovery or explicit validated overrides |
| Client ID and secret | Optional per-user reusable profile, metadata document identification, or dynamic registration |
| Scopes | Discovered suggestions plus optional per-connection configuration |
| OAuth callback | Harness-generated fixed HTTPS URL, with local development exception for browser redirect |
| OAuth transaction | Session-bound, expiring, single-use state and PKCE |
| Tokens | Connection-specific encrypted server-side storage, refresh and revocation handling |

Discover protected-resource metadata and authorization-server metadata. Prefer supported client metadata document identification, allow dynamic registration for compatibility, and prompt for registered client credentials if neither works. A missing registration endpoint alone does not prove manual credentials are required if metadata-document identification is supported. Bind registration and tokens to their issuer and resource/audience where applicable. Never reuse credentials across unrelated issuers. Profile sharing reuses registration credentials only; each connection retains its own authorization grant and requested scopes. Support step-up or reconnect when the provider reports insufficient scopes. Refresh credentials without watch interaction; return a reconnect requirement if refresh fails. Use the SDK's supported completion/reconnect path and protect against concurrent refresh overwriting a rotated token.

Google example: enter `https://gmailmcp.googleapis.com/mcp/v1`, choose OAuth, select a Google Workspace profile with a user-provided Google Cloud client ID and secret, and set Gmail scopes. Google's tool discovery may succeed without authentication. Its OAuth client must be created in a project with the relevant services enabled and the AI-powered agent setting selected. The user registers the harness callback URI in that project. Google-specific offline refresh parameters may require SDK configuration or a narrow provider extension. Keep Google sign-in credentials separate from these integration profiles. [Google setup](https://developers.google.com/workspace/guides/configure-mcp-servers/) · [SDK OAuth](https://ts.sdk.modelcontextprotocol.io/v2/clients/oauth) · [MCP protocol revision](https://blog.modelcontextprotocol.io/posts/2026-07-28/)

Use D1 for account-scoped connections, profiles, permission decisions, and expiring OAuth transactions. Store credential material encrypted with a deployment-managed secret, version encryption keys, and keep secrets out of logs, model prompts, browser HTML and capture journals. Define connection/profile deletion and token revocation where supported. Prevent cross-account reads and mutations on every route. Use HTTPS public endpoints, disallow credentials in URLs and unsafe headers, enforce outbound request validation including metadata and redirect targets, and test private/internal destination blocking and DNS rebinding in the deployed Worker and local environment. Establish the runtime’s actual outbound protections during the spike; fail closed for connections whose destination safety cannot be enforced. Keep session/CSRF protections and rate limits on setup mutations. Bind approval and journal entries to the user, connection, credential/grant identity, catalog version, tool and arguments.

## 4. Agent and execution

```mermaid
flowchart LR
    U[Browser setup] --> R[User connection registry]
    W[Wear OS] --> A[Capture agent]
    R --> A
    A <--> G[Gemini]
    A --> P[Tool dispatcher and permissions]
    P --> J[Approval and execution journal]
    P --> S[SDK HTTP client]
    S --> M[Remote MCP servers]
```

Discover and paginate tool catalogs, cache with bounded lifetime and user/connection identity, and refresh on request. Produce stable valid Gemini function names without collisions even between servers with identical tool names. Convert supported MCP JSON schemas into compatible Gemini declarations and validate the actual arguments against the original schema, including nested values; exclude unsupported definitions with a visible diagnostic. Scope each request's catalog to the active user's enabled connections and permissions. Adapter tools use the same permissions and credential dispatch path. Where Google Tasks/Calendar adapters are available, avoid exposing duplicate raw and adapted operations by default; document the mapping and allow relevant catalog management. Preserve timezone and date semantics, lookup evidence for updates/deletes, calendar reminders, task scheduling and snapshot-based Undo.

Keep the existing three-turn Gemini limit, time budget and bounded tool count/output size. Handle structured content and textual results without assuming every tool returns a JSON object. Model answers and generic actions retain provider/connection provenance; do not treat arbitrary tool results as verified success. A single unavailable connection must not prevent basic model answers or unrelated healthy integrations. Preserve search constraints and handling of mixed calls.

### Approval and replay

For Ask, create a stored pending invocation and return the existing approval-style response with generalized connection/tool/action labels and readable argument summary with sensitive values redacted and display text bounded independently from the stored exact arguments. Await Allow once or Deny on the watch. Bind the decision to the original invocation and never accept altered arguments from the client. Recheck current connection, permissions, grant identity and tool revision before executing. If a server also requests form elicitation, honor that additional approval independently of the local setting. SDK-supported non-approval elicitation that cannot be presented on the watch should fail clearly rather than invent input.

Store confirmed results and attempted writes. All unknown/write calls are conservatively treated as potentially non-idempotent regardless of annotation. Use transactional per-invocation claim/checkpoint state (for example D1 conditional update) to prevent concurrent dispatch across Worker isolates; after a sent call with an ambiguous result, report an unknown outcome instead of silently resending. Approval denial or revoked permission prevents execution. Changing a tool to Deny cancels its pending invocations. Changing Ask to Allow does not automatically execute an already pending invocation; the user must resolve the original prompt or initiate a new capture. Preserve partial completed actions when later operations fail. Reconnect, permission edits, catalog refresh or profile changes must not cause a queued approval to dispatch a different command under different credentials.

### Results, history, Undo

Extend the capture contract with generic connection/tool identity, confirmed action details, and explicit undo availability; keep the current fields compatible during coordinated rollout. A generic successful tool may return an answer, perform an action, or both. A generic action has no automatic reverse operation. Preserve existing Tasks/Calendar reversible entries scoped to the original connection and account. Show Undo only for actual reversible actions, with explicit partial-Undo wording for captures containing irreversible actions. A disconnected or changed-account connection must not be used to undo a previous action. Generic reverse-operation mappings are a later feature. Retained Keep history is display-only. Avoid silently treating unknown outcomes as success, and retain action-only results in conversation history as appropriate.

## 5. Wear OS and Figma

After the owner approves this plan and tickets, update the existing [Figma design](https://www.figma.com/design/Y09YMPmXYTq5PKMm6BStwO?node-id=0-1) using its current visual language. Add desktop/mobile setup views for the integration list, add server, authentication discovery, token entry, OAuth profile creation/selection and manual credentials, consent callback success/error, tool permission management, reconnect, disable and delete. Update watch designs for generic approval, declined action, connection-specific reconnect and retry, no-integration/general answer, successful generic actions with and without Undo, mixed/partial Undo, and unknown write outcome. Preserve the capture, pairing, answer and history flows. Use the actual design nodes as ticket references after review.

Keep watch designs on the existing Wear OS page and dashboard designs on the Dashboard page. Organize frames by user flow, independently of implementation waves.

Update watch network DTOs, intent/state and offline queue for generic connection authorization, permissions and explicit Undo availability; keep compact round-screen layouts. Background capture retries may wait for interactive permission/reconnect rather than execute an unapproved command. A watch continues to authenticate only to the harness. Browser handles service consent.

## 6. Delivery and review

Implement using the ticket dependency graph. Use Terra or Luna subagents, review each diff against acceptance criteria, run typecheck/tests and feed defects back to the same agent, repeat until passing (or record a concrete blocker after the workflow retry limit). Apply the same review loop to Figma after plan approval. Verify SDK and D1 claims with local Worker runtime tests; use mocked upstream HTTP for normal tests and separate opt-in live provider checks. Cover user isolation, OAuth auto and manual flows, anonymous discovery, refresh/reconnect, tool collision/schema rejection, permission changes, approvals, safe replay, partial actions and Undo, offline and older responses. Complete a live Google Tasks/Calendar connection and physical watch check separately. Fresh setup can replace legacy grants; document exact deployment and optional reset steps before any reset is executed.
