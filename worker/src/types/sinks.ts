import type { CaptureAction, CaptureOp } from "./capture";

export type GoogleBackend = "mcp" | "rest";
export type McpTaskList = TaskListEntry & { backend: "mcp" };
export type McpTask = {
  id: string; title?: string; taskListId?: string; description?: string;
  scheduledDate?: string; scheduledTime?: string; timeZone?: string; deadlineDate?: string;
  completed?: boolean; deleted?: boolean;
};
export type McpTaskInput = { title?: string; notes?: string; scheduled_iso?: string; due_iso?: string };
export type EventReminder = { method: "popup" | "email"; minutes: number };
export type TaskListEntry = { id: string; title: string };
export type TaskStatus = "needsAction" | "completed";
export type TaskSnapshot = {
  id: string;
  title: string;
  notes?: string;
  due?: string;
  status?: TaskStatus;
  [key: string]: unknown;
};
export type TaskItem = TaskSnapshot & { list_id: string; backend?: GoogleBackend };
export type EventDateTime = { date?: string; dateTime?: string; timeZone?: string };
export type EventAttendee = { email?: string; displayName?: string; responseStatus?: string; [key: string]: unknown };
export type EventSnapshot = {
  id: string;
  summary?: string;
  start?: EventDateTime;
  end?: EventDateTime;
  location?: string;
  description?: string;
  attendees?: EventAttendee[];
  overrideReminders?: EventReminder[];
  useDefaultReminders?: boolean;
  recurrence?: string[];
  [key: string]: unknown;
};
export type CalendarEventItem = EventSnapshot;
type UndoFields = { op: CaptureOp; external_id: string; container_id: string; undone: boolean };
export type UndoEntry = UndoFields & (
  | { domain: "tasks"; backend?: GoogleBackend; connection_id?: string; grant_id?: string | null; changed?: string[]; before_snapshot: TaskSnapshot | null }
  | { domain: "calendar"; backend?: GoogleBackend; connection_id?: string; grant_id?: string | null; changed?: string[]; before_snapshot: EventSnapshot | null }
  // Retained read-only discriminant so legacy Keep Undo records fail explicitly.
  | { domain: "keep"; before_snapshot: Record<string, unknown> | null }
);
export type SinkMutationResult = { action: CaptureAction; undoEntry: UndoEntry };
export type GoogleTaskListsResponse = { items?: TaskListEntry[]; nextPageToken?: string };
export type GoogleTasksResponse = { items?: TaskSnapshot[]; nextPageToken?: string };
export type GoogleEventsResponse = { items?: EventSnapshot[]; nextPageToken?: string };
export type ListTasksInput = { list_name?: string; query?: string; include_completed?: boolean };
export type ListTasksOutput = TaskItem[];
export type CreateTaskInput = McpTaskInput & { title: string; list_name?: string };
export type UpdateTaskInput = {
  task_id: string; list_id: string; status?: TaskStatus;
} & McpTaskInput;
export type DeleteTaskInput = { task_id: string; list_id: string };
export type ListEventsInput = { time_min_iso?: string; time_max_iso?: string; query?: string; calendar_id?: string };
export type ListEventsOutput = CalendarEventItem[];
export type CreateEventInput = {
  summary: string; start_iso: string; end_iso?: string; all_day?: boolean;
  location?: string; description?: string; calendar_id?: string; popup_reminder_minutes?: number;
};
export type UpdateEventInput = {
  event_id: string; calendar_id?: string; summary?: string; start_iso?: string;
  end_iso?: string; all_day?: boolean; location?: string; description?: string;
  popup_reminder_minutes?: number; use_default_reminders?: boolean;
};
export type DeleteEventInput = { event_id: string; calendar_id?: string };
export type CreateTaskOutput = SinkMutationResult;
export type UpdateTaskOutput = SinkMutationResult;
export type DeleteTaskOutput = SinkMutationResult;
export type CreateEventOutput = SinkMutationResult;
export type UpdateEventOutput = SinkMutationResult;
export type DeleteEventOutput = SinkMutationResult;
