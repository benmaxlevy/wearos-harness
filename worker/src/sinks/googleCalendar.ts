import type { Env } from "../types/env";
import type { GoogleAdapterContext } from "../types/integrations";
import type {
  CreateEventInput, DeleteEventInput, EventDateTime, EventSnapshot,
  ListEventsInput, SinkMutationResult, UndoEntry, UpdateEventInput,
} from "../types/sinks";
import { UpstreamError } from "../utils/http";
import { addDays, calendarTime, eventInstant, eventTime } from "../utils/time";
import { DEFAULT_CALENDAR_ID, createAdapterCaller } from "./googleAdapter";

function result(
  op: "create" | "update" | "delete",
  calendar: string,
  event: EventSnapshot,
  before: EventSnapshot | null,
  context: GoogleAdapterContext,
  changed?: string[],
): SinkMutationResult {
  if (!event.id) throw new UpstreamError(502, "google_calendar");
  return {
    action: { domain: "calendar", op, title: event.summary ?? "", external_id: event.id, backend: "mcp", provider: "Google Calendar", connection_id: context.connectionId, connection_name: context.connectionName, reversible: true,
      detail: event.start?.dateTime ?? event.start?.date ?? "" },
    undoEntry: {
      domain: "calendar",
      op,
      external_id: event.id,
      container_id: calendar,
      backend: "mcp",
      connection_id: context.connectionId,
      grant_id: context.grantId,
      before_snapshot: before,
      changed,
      undone: false,
    },
  };
}

export async function listEvents(
  env: Env,
  userId: string,
  recordedAt: string,
  input: ListEventsInput,
  zone: string,
  context: GoogleAdapterContext,
): Promise<EventSnapshot[]> {
  const mcp = createAdapterCaller(env, userId, context);
  const anchor = Date.parse(recordedAt);
  const args = {
    calendarId: input.calendar_id ?? DEFAULT_CALENDAR_ID,
    orderBy: "startTime", timeZone: zone, fullText: input.query, pageSize: 15,
    startTime: input.time_min_iso ? eventTime(input.time_min_iso, recordedAt, zone, false) : calendarTime(anchor - 86400000, zone),
    endTime: input.time_max_iso ? eventTime(input.time_max_iso, recordedAt, zone, false) : calendarTime(anchor + 14 * 86400000, zone),
  };
  const events: EventSnapshot[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 12; page++) {
    const response = await mcp<{ events?: EventSnapshot[]; nextPageToken?: string }>(
      "list_events", { ...args, pageToken }, false, `page-${page}`,
    );
    events.push(...(response.events ?? []).filter(event => event.status !== "cancelled"));
    if (events.length >= 15) return events.slice(0, 15);
    pageToken = response.nextPageToken;
    if (!pageToken) return events;
  }
  throw new UpstreamError(502, "google_calendar_pagination");
}

function reminder(input: CreateEventInput | UpdateEventInput): Record<string, unknown> {
  if (input.popup_reminder_minutes !== undefined)
    return { useDefaultReminders: false, overrideReminders: [{ method: "popup", minutes: input.popup_reminder_minutes }] };
  if ("use_default_reminders" in input && input.use_default_reminders !== undefined)
    return { useDefaultReminders: input.use_default_reminders };
  return {};
}

function defaultEnd(start: string, allDay: boolean, zone: string): string {
  return allDay ? addDays(start.slice(0, 10), 1) + "T00:00:00"
    : calendarTime(eventInstant(start, zone) + 1800000, zone);
}

export async function createEvent(
  env: Env,
  userId: string,
  input: CreateEventInput,
  recordedAt: string,
  zone: string,
  context: GoogleAdapterContext,
): Promise<SinkMutationResult> {
  const calendarId = input.calendar_id ?? DEFAULT_CALENDAR_ID;
  const allDay = input.all_day ?? /^\d{4}-\d{2}-\d{2}$|^(today|tomorrow|yesterday)$/.test(input.start_iso);
  const startTime = eventTime(input.start_iso, recordedAt, zone, allDay);
  const endTime = input.end_iso ? eventTime(input.end_iso, recordedAt, zone, allDay) : defaultEnd(startTime, allDay, zone);
  const mcp = createAdapterCaller(env, userId, context);
  const event = await mcp<EventSnapshot>("create_event", {
    calendarId, summary: input.summary, startTime, endTime, allDay, timeZone: zone,
    location: input.location, description: input.description, ...reminder(input),
  }, true);
  return result("create", calendarId, event, null, context);
}

function snapshotTime(value: EventDateTime | undefined, zone: string): string {
  if (value?.date) return value.date + "T00:00:00";
  if (value?.dateTime) return /(?:Z|[+-]\d{2}:\d{2})$/.test(value.dateTime)
    ? calendarTime(Date.parse(value.dateTime), zone) : value.dateTime;
  throw new UpstreamError(502, "google_calendar_snapshot");
}

export async function updateEvent(
  env: Env,
  userId: string,
  input: UpdateEventInput,
  recordedAt: string,
  zone: string,
  context: GoogleAdapterContext,
): Promise<SinkMutationResult> {
  const calendarId = input.calendar_id ?? DEFAULT_CALENDAR_ID;
  const eventId = input.event_id;
  const mcp = createAdapterCaller(env, userId, context);
  const before = await mcp<EventSnapshot>("get_event", { calendarId, eventId });
  if (before.id !== eventId || before.status === "cancelled") throw new UpstreamError(502, "google_calendar_snapshot");
  const patch: Record<string, unknown> = reminder(input);
  for (const key of ["summary", "location", "description"] as const)
    if (input[key] !== undefined) patch[key] = input[key];
  if (input.start_iso !== undefined || input.end_iso !== undefined || input.all_day !== undefined) {
    const wasAllDay = !!before.start?.date;
    const allDay = input.all_day ?? wasAllDay;
    patch.timeZone = zone;
    if (input.start_iso) patch.startTime = eventTime(input.start_iso, recordedAt, zone, allDay);
    if (input.end_iso) patch.endTime = eventTime(input.end_iso, recordedAt, zone, allDay);
    if (input.all_day !== undefined) {
      const oldStart = snapshotTime(before.start, zone);
      const oldEnd = snapshotTime(before.end, zone);
      const start = typeof patch.startTime === "string"
        ? patch.startTime : eventTime(oldStart, recordedAt, zone, allDay);
      patch.allDay = allDay;
      patch.startTime = start;
      if (patch.endTime === undefined) {
        if (allDay !== wasAllDay) patch.endTime = defaultEnd(start, allDay, zone);
        else if (allDay) {
          const days = (Date.parse(oldEnd + "Z") - Date.parse(oldStart + "Z")) / 86400000;
          patch.endTime = addDays(start.slice(0, 10), days) + "T00:00:00";
        } else {
          const duration = eventInstant(oldEnd, zone) - eventInstant(oldStart, zone);
          patch.endTime = calendarTime(eventInstant(start, zone) + duration, zone);
        }
      }
    }
  }
  const event = await mcp<EventSnapshot>("update_event", { calendarId, eventId, ...patch }, true);
  return result("update", calendarId, event, before, context, Object.keys(patch));
}

export async function deleteEvent(
  env: Env,
  userId: string,
  input: DeleteEventInput,
  context: GoogleAdapterContext,
): Promise<SinkMutationResult> {
  const calendarId = input.calendar_id ?? DEFAULT_CALENDAR_ID;
  const eventId = input.event_id;
  const mcp = createAdapterCaller(env, userId, context);
  const before = await mcp<EventSnapshot>("get_event", { calendarId, eventId });
  if (before.id !== eventId || before.status === "cancelled") throw new UpstreamError(502, "google_calendar_snapshot");
  const deleted = await mcp<EventSnapshot>("delete_event", { calendarId, eventId }, true);
  if (deleted.id !== eventId || deleted.status !== "cancelled") throw new UpstreamError(502, "google_calendar");
  return result("delete", calendarId, before, before, context);
}

export async function revertEventEntry(
  env: Env,
  userId: string,
  entry: UndoEntry,
  context: GoogleAdapterContext,
): Promise<void> {
  if (entry.domain !== "calendar") throw new Error("Expected calendar undo entry");
  if (entry.backend !== "mcp") throw new Error("Legacy REST calendar Undo is unavailable");
  const mcp = createAdapterCaller(env, userId, context);
  const { container_id: calendarId, external_id: eventId, before_snapshot: before } = entry;
  if (entry.op === "create") {
    const deleted = await mcp<EventSnapshot>("delete_event", { calendarId, eventId }, true);
    if (deleted.id !== eventId || deleted.status !== "cancelled") throw new UpstreamError(502, "google_calendar");
    return;
  }
  if (!before) throw new Error("Missing event snapshot");
  const patch: Record<string, unknown> = {};
  const recreate = entry.op === "delete";
  const changed = (field: string) => recreate || entry.changed?.includes(field);
  for (const key of ["summary", "location", "description"] as const)
    if (changed(key)) patch[key] = before[key] ?? "";
  if (changed("timeZone")) {
    const timeZone = before.start?.timeZone ?? before.end?.timeZone;
    const keepOffset = (value?: EventDateTime) =>
      !timeZone && value?.dateTime ? value.dateTime : snapshotTime(value, timeZone ?? "UTC");
    Object.assign(patch, { allDay: !!before.start?.date, timeZone,
      startTime: keepOffset(before.start), endTime: keepOffset(before.end) });
  }
  if (changed("useDefaultReminders") || changed("overrideReminders")) {
    patch.useDefaultReminders = before.useDefaultReminders ?? !before.overrideReminders?.length;
    if (!patch.useDefaultReminders) patch.overrideReminders = before.overrideReminders ?? [];
  }
  if (recreate) {
    const recreated = await mcp<EventSnapshot>("create_event", {
      calendarId, ...patch, recurrenceData: before.recurrence, visibility: before.visibility,
      colorId: before.colorId, availability: before.availability, eventType: before.eventType,
      workingLocationProperties: before.workingLocationProperties, guestPermissions: before.guestPermissions,
      googleMeetUrl: before.conferenceUrl, attachments: before.attachments,
      attendees: before.attendees?.filter(attendee => attendee.email && !attendee.organizer)
        .map(({ email, optionalAttendee, resource }) => ({ email, optionalAttendee, resource })),
    }, true);
    if (!recreated.id) throw new UpstreamError(502, "google_calendar");
    return;
  }
  const restored = await mcp<EventSnapshot>("update_event", { calendarId, eventId, ...patch }, true);
  if (restored.id !== eventId) throw new UpstreamError(502, "google_calendar");
}
