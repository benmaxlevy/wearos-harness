import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../src/tools";

describe("system prompt", () => {
  it("includes time anchoring, generic MCP rules, and JSON output requirements without hardcoded adapter rules", () => {
    const prompt = buildSystemPrompt("2026-01-01T10:00:00Z", "America/New_York", [
      {
        functionName: "mcp_tasks_list_task_lists_deadbeef",
        connectionName: "Google Tasks",
        endpointHost: "tasksmcp.googleapis.com",
        toolName: "list_task_lists",
        permission: "allow",
        isReadOnly: true,
      },
    ]);
    for (const value of [
      "2026-01-01T10:00:00Z",
      "America/New_York",
      "Local recording wall time:",
      "relative dates",
      "delayed uploads",
      "target_not_found",
      "ambiguous_target",
      "no_integrations",
      "Return a final JSON object with status, transcript, display_summary, display_subtitle, and optional answer",
      "48",
      "32",
      "mcp_tasks_list_task_lists_deadbeef",
      "list_task_lists",
    ]) {
      expect(prompt).toContain(value);
    }
    for (const removed of [
      "Available task lists",
      "scheduled_iso",
      "due_iso",
      "popup_reminder_minutes",
      "list_tasks",
      "list_events",
      "cannot be automatically undone",
    ]) {
      expect(prompt).not.toContain(removed);
    }

    const barePrompt = buildSystemPrompt("2026-01-01T10:00:00Z", "America/New_York");
    expect(barePrompt).not.toContain("Connected user integrations");
    expect(barePrompt).toContain("no_integrations");
  });
});
