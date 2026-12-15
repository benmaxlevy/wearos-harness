import type { CaptureAction, CaptureOp } from "./capture";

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
export type TaskItem = TaskSnapshot & { list_id: string };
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
  [key: string]: unknown;
};
export type CalendarEventItem = EventSnapshot;
export type KeepChecklistItem = { text: string; checked: boolean; [key: string]: unknown };
export type KeepNoteItem = {
  id: string;
  title: string;
  body?: string;
  list_items?: KeepChecklistItem[];
  labels?: string[];
  [key: string]: unknown;
};
export type NoteSnapshot = KeepNoteItem;
type UndoFields = { op: CaptureOp; external_id: string; container_id: string; undone: boolean };
export type UndoEntry = UndoFields & (
  | { domain: "tasks"; before_snapshot: TaskSnapshot | null }
  | { domain: "calendar"; before_snapshot: EventSnapshot | null }
  | { domain: "keep"; before_snapshot: NoteSnapshot | null }
);
export type SinkMutationResult = { action: CaptureAction; undoEntry: UndoEntry };
export type GoogleTaskListsResponse = { items?: TaskListEntry[]; nextPageToken?: string };
export type GoogleTasksResponse = { items?: TaskSnapshot[]; nextPageToken?: string };
export type GoogleEventsResponse = { items?: EventSnapshot[]; nextPageToken?: string };
export type ListTasksInput = { list_name?: string; query?: string; include_completed?: boolean };
export type ListTasksOutput = TaskItem[];
export type CreateTaskInput = { title: string; due_iso?: string; notes?: string; list_name: string };
export type UpdateTaskInput = {
  task_id: string; list_id: string; title?: string; due_iso?: string;
  notes?: string; status?: TaskStatus;
};
export type DeleteTaskInput = { task_id: string; list_id: string };
export type ListEventsInput = { time_min_iso?: string; time_max_iso?: string; query?: string; calendar_id?: string };
export type ListEventsOutput = CalendarEventItem[];
export type CreateEventInput = {
  summary: string; start_iso: string; end_iso?: string; all_day?: boolean;
  location?: string; description?: string; calendar_id?: string;
};
export type UpdateEventInput = {
  event_id: string; calendar_id?: string; summary?: string; start_iso?: string;
  end_iso?: string; all_day?: boolean; location?: string; description?: string;
};
export type DeleteEventInput = { event_id: string; calendar_id?: string };
export type SearchNotesInput = { query: string; labels?: string[]; include_archived?: boolean };
export type SearchNotesOutput = KeepNoteItem[];
export type CreateNoteInput = { title: string; body?: string; list_items?: string[]; labels?: string[] };
export type UpdateNoteInput = {
  note_id: string; title?: string; replace_body?: string; append_text?: string;
  add_list_items?: string[]; remove_list_items?: string[]; check_list_items?: string[];
};
export type DeleteNoteInput = { note_id: string };
export type CreateTaskOutput = SinkMutationResult;
export type UpdateTaskOutput = SinkMutationResult;
export type DeleteTaskOutput = SinkMutationResult;
export type CreateEventOutput = SinkMutationResult;
export type UpdateEventOutput = SinkMutationResult;
export type DeleteEventOutput = SinkMutationResult;
export type CreateNoteOutput = SinkMutationResult;
export type UpdateNoteOutput = SinkMutationResult;
export type DeleteNoteOutput = SinkMutationResult;
