import { getGoogleAccessToken } from "../auth";
import type { Env } from "../types/env";
import type { UndoEntry } from "../types/sinks";
import { bearerHeaders, fetchOk, jsonRequest } from "../utils/http";

const base = "https://www.googleapis.com/calendar/v3";
const service = "google_calendar";
const calendarUrl = (id: string) => `${base}/calendars/${encodeURIComponent(id)}/events`;
const eventUrl = (calendar: string, id: string) => `${calendarUrl(calendar)}/${encodeURIComponent(id)}`;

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
