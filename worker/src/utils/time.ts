export function localTime(value: number | string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
    minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(value));
  const { year, month, day, hour, minute, second } = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return `${year}-${month}-${day}T${hour}:${minute}:${second}`;
}
