import { getGoogleAccessToken } from "../auth";
import type { Env } from "../types/env";
import type {
  CreateEventInput, DeleteEventInput, EventDateTime, EventSnapshot,
  GoogleEventsResponse, ListEventsInput, SinkMutationResult, UndoEntry, UpdateEventInput,
} from "../types/sinks";
import { bearerHeaders, fetchJson, fetchOk, jsonRequest } from "../utils/http";

const base = "https://www.googleapis.com/calendar/v3";
const service = "google_calendar";
const calendarUrl = (id: string) => `${base}/calendars/${encodeURIComponent(id)}/events`;
const eventUrl = (calendar: string, id: string) => `${calendarUrl(calendar)}/${encodeURIComponent(id)}`;
const dateValue = (value: string, allDay: boolean): EventDateTime =>
  allDay ? { date: value.slice(0, 10) } : { dateTime: value };
const add = (value: string, ms: number) => new Date(new Date(value).getTime() + ms).toISOString();
const dayInstant = (value: string) => `${value.slice(0, 10)}T00:00:00.000Z`;

function result(op: "create" | "update" | "delete", calendar: string, event: EventSnapshot, before: EventSnapshot | null): SinkMutationResult {
  return {
    action: { domain: "calendar", op, title: event.summary ?? "", external_id: event.id, detail: "" },
    undoEntry: { domain: "calendar", op, external_id: event.id, container_id: calendar, before_snapshot: before, undone: false },
  };
}

export async function listEvents(env: Env, userId: string, recordedAt: string, input: ListEventsInput): Promise<EventSnapshot[]> {
  const token = await getGoogleAccessToken(env, userId);
  const params = new URLSearchParams({
    singleEvents: "true", orderBy: "startTime",
    timeMin: input.time_min_iso ?? add(recordedAt, -86400000),
    timeMax: input.time_max_iso ?? add(recordedAt, 14 * 86400000),
  });
  if (input.query !== undefined) params.set("q", input.query);
  const items: EventSnapshot[] = [];
  let page: string | undefined;
  do {
    if (page) params.set("pageToken", page);
    const response: GoogleEventsResponse = await fetchJson(`${calendarUrl(input.calendar_id ?? env.DEFAULT_CALENDAR_ID)}?${params}`, { headers: bearerHeaders(token) }, service);
    items.push(...(response.items ?? []));
    page = response.nextPageToken;
  } while (page && items.length < 15);
  return items.slice(0, 15);
}

export async function createEvent(env: Env, userId: string, input: CreateEventInput): Promise<SinkMutationResult> {
  const calendar = input.calendar_id ?? env.DEFAULT_CALENDAR_ID;
  const token = await getGoogleAccessToken(env, userId);
  const allDay = input.all_day ?? false;
  const body = {
    summary: input.summary,
    start: dateValue(input.start_iso, allDay),
    end: dateValue(input.end_iso ?? add(allDay ? dayInstant(input.start_iso) : input.start_iso, allDay ? 86400000 : 1800000), allDay),
    ...(input.location !== undefined && { location: input.location }),
    ...(input.description !== undefined && { description: input.description }),
  };
  const event = await fetchJson<EventSnapshot>(calendarUrl(calendar), { ...jsonRequest(body, token), method: "POST" }, service);
  return result("create", calendar, event, null);
}

export async function updateEvent(env: Env, userId: string, input: UpdateEventInput): Promise<SinkMutationResult> {
  const calendar = input.calendar_id ?? env.DEFAULT_CALENDAR_ID;
  const token = await getGoogleAccessToken(env, userId);
  const url = eventUrl(calendar, input.event_id);
  const before = await fetchJson<EventSnapshot>(url, { headers: bearerHeaders(token) }, service);
  const body: Record<string, unknown> = {};
  for (const key of ["summary", "location", "description"] as const) if (input[key] !== undefined) body[key] = input[key];
  if (input.start_iso !== undefined || input.end_iso !== undefined || input.all_day !== undefined) {
    const wasAllDay = !!before.start?.date;
    const allDay = input.all_day ?? wasAllDay;
    const oldStart = before.start?.date ?? before.start?.dateTime;
    const oldEnd = before.end?.date ?? before.end?.dateTime;
    let start = input.start_iso ?? oldStart;
    if (start && !allDay && /^\d{4}-\d{2}-\d{2}$/.test(start)) {
      start = dayInstant(start);
    }
    let end = input.end_iso ?? oldEnd;
    if (!input.end_iso && start && allDay !== wasAllDay) {
      end = add(allDay ? dayInstant(start) : start, allDay ? 86400000 : 1800000);
    } else if (input.start_iso && !input.end_iso && oldStart && oldEnd) {
      const previousStart = allDay ? dayInstant(oldStart) : oldStart;
      const previousEnd = allDay ? dayInstant(oldEnd) : oldEnd;
      const nextStart = allDay ? dayInstant(start!) : start!;
      end = add(nextStart, new Date(previousEnd).getTime() - new Date(previousStart).getTime());
    }
    if (end && !allDay && /^\d{4}-\d{2}-\d{2}$/.test(end)) {
      end = dayInstant(end);
    }
    if (start) body.start = { ...dateValue(start, allDay), [allDay ? "dateTime" : "date"]: null };
    if (end) body.end = { ...dateValue(end, allDay), [allDay ? "dateTime" : "date"]: null };
  }
  const event = await fetchJson<EventSnapshot>(url, { ...jsonRequest(body, token), method: "PATCH" }, service);
  return result("update", calendar, event, before);
}

export async function deleteEvent(env: Env, userId: string, input: DeleteEventInput): Promise<SinkMutationResult> {
  const calendar = input.calendar_id ?? env.DEFAULT_CALENDAR_ID;
  const token = await getGoogleAccessToken(env, userId);
  const url = eventUrl(calendar, input.event_id);
  const before = await fetchJson<EventSnapshot>(url, { headers: bearerHeaders(token) }, service);
  await fetchOk(url, { method: "DELETE", headers: bearerHeaders(token) }, service);
  return result("delete", calendar, before, before);
}

export async function revertEventEntry(env: Env, userId: string, entry: UndoEntry): Promise<void> {
  if (entry.domain !== "calendar") throw new Error("Expected calendar undo entry");
  const token = await getGoogleAccessToken(env, userId);
  const url = eventUrl(entry.container_id, entry.external_id);
  if (entry.op === "create") {
    await fetchOk(url, { method: "DELETE", headers: bearerHeaders(token) }, service);
    return;
  }
  if (!entry.before_snapshot) throw new Error("Missing calendar snapshot");
  if (entry.op === "update") {
    const body: Record<string, unknown> = {};
    for (const key of ["summary", "location", "description", "start", "end"] as const) {
      body[key] = entry.before_snapshot[key] ?? null;
    }
    if (entry.before_snapshot.start) body.start = { date: null, dateTime: null, timeZone: null, ...entry.before_snapshot.start };
    if (entry.before_snapshot.end) body.end = { date: null, dateTime: null, timeZone: null, ...entry.before_snapshot.end };
    await fetchOk(url, { ...jsonRequest(body, token), method: "PATCH" }, service);
    return;
  }
  const writable = ["summary", "location", "description", "start", "end", "attendees", "recurrence", "reminders", "visibility", "transparency", "colorId", "extendedProperties", "guestsCanInviteOthers", "guestsCanModify", "guestsCanSeeOtherGuests", "conferenceData", "attachments", "source", "status"];
  const body: Record<string, unknown> = {};
  for (const key of writable) if (key in entry.before_snapshot) body[key] = entry.before_snapshot[key];
  await fetchOk(calendarUrl(entry.container_id), { ...jsonRequest(body, token), method: "POST" }, service);
}
