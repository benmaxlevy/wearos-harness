import { describe, expect, it } from "vitest";
import { TOOL_DECLARATIONS, buildSystemPrompt } from "../src/tools";

describe("tool declarations", () => {
  it("declares the twelve tools and their complete parameter schemas", () => {
    const cases: Record<string, [string, string[]]> = {
      list_tasks: ["list_name:STRING,query:STRING,include_completed:BOOLEAN", []],
      create_task: ["title:STRING,due_iso:STRING,scheduled_iso:STRING,notes:STRING,list_name:STRING", ["title"]],
      update_task: ["task_id:STRING,list_id:STRING,title:STRING,due_iso:STRING,scheduled_iso:STRING,notes:STRING,status:STRING", ["task_id", "list_id"]],
      delete_task: ["task_id:STRING,list_id:STRING", ["task_id", "list_id"]],
      list_events: ["time_min_iso:STRING,time_max_iso:STRING,query:STRING,calendar_id:STRING", []],
      create_event: ["summary:STRING,start_iso:STRING,end_iso:STRING,popup_reminder_minutes:INTEGER,all_day:BOOLEAN,location:STRING,description:STRING,calendar_id:STRING", ["summary", "start_iso"]],
      update_event: ["event_id:STRING,calendar_id:STRING,summary:STRING,start_iso:STRING,end_iso:STRING,popup_reminder_minutes:INTEGER,all_day:BOOLEAN,location:STRING,description:STRING,use_default_reminders:BOOLEAN", ["event_id"]],
      delete_event: ["event_id:STRING,calendar_id:STRING", ["event_id"]],
      search_notes: ["query:STRING,labels:ARRAY,include_archived:BOOLEAN", ["query"]],
      create_note: ["title:STRING,body:STRING,list_items:ARRAY,labels:ARRAY", ["title"]],
      update_note: ["note_id:STRING,title:STRING,replace_body:STRING,append_text:STRING,add_list_items:ARRAY,remove_list_items:ARRAY,check_list_items:ARRAY", ["note_id"]],
      delete_note: ["note_id:STRING", ["note_id"]],
    };
    expect(TOOL_DECLARATIONS).toHaveLength(12);
    expect(new Set(TOOL_DECLARATIONS.map(tool => tool.name)).size).toBe(12);
    for (const tool of TOOL_DECLARATIONS) {
      const [fields, required] = cases[tool.name]!;
      expect(tool.parameters.type).toBe("OBJECT");
      expect(tool.parameters.required).toEqual(required);
      expect(Object.entries(tool.parameters.properties ?? {}).map(([key, value]) => `${key}:${value.type}`).join(",")).toBe(fields);
      for (const value of Object.values(tool.parameters.properties ?? {})) {
        if (value.type === "ARRAY") expect(value.items?.type).toBe("STRING");
      }
    }
    expect(TOOL_DECLARATIONS.find(tool => tool.name === "update_task")?.parameters.properties?.status?.enum).toEqual(["needsAction", "completed"]);
  });
  it("includes context, guardrails, routing and response requirements", () => {
    const prompt = buildSystemPrompt("2026-01-01", "America/New_York", ["Work"]);
    for (const value of ["2026-01-01", "America/New_York", "Work", "relative dates", "without a deadline", "Return a final JSON object with exactly these fields: status, transcript, display_summary, display_subtitle", "Calendar", "Tasks", "Keep", "list_tasks", "list_events", "search_notes", "target_not_found", "ambiguous_target", "independent", "status", "transcript", "display_summary", "display_subtitle", "48", "32", "empty_transcript"]) expect(prompt).toContain(value);
  });
});
