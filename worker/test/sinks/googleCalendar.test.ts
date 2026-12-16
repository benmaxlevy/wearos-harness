import { afterEach, expect, it, vi } from "vitest";
import { createEvent, updateEvent, revertEventEntry } from "../../src/sinks/googleCalendar";
import type { Env } from "../../src/types/env";
import { mockFetch } from "../helpers/mockFetch";
import { mockKv } from "../helpers/mockKv";
import { mockMcp } from "../helpers/mockMcp";

const zone = "America/New_York";
const recordedAt = "2026-03-08T06:50:00Z";
async function testEnv() {
  const env = { PIPELINE_KV: mockKv(), DEFAULT_CALENDAR_ID: "primary" } as Env;
  await env.PIPELINE_KV.put("oauth:google:access_token:u", "token");
  return env;
}
afterEach(() => vi.unstubAllGlobals());

it.each([
  ["todayT01:45:00", "2026-03-08T01:45:00", "2026-03-08T03:15:00"],
  ["+15m", "2026-03-08T03:05:00", "2026-03-08T03:35:00"],
  ["2026-03-08T19:00:00", "2026-03-08T19:00:00", "2026-03-08T19:30:00"],
])("creates a timed event across the DST boundary using %s", async (start_iso, startTime, endTime) => {
  const env = await testEnv();
  mockFetch([mockMcp("calendar", ({ params }) => {
    expect(params.name).toBe("create_event");
    expect(params.arguments).toEqual({
      calendarId: "primary", summary: "Dinner", startTime, endTime, allDay: false, timeZone: zone,
      useDefaultReminders: false, overrideReminders: [{ method: "popup", minutes: 0 }],
    });
    return { id: "event", summary: "Dinner" };
  })]);
  const created = await createEvent(env, "u", { summary: "Dinner", start_iso, popup_reminder_minutes: 0 }, recordedAt, zone);
  expect(created.undoEntry).toMatchObject({ backend: "mcp", external_id: "event" });
});

it("keeps all-day end dates exclusive", async () => {
  const env = await testEnv();
  mockFetch([mockMcp("calendar", ({ params }) => {
    expect(params.arguments).toMatchObject({ allDay: true, startTime: "2026-03-09T00:00:00", endTime: "2026-03-10T00:00:00" });
    return { id: "event", summary: "Away" };
  })]);
  await createEvent(env, "u", { summary: "Away", start_iso: "tomorrow", all_day: true }, recordedAt, zone);
});

it.each([
  { useDefaultReminders: true },
  { useDefaultReminders: false, overrideReminders: [{ method: "email", minutes: 60 }, { method: "popup", minutes: 20 }] },
])("restores the saved reminder configuration %j", async reminders => {
  const env = await testEnv();
  const event = { id: "event", summary: "Dinner", ...reminders };
  const patches: Record<string, unknown>[] = [];
  mockFetch([mockMcp("calendar", ({ params }) => {
    if (params.name === "get_event") return event;
    expect(params.name).toBe("update_event");
    patches.push(params.arguments);
    return event;
  })]);
  const updated = await updateEvent(env, "u", { event_id: "event", popup_reminder_minutes: 10 }, recordedAt, zone);
  await revertEventEntry(env, "u", updated.undoEntry);
  expect(patches).toEqual([
    { calendarId: "primary", eventId: "event", useDefaultReminders: false,
      overrideReminders: [{ method: "popup", minutes: 10 }] },
    { calendarId: "primary", eventId: "event", ...reminders },
  ]);
});

it("keeps the second instance of a clock time for an elapsed capture during the fall-back hour", async () => {
  const env = await testEnv();
  mockFetch([mockMcp("calendar", ({ params }) => {
    expect(params.arguments).toMatchObject({
      startTime: "2026-11-01T01:10:00-05:00",
      endTime: "2026-11-01T01:40:00-05:00",
      timeZone: zone,
    });
    return { id: "event", summary: "Dinner" };
  })]);
  await createEvent(env, "u", { summary: "Dinner", start_iso: "+20m" }, "2026-11-01T05:50:00Z", zone);
});
