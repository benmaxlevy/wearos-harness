import { describe, expect, it } from "vitest";
import { TOOL_DECLARATIONS, buildSystemPrompt } from "../src/tools";

describe("tool declarations", () => {
  it("declares the eight Google Tasks and Calendar adapter tools without Keep", () => {
    const cases: Record<string, [string, string[]]> = {
      list_tasks: ["list_name:STRING,query:STRING,include_completed:BOOLEAN", []],
      create_task: ["title:STRING,due_iso:STRING,scheduled_iso:STRING,notes:STRING,list_name:STRING", ["title"]],
      update_task: ["task_id:STRING,list_id:STRING,title:STRING,due_iso:STRING,scheduled_iso:STRING,notes:STRING,status:STRING", ["task_id", "list_id"]],
      delete_task: ["task_id:STRING,list_id:STRING", ["task_id", "list_id"]],
      list_events: ["time_min_iso:STRING,time_max_iso:STRING,query:STRING,calendar_id:STRING", []],
      create_event: ["summary:STRING,start_iso:STRING,end_iso:STRING,popup_reminder_minutes:INTEGER,all_day:BOOLEAN,location:STRING,description:STRING,calendar_id:STRING", ["summary", "start_iso"]],
      update_event: ["event_id:STRING,calendar_id:STRING,summary:STRING,start_iso:STRING,end_iso:STRING,popup_reminder_minutes:INTEGER,all_day:BOOLEAN,location:STRING,description:STRING,use_default_reminders:BOOLEAN", ["event_id"]],
      delete_event: ["event_id:STRING,calendar_id:STRING", ["event_id"]],
    };
    expect(TOOL_DECLARATIONS).toHaveLength(8);
    expect(new Set(TOOL_DECLARATIONS.map(tool => tool.name)).size).toBe(8);
    for (const removed of ["search_notes", "create_note", "update_note", "delete_note"]) {
      expect(TOOL_DECLARATIONS.some(tool => tool.name === removed)).toBe(false);
    }
    for (const tool of TOOL_DECLARATIONS) {
      const [fields, required] = cases[tool.name]!;
      expect(tool.parameters.type).toBe("OBJECT");
      expect(tool.parameters.required).toEqual(required);
      expect(Object.entries(tool.parameters.properties ?? {}).map(([key, value]) => `${key}:${value.type}`).join(",")).toBe(fields);
    }
    expect(TOOL_DECLARATIONS.find(tool => tool.name === "update_task")?.parameters.properties?.status?.enum).toEqual(["needsAction", "completed"]);
  });
  it("includes context, guardrails, routing and response requirements without Keep", () => {
    const prompt = buildSystemPrompt("2026-01-01", "America/New_York", ["Work"]);
    for (const value of ["2026-01-01", "America/New_York", "Work", "relative dates", "Return a final JSON object with status, transcript, display_summary, display_subtitle, and optional answer", "Calendar", "Tasks", "list_tasks", "list_events", "target_not_found", "ambiguous_target", "independent", "status", "transcript", "display_summary", "display_subtitle", "48", "32", "empty_transcript"]) expect(prompt).toContain(value);
    expect(prompt).not.toContain("Keep");
    expect(prompt).not.toContain("search_notes");

    const zeroPrompt = buildSystemPrompt("2026-01-01", "America/New_York", [], undefined, { tasks: false, calendar: false });
    expect(zeroPrompt).toContain("No Google Tasks or Calendar tools are currently connected");
    expect(zeroPrompt).not.toContain("list_tasks");
    expect(zeroPrompt).not.toContain("list_events");
  });
});
