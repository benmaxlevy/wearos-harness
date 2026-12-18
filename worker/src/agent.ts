import type { Journal } from "./mcp";
import {
  McpExecutionError,
  dispatchDynamicMcpTool,
  replayExistingMcpInvocation,
} from "./integrations/dispatcher";
import { buildDynamicToolCatalog } from "./integrations/schema";
import type { Env } from "./types/env";
import type {
  AgentInput,
  AgentResult,
  AgentStatus,
  GeminiContent,
  GeminiGenerateResponse,
  GeminiPart,
  GeminiSchema,
} from "./types/gemini";
import type { CaptureAction } from "./types/capture";
import type {
  DynamicMcpExecutionSummary,
  GoogleAdapterContext,
} from "./types/integrations";
import type {
  UndoEntry,
  TaskListEntry,
  ListTasksInput,
  CreateTaskInput,
  UpdateTaskInput,
  DeleteTaskInput,
  ListEventsInput,
  CreateEventInput,
  UpdateEventInput,
  DeleteEventInput,
  SinkMutationResult,
  TaskItem,
  EventSnapshot,
} from "./types/sinks";
import {
  ADAPTER_TOOL_SERVICE,
  DEFAULT_CALENDAR_ID,
  REMOVED_KEEP_TOOLS,
  replayExistingAdapterInvocation,
  resolveGoogleAdapterConnections,
  resolveUndoAdapterContext,
  runWithAdapterGate,
} from "./sinks/googleAdapter";
import * as tasks from "./sinks/googleTasks";
import * as calendar from "./sinks/googleCalendar";
import { TOOL_DECLARATIONS, buildSystemPrompt } from "./tools";
import { arrayBufferToBase64 } from "./utils/base64";
import { formatDisplaySummary, formatDisplaySubtitle } from "./utils/format";
import { fetchJson, UpstreamError } from "./utils/http";

const AGENT_TIME_BUDGET_MS = 25_000;
const BUILTIN_TOOL_NAMES = new Set(TOOL_DECLARATIONS.map((d) => d.name));

type Call = Extract<GeminiPart, { functionCall: unknown }>["functionCall"];
type Evidence = { domain: string; container: string; ids: string[] };
function valid(value: unknown, schema: GeminiSchema): boolean {
  if (schema.type === "STRING")
    return (
      typeof value === "string" && (!schema.enum || schema.enum.includes(value))
    );
  if (schema.type === "INTEGER") return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 40320;
  if (schema.type === "BOOLEAN") return typeof value === "boolean";
  if (schema.type === "ARRAY")
    return (
      Array.isArray(value) &&
      value.every((v) => !!schema.items && valid(v, schema.items))
    );
  return false;
}
function validate(call: Call): void {
  const schema = TOOL_DECLARATIONS.find(
    (d) => d.name === call.name,
  )?.parameters;
  if (
    !schema ||
    !call.args ||
    typeof call.args !== "object" ||
    Array.isArray(call.args)
  )
    throw new UpstreamError(502, "gemini");
  if (schema.required?.some((key) => !(key in call.args)))
    throw new UpstreamError(502, "gemini");
  for (const [key, value] of Object.entries(call.args)) {
    if (!schema.properties?.[key] || !valid(value, schema.properties[key]))
      throw new UpstreamError(502, "gemini");
  }
}
function parseModelJson(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const parsed: unknown = JSON.parse(fenced ? fenced[1]! : trimmed);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
  return parsed as Record<string, unknown>;
}
export async function runCaptureAgent(
  env: Env,
  userId: string,
  input: AgentInput,
  journal?: Journal,
  beforeSearch?: (entries: UndoEntry[]) => Promise<void>,
): Promise<AgentResult> {
  const actions: CaptureAction[] = [];
  const undoEntries: UndoEntry[] = [];
  const mcpActions: DynamicMcpExecutionSummary[] = [];
  const evidence: Evidence[] = [];
  const transcript = input.kind === "text" ? input.transcript : "";
  const deadlineMs = Date.now() + AGENT_TIME_BUDGET_MS;
  const fallbackCaptureId = input.clientCaptureId ?? crypto.randomUUID();
  const adapterState = env.DB
    ? await resolveGoogleAdapterConnections(env.DB, userId)
    : undefined;
  const dynamicCatalog = adapterState
    ? await buildDynamicToolCatalog(
        adapterState.filteredRawTools,
        input.mcpDispatchOptions?.maxCatalogTools,
      )
    : undefined;
  const adapterDeclarations = adapterState?.adapterDeclarations ?? [];
  const allDeclarations = dynamicCatalog?.declarations.length
    ? [...adapterDeclarations, ...dynamicCatalog.declarations]
    : adapterDeclarations;
  const activeAdapters = {
    tasks: ["list_tasks", "create_task", "update_task", "delete_task"].some((name) =>
      adapterState?.activeAdapterToolNames.has(name),
    ),
    calendar: ["list_events", "create_event", "update_event", "delete_event"].some((name) =>
      adapterState?.activeAdapterToolNames.has(name),
    ),
  };
  const diagnostics = dynamicCatalog?.diagnostics.length ? dynamicCatalog.diagnostics : undefined;
  const result = (
    status: AgentStatus,
    summary = "",
    subtitle = "",
    text = transcript,
  ): AgentResult => ({
    status,
    transcript: text,
    actions,
    undoEntries,
    ...(mcpActions.length ? { mcpActions } : {}),
    ...(diagnostics ? { toolSchemaDiagnostics: diagnostics } : {}),
    display_summary: formatDisplaySummary(summary),
    display_subtitle: formatDisplaySubtitle(subtitle),
  });
  if (input.kind === "text" && !transcript.trim())
    return result("empty_transcript", "Nothing heard");
  let names: string[] = [];
  if (adapterState?.tasks?.enabledToolsByName.get("list_task_lists")?.permission === "allow") {
    try {
      names = (
        (await env.PIPELINE_KV.get<TaskListEntry[]>(
          tasks.taskListCacheKey(userId, adapterState.tasks.connection.id, adapterState.tasks.connection.activeGrantId),
          "json",
        )) ?? []
      ).map((x) => x.title);
    } catch {
      /* cache is optional */
    }
  }
  const contents: GeminiContent[] = [
    ...(input.context ?? []),
    {
      role: "user",
      parts: [
        input.kind === "text"
          ? { text: input.transcript }
          : {
              inlineData: {
                mimeType:
                  input.mimeType === "audio/mp4" ? "audio/m4a" : input.mimeType,
                data: arrayBufferToBase64(input.buffer),
              },
            },
      ],
    },
  ];
  const synthesize = () =>
    result(
      "ok",
      [...actions.map((a) => a.title), ...mcpActions.map((m) => `${m.connectionName}: ${m.toolName}`)]
        .join(", ") || "No changes",
    );
  const searchEnabled = env.GEMINI_SEARCH_ENABLED === "true";
  let searched = false;
  let sawServerSearch = false;
  let suggestions: string | undefined;
  const sources = new Set<string>();
  const run = async (): Promise<AgentResult> => {
    if (journal && await journal.get("search-nonreplayable"))
      throw new UpstreamError(409, "search_replay_unavailable");
    for (let turn = 0; turn < 3; turn++) {
      if (Date.now() >= deadlineMs) throw new UpstreamError(502, "upstream_error");
      const tools = [
        ...(allDeclarations.length ? [{ functionDeclarations: allDeclarations }] : []),
        ...(searchEnabled ? [{ googleSearch: {} }] : []),
      ];
      const generate = () => fetchJson<GeminiGenerateResponse>(
        `https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": env.GEMINI_API_KEY,
          },
          body: JSON.stringify({
            contents,
            systemInstruction: {
              parts: [
                {
                  text: buildSystemPrompt(
                    input.recordedAt,
                    input.timezone,
                    names,
                    dynamicCatalog?.promptSummaries,
                    activeAdapters,
                  ),
                },
              ],
            },
            ...(tools.length ? { tools } : {}),
            ...(searchEnabled ? { toolConfig: { includeServerSideToolInvocations: true } } : {}),
            generationConfig: { temperature: 0.1 },
          }),
        },
        "gemini",
      );
      // Grounding data cannot be journaled. Mark the request before dispatching any
      // calls from a grounded turn so a retry cannot regenerate different writes.
      const previous = journal && !searched ? await journal.get<{ value: GeminiGenerateResponse }>(`gemini-${turn}`) : null;
      if (!previous && searchEnabled && undoEntries.length && beforeSearch) await beforeSearch(undoEntries);
      const response = previous?.value ?? await generate();
      const candidate = response.candidates?.[0];
      const metadata = candidate?.groundingMetadata;
      const serverParts = Array.isArray(candidate?.content?.parts) && candidate.content.parts.some(part => part && typeof part === "object" && ("toolCall" in part || "toolResponse" in part));
      const grounded = (!!metadata && Object.keys(metadata).length > 0) || serverParts;
      if (grounded && !searched && journal) await journal.put("search-nonreplayable", true);
      if (grounded) {
        if (!searchEnabled) throw new UpstreamError(502, "search_attribution_unavailable");
        for (const chunk of Array.isArray(metadata?.groundingChunks) ? metadata.groundingChunks : []) if (typeof chunk?.web?.uri === "string" && chunk.web.uri.trim()) sources.add(chunk.web.uri);
        sawServerSearch = true;
        searched = true;
        if (Array.isArray(metadata?.webSearchQueries) && metadata.webSearchQueries.some(q => typeof q === "string" && q.trim()) && typeof metadata.searchEntryPoint?.renderedContent === "string" && metadata.searchEntryPoint.renderedContent.trim())
          suggestions = metadata.searchEntryPoint.renderedContent;
      }
      if (journal && !previous && !searched) await journal.put(`gemini-${turn}`, { value: response });
      const content = Array.isArray(response?.candidates)
        ? response.candidates[0]?.content
        : undefined;
      if (
        !Array.isArray(content?.parts) ||
        content.parts.some((part) => !part || typeof part !== "object")
      )
        throw new UpstreamError(502, "gemini");
      if (
        content.parts.some(
          (part) =>
            "functionCall" in part &&
            (!part.functionCall ||
              typeof part.functionCall !== "object" ||
              Array.isArray(part.functionCall)),
        )
      )
        throw new UpstreamError(502, "gemini");
      const calls = content.parts
        .filter(
          (p): p is GeminiPart & { functionCall: Call } => "functionCall" in p,
        )
        .map((p) => ({ ...p.functionCall, args: p.functionCall.args ?? {} }));
      if (grounded && calls.length) throw new UpstreamError(409, "search_mixed_unavailable");
      const text = content.parts
        .filter((p) => "text" in p && !p.thought)
        .map((p) => ("text" in p ? p.text : ""))
        .join("");
      const final = () => {
        if (sawServerSearch && !suggestions) throw new UpstreamError(502, "search_attribution_unavailable");
        try {
          const parsed = parseModelJson(text);
          if (
            typeof parsed.status !== "string" ||
            ![
              "ok",
              "target_not_found",
              "ambiguous_target",
              "empty_transcript",
              "no_integrations",
            ].includes(parsed.status) ||
            (parsed.status === "no_integrations" && allDeclarations.length > 0) ||
            typeof parsed.transcript !== "string" ||
            typeof parsed.display_summary !== "string" ||
            typeof parsed.display_subtitle !== "string"
          )
            throw new Error();
          if (parsed.answer !== undefined && typeof parsed.answer !== "string") throw new Error();
          return { ...result(
            parsed.status as AgentStatus,
            parsed.display_summary,
            parsed.display_subtitle,
            parsed.transcript,
          ), ...(typeof parsed.answer === "string" && parsed.answer.trim() ? { answer: parsed.answer } : {}), ...(searched && suggestions ? { search_used: true, search_suggestions_html: suggestions, ...(sources.size ? { search_source_count: sources.size } : {}) } : {}) };
        } catch {
          throw new UpstreamError(502, "gemini");
        }
      };
      if (!calls.length) {
        if (sawServerSearch && !suggestions) throw new UpstreamError(502, "search_attribution_unavailable");
        return final();
      }
      for (const call of calls) {
        if (REMOVED_KEEP_TOOLS.has(call.name)) {
          throw new McpExecutionError(
            "legacy_integration_removed",
            "Google Keep integration has been removed",
            { toolName: call.name },
          );
        }
        if (BUILTIN_TOOL_NAMES.has(call.name)) {
          validate(call);
        } else if (!dynamicCatalog?.byFunctionName.has(call.name) && !call.name.startsWith("mcp_")) {
          throw new UpstreamError(502, "gemini");
        }
      }
      const targets = new Set<string>();
      for (const { name, args } of calls) {
        if (!ADAPTER_TOOL_SERVICE.has(name) || !/^(update|delete)_/.test(name)) continue;
        // Let denied/removed tools fall through to dispatch (which checks replay or returns 403 tool_denied).
        if (!adapterState?.activeAdapterToolNames.has(name)) continue;
        const domain = ADAPTER_TOOL_SERVICE.get(name)!;
        const id = String(args[domain === "tasks" ? "task_id" : "event_id"]);
        const container =
          domain === "tasks"
            ? String(args.list_id)
            : String(args.calendar_id ?? DEFAULT_CALENDAR_ID);
        const target = `${domain}:${container}:${id}`;
        if (targets.has(target))
          return result("ambiguous_target", "Multiple mutations");
        targets.add(target);
        const matching = evidence.filter(
          (e) =>
            e.domain === domain &&
            (domain === "tasks" || e.container === container) &&
            e.ids.includes(domain === "tasks" ? `${container}\0${id}` : id),
        );
        if (!matching.length)
          return result("target_not_found", "Target not found");
        if (matching.some((e) => e.ids.length !== 1))
          return result("ambiguous_target", "Multiple matches");
      }
      const dispatchAdapter = async (
        call: Call,
        ctx: GoogleAdapterContext,
      ): Promise<TaskItem[] | EventSnapshot[] | SinkMutationResult> => {
        const args = call.args;
        switch (call.name) {
          case "list_tasks":
            return tasks.listTasks(env, userId, args as ListTasksInput, ctx);
          case "create_task":
            return tasks.createTask(env, userId, args as CreateTaskInput, input.recordedAt, input.timezone, ctx);
          case "update_task":
            return tasks.updateTask(env, userId, args as UpdateTaskInput, input.recordedAt, input.timezone, ctx);
          case "delete_task":
            return tasks.deleteTask(env, userId, args as DeleteTaskInput, ctx);
          case "list_events":
            return calendar.listEvents(
              env,
              userId,
              input.recordedAt,
              args as ListEventsInput,
              input.timezone,
              ctx,
            );
          case "create_event":
            return calendar.createEvent(
              env,
              userId,
              args as CreateEventInput,
              input.recordedAt,
              input.timezone,
              ctx,
            );
          case "update_event":
            return calendar.updateEvent(
              env,
              userId,
              args as UpdateEventInput,
              input.recordedAt,
              input.timezone,
              ctx,
            );
          case "delete_event":
            return calendar.deleteEvent(env, userId, args as DeleteEventInput, ctx);
          default:
            throw new UpstreamError(502, "gemini");
        }
      };
      const values: unknown[] = [];
      for (const [index, command] of calls.entries()) {
        if (Date.now() >= deadlineMs) throw new UpstreamError(502, "upstream_error");
        const stepKey = `tool-${turn}-${index}`;
        const dynamicBinding = dynamicCatalog?.byFunctionName.get(command.name);
        if (dynamicBinding || (!BUILTIN_TOOL_NAMES.has(command.name) && command.name.startsWith("mcp_"))) {
          if (!dynamicBinding) {
            if (env.DB) {
              const replayed = await replayExistingMcpInvocation(
                env.DB,
                userId,
                fallbackCaptureId,
                stepKey,
              );
              if (replayed) {
                mcpActions.push(replayed.summary);
                values.push(replayed.response);
                continue;
              }
            }
            throw new McpExecutionError(
              "tool_denied",
              "This integration tool is disabled or no longer available",
              { toolName: command.name },
            );
          }
          const remainingMs = Math.max(1_000, deadlineMs - Date.now());
          const configuredTimeout = input.mcpDispatchOptions?.timeoutMs ?? 15_000;
          const dispatched = await dispatchDynamicMcpTool({
            env,
            userId,
            clientCaptureId: fallbackCaptureId,
            stepKey,
            binding: dynamicBinding,
            args: command.args,
            decision: journal?.decision,
            options: {
              ...input.mcpDispatchOptions,
              timeoutMs: Math.min(configuredTimeout, remainingMs),
            },
          });
          mcpActions.push(dispatched.summary);
          values.push(dispatched.response);
          continue;
        }
        const adapterService = ADAPTER_TOOL_SERVICE.get(command.name);
        const resolved = adapterService ? adapterState?.[adapterService] : null;
        if (!adapterService || !resolved || !adapterState?.activeAdapterToolNames.has(command.name)) {
          if (env.DB) {
            const replayed = await replayExistingAdapterInvocation<
              TaskItem[] | EventSnapshot[] | SinkMutationResult
            >(env.DB, userId, fallbackCaptureId, stepKey, command.name, command.args);
            if (replayed.found) {
              values.push(replayed.value);
              if (!Array.isArray(replayed.value)) {
                actions.push(replayed.value.action);
                undoEntries.push(replayed.value.undoEntry);
              }
              continue;
            }
          }
          throw new McpExecutionError(
            "tool_denied",
            "This integration tool is disabled or no longer available",
            { toolName: command.name },
          );
        }
        const remainingMs = Math.max(1_000, deadlineMs - Date.now());
        const configuredTimeout = input.mcpDispatchOptions?.timeoutMs ?? 15_000;
        const adapterCtx: GoogleAdapterContext = {
          connectionId: resolved.connection.id,
          connectionName: resolved.connection.name,
          endpointUrl: resolved.connection.endpointUrl,
          endpointHost: resolved.connection.endpointHost,
          grantId: resolved.connection.activeGrantId,
          clientCaptureId: fallbackCaptureId,
          stepPrefix: stepKey,
          decision: journal?.decision,
          dispatchOptions: {
            ...input.mcpDispatchOptions,
            timeoutMs: Math.min(configuredTimeout, remainingMs),
          },
        };
        let value: TaskItem[] | EventSnapshot[] | SinkMutationResult;
        try {
          value = await runWithAdapterGate({
            env,
            userId,
            context: adapterCtx,
            primaryToolName: command.name,
            adapterArgs: command.args,
            execute: (ctx) => dispatchAdapter(command, ctx),
          });
        } catch (error) {
          if (!(error instanceof tasks.TaskUpdateInterrupted)) throw error;
          actions.push(error.mutation.action);
          undoEntries.push(error.mutation.undoEntry);
          throw error.cause;
        }
        values.push(value);
        if (!Array.isArray(value)) {
          actions.push(value.action);
          undoEntries.push(value.undoEntry);
        }
      }
      const parts: GeminiPart[] = [];
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        const value = values[i];
        if (!call || value === undefined) continue;
        const isDynamic =
          dynamicCatalog?.byFunctionName.has(call.name) ||
          (!BUILTIN_TOOL_NAMES.has(call.name) && call.name.startsWith("mcp_"));
        if (isDynamic) {
          parts.push({
            functionResponse: {
              name: call.name,
              ...(call.id ? { id: call.id } : {}),
              response: value as Record<string, unknown>,
            },
          });
          continue;
        }
        if (Array.isArray(value)) {
          const domain = call.name === "list_tasks" ? "tasks" : "calendar";
          if (domain === "tasks")
            evidence.push({
              domain,
              container: "",
              ids: value.map(
                (x) => `${"list_id" in x ? x.list_id : ""}\0${x.id}`,
              ),
            });
          else
            evidence.push({
              domain,
              container: String(call.args.calendar_id ?? DEFAULT_CALENDAR_ID),
              ids: value.map((x) => x.id),
            });
        }
        parts.push({
          functionResponse: {
            name: call.name,
            ...(call.id ? { id: call.id } : {}),
            response: { result: value },
          },
        });
      }
      contents.push(content, { role: "user", parts });
      if (
        text &&
        !calls.some(
          (call) =>
            /^list_/.test(call.name) ||
            dynamicCatalog?.byFunctionName.has(call.name) ||
            (!BUILTIN_TOOL_NAMES.has(call.name) && call.name.startsWith("mcp_")),
        )
      ) {
        try {
          return final();
        } catch {
          /* commentary is not a summary */
        }
      }
      if (
        turn === 2 &&
        calls.some(
          (c) =>
            /^list_/.test(c.name) ||
            dynamicCatalog?.byFunctionName.get(c.name)?.isReadOnly === true,
        ) &&
        !actions.length &&
        !mcpActions.some((m) => !m.isReadOnly)
      )
        throw new UpstreamError(502, "answer_unavailable");
      if (turn === 2) {
        if (sawServerSearch) throw new UpstreamError(502, "search_attribution_unavailable");
        return synthesize();
      }
    }
    return synthesize();
  };
  const compensate = async () => {
    const refreshedGrants = new Map<string, string>();
    for (let index = undoEntries.length - 1; index >= 0; index--) {
      const entry = undoEntries[index];
      if (!entry) continue;
      try {
        const ctx = await resolveUndoAdapterContext({
          env,
          userId,
          entry,
          captureId: `compensate-${fallbackCaptureId}`,
          index,
          refreshedGrants,
          dispatchOptions: input.mcpDispatchOptions,
        });
        if (entry.domain === "tasks")
          await tasks.revertTaskEntry(env, userId, entry, ctx);
        else if (entry.domain === "calendar")
          await calendar.revertEventEntry(env, userId, entry, ctx);
        undoEntries.splice(index, 1);
        actions.splice(index, 1);
      } catch {
        /* retain failed compensation for the caller */
      }
    }
  };
  let outcome: AgentResult;
  try {
    outcome = await run();
  } catch (error) {
    if (journal || mcpActions.length) {
      if (!actions.length && !mcpActions.length) throw error;
      return { ...result("ok", "Some changes completed"), failure: error };
    }
    await compensate();
    throw error;
  }
  if (outcome.status !== "ok" && (actions.length || mcpActions.length) && journal)
    return { ...result("ok", "Some changes completed"), failure: new UpstreamError(502, "gemini") };
  if (outcome.status !== "ok") await compensate();
  return outcome;
}
