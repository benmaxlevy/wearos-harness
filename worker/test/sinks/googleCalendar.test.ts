import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createEvent, deleteEvent, listEvents, revertEventEntry, updateEvent } from "../../src/sinks/googleCalendar";
import type { Env } from "../../src/types/env";
import { mockKv } from "../helpers/mockKv";
import { mockFetch } from "../helpers/mockFetch";

const base = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const event = { id: "e", summary: "Old", start: { dateTime: "2025-01-01T10:00:00Z" }, end: { dateTime: "2025-01-01T11:00:00Z" }, attendees: [{ email: "a@example.com" }] };
let env: Env;
beforeEach(async () => {
  env = { PIPELINE_KV: mockKv(), DEFAULT_CALENDAR_ID: "primary" } as Env;
  await env.PIPELINE_KV.put("oauth:google:access_token:u", "token");
});
afterEach(() => vi.unstubAllGlobals());
const json = (body: unknown) => Response.json(body);

it("uses the default window, follows empty pages and caps results", async () => {
  const first = `${base}?singleEvents=true&orderBy=startTime&timeMin=2024-12-31T00%3A00%3A00.000Z&timeMax=2025-01-15T00%3A00%3A00.000Z`;
  mockFetch([
    { method: "GET", url: first, response: json({ items: [], nextPageToken: "next" }) },
    { method: "GET", url: `${first}&pageToken=next`, response: json({ items: Array.from({ length: 20 }, (_, i) => ({ id: String(i) })) }) },
  ]);
  expect(await listEvents(env, "u", "2025-01-01T00:00:00Z", {})).toHaveLength(15);
});

it.each([
  [false, { dateTime: "2025-01-01T10:30:00.000Z" }],
  [true, { date: "2025-01-02" }],
])("creates events with appropriate default end and undoes creation", async (all_day, end) => {
  const fetch = mockFetch([
    { method: "POST", url: base, response: async request => {
      const body = await request.json() as { start: unknown; end: unknown };
      expect(body.start).toEqual(all_day ? { date: "2025-01-01" } : { dateTime: "2025-01-01T10:00:00Z" });
      expect(body.end).toEqual(end);
      expect(request.headers.get("Authorization")).toBe("Bearer token");
      return json(event);
    } },
    { method: "DELETE", url: `${base}/e`, response: new Response(null, { status: 204 }) },
  ]);
  const created = await createEvent(env, "u", { summary: "Test", start_iso: "2025-01-01T10:00:00Z", all_day });
  await revertEventEntry(env, "u", created.undoEntry);
  fetch.assertCalls(2);
});

it("snapshots updates, preserves duration and restores removed fields", async () => {
  let patches = 0;
  mockFetch([
    { method: "GET", url: `${base}/e`, response: json(event) },
    { method: "PATCH", url: `${base}/e`, response: async request => {
      const body = await request.json() as Record<string, unknown>;
      if (patches++ === 0) {
        expect(body.end).toEqual({ dateTime: "2025-01-02T11:00:00.000Z", date: null });
        expect(body.attendees).toBeUndefined();
      } else {
        expect(body).toEqual({
          summary: "Old",
          location: null,
          description: null,
          start: { date: null, dateTime: "2025-01-01T10:00:00Z", timeZone: null },
          end: { date: null, dateTime: "2025-01-01T11:00:00Z", timeZone: null },
        });
      }
      return json(event);
    } },
  ]);
  const updated = await updateEvent(env, "u", { event_id: "e", start_iso: "2025-01-02T10:00:00Z" });
  expect(updated.undoEntry.before_snapshot).toEqual(event);
  await revertEventEntry(env, "u", updated.undoEntry);
  expect(patches).toBe(2);
});

it("snapshots deletes and recreates the event on undo", async () => {
  mockFetch([
    { method: "GET", url: `${base}/e`, response: json(event) },
    { method: "DELETE", url: `${base}/e`, response: new Response(null, { status: 204 }) },
    { method: "POST", url: base, response: async request => {
      expect(await request.json()).toEqual({ summary: event.summary, start: event.start, end: event.end, attendees: event.attendees });
      return json(event);
    } },
  ]);
  const deleted = await deleteEvent(env, "u", { event_id: "e" });
  expect(deleted.undoEntry.before_snapshot).toEqual(event);
  await revertEventEntry(env, "u", deleted.undoEntry);
});

it("uses the local calendar date for offset-crossing all-day creation", async () => {
  mockFetch([{
    method: "POST", url: base, response: async request => {
      const body = await request.json() as { start: unknown; end: unknown };
      expect(body.start).toEqual({ date: "2026-12-15" });
      expect(body.end).toEqual({ date: "2026-12-16" });
      return json(event);
    },
  }]);
  await createEvent(env, "u", {
    summary: "All day", start_iso: "2026-12-15T23:30:00-05:00", all_day: true,
  });
});

it("preserves all-day duration when the new start crosses a UTC date boundary", async () => {
  const prior = { id: "e", start: { date: "2026-12-01" }, end: { date: "2026-12-03" } };
  mockFetch([
    { method: "GET", url: `${base}/e`, response: json(prior) },
    { method: "PATCH", url: `${base}/e`, response: async request => {
      const body = await request.json() as { start: unknown; end: unknown };
      expect(body.start).toEqual({ date: "2026-12-15", dateTime: null });
      expect(body.end).toEqual({ date: "2026-12-17", dateTime: null });
      return json(prior);
    } },
  ]);
  await updateEvent(env, "u", { event_id: "e", start_iso: "2026-12-15T23:30:00-05:00" });
});

it("uses one day when converting a timed event to all-day", async () => {
  mockFetch([
    { method: "GET", url: `${base}/e`, response: json(event) },
    { method: "PATCH", url: `${base}/e`, response: async request => {
      const body = await request.json() as { start: unknown; end: unknown };
      expect(body.start).toEqual({ date: "2026-12-15", dateTime: null });
      expect(body.end).toEqual({ date: "2026-12-16", dateTime: null });
      return json(event);
    } },
  ]);
  await updateEvent(env, "u", {
    event_id: "e", all_day: true, start_iso: "2026-12-15T23:30:00-05:00",
  });
});

it("uses RFC 3339 and thirty minutes when converting an all-day event to timed", async () => {
  const prior = { id: "e", start: { date: "2026-12-15" }, end: { date: "2026-12-16" } };
  mockFetch([
    { method: "GET", url: `${base}/e`, response: json(prior) },
    { method: "PATCH", url: `${base}/e`, response: async request => {
      const body = await request.json() as { start: unknown; end: unknown };
      expect(body.start).toEqual({ dateTime: "2026-12-15T00:00:00.000Z", date: null });
      expect(body.end).toEqual({ dateTime: "2026-12-15T00:30:00.000Z", date: null });
      return json(prior);
    } },
  ]);
  await updateEvent(env, "u", { event_id: "e", all_day: false });
});
