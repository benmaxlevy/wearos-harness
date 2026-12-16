import { UpstreamError } from "./http";

const dayMs = 86400000;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const localPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

export function localTime(value: number | string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(value));
  const { year, month, day, hour, minute, second } = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${year}-${month}-${day}T${hour}:${minute}:${second}`;
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
}

// Resolve a local wall time using the offsets on both sides of any nearby clock change.
export function localInstant(wall: string, zone: string): number {
  const target = Date.parse(wall + "Z");
  if (!Number.isFinite(target)) throw new UpstreamError(502, "invalid_time");
  const candidates = [-dayMs, dayMs].map(delta => {
    const sample = target + delta;
    return target - (Date.parse(localTime(sample, zone) + "Z") - sample);
  }).filter(instant => localTime(instant, zone) === wall);
  if (!candidates.length) throw new UpstreamError(502, "invalid_time");
  return Math.min(...candidates);
}

export function captureTime(value: string, recordedAt: string, zone: string): string {
  const relative = /^(today|tomorrow|yesterday)(T.*)?$/.exec(value);
  if (relative) {
    const days = relative[1] === "tomorrow" ? 1 : relative[1] === "yesterday" ? -1 : 0;
    value = addDays(localTime(recordedAt, zone).slice(0, 10), days) + (relative[2] ?? "");
  }
  const elapsed = /^\+(\d{1,6})m$/.exec(value);
  if (elapsed) return localTime(Date.parse(recordedAt) + Number(elapsed[1]) * 60000, zone);
  if (datePattern.test(value) && new Date(value).toJSON()?.slice(0, 10) === value) return value;
  if (localPattern.test(value)) {
    const wall = value.length === 16 ? value + ":00" : value;
    localInstant(wall, zone);
    return wall;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
      Number.isFinite(Date.parse(value))) return localTime(value, zone);
  throw new UpstreamError(502, "invalid_time");
}

// Use local ISO times in MCP. An offset disambiguates the second occurrence during a fold.
export function calendarTime(instant: number, zone: string): string {
  const wall = localTime(instant, zone);
  if (localInstant(wall, zone) === Math.floor(instant / 1000) * 1000) return wall;
  const minutes = (Date.parse(wall + "Z") - Math.floor(instant / 1000) * 1000) / 60000;
  const hh = String(Math.floor(Math.abs(minutes) / 60)).padStart(2, "0");
  const mm = String(Math.abs(minutes) % 60).padStart(2, "0");
  return wall + (minutes < 0 ? "-" : "+") + hh + ":" + mm;
}

export function eventTime(value: string, recordedAt: string, zone: string, allDay: boolean): string {
  const resolved = captureTime(value, recordedAt, zone);
  if (allDay) return resolved.slice(0, 10) + "T00:00:00";
  if (!resolved.includes("T")) return resolved + "T00:00:00";
  if (/^\+\d{1,6}m$/.test(value))
    return calendarTime(Date.parse(recordedAt) + Number(value.slice(1, -1)) * 60000, zone);
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? calendarTime(Date.parse(value), zone) : resolved;
}

export function eventInstant(value: string, zone: string): number {
  return /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : localInstant(value, zone);
}
