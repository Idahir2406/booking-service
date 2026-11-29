/** Calendar-day helpers (YYYY-MM-DD strings, UTC arithmetic). Pure. */

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDay(value: string): boolean {
  return ISO_DAY.test(value);
}

/** DB `date` columns come back as "YYYY-MM-DD" or as a Date. */
export function toIsoDay(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value ?? "").slice(0, 10);
}

export function addDays(day: string, amount: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

export function addMonths(day: string, amount: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + amount);
  return date.toISOString().slice(0, 10);
}

/** Calendar day of `instant` in `timeZone` (e.g. Europe/Madrid). */
export function dayInTimeZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const part = (type: string) =>
    parts.find(item => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

export interface DayWindow {
  /** First day (inclusive). */
  from: string;
  /** Last day (inclusive). */
  to: string;
}

/** today .. today + months, today taken in `timeZone`. */
export function horizonWindow(
  now: Date,
  months: number,
  timeZone: string,
): DayWindow {
  const from = dayInTimeZone(now, timeZone);
  return { from, to: addMonths(from, months) };
}

/** Every day from `from` to `to` (both inclusive). */
export function eachDay(from: string, to: string): string[] {
  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}
