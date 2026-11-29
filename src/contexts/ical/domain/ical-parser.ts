import type { CalendarComponent, ParameterValue, VEvent } from "node-ical";
import type { DayWindow } from "./ical-dates";

import { createHash } from "node:crypto";

import { expandRecurringEvent, sync } from "node-ical";

import { ICAL_LIMITS } from "./ical.constants";
import { addDays, dayInTimeZone } from "./ical-dates";

/** One busy range imported from an external calendar. */
export interface ExternalEvent {
  uid: string;
  /** First blocked night (inclusive). */
  start_date: string;
  /** Last blocked night (inclusive: DTEND - 1 day). */
  end_date: string;
  summary: string | null;
}

export interface IcalParseOptions {
  window: DayWindow;
  /** Zone used to turn DATE-TIME values into days (the property's). */
  timeZone: string;
  maxEvents?: number;
}

export class IcalParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IcalParseError";
  }
}

type DateValue = Date & { dateOnly?: true };

interface RawInstance {
  start: DateValue;
  end: DateValue | undefined;
  fullDay: boolean;
}

function isVEvent(
  component: CalendarComponent | undefined,
): component is VEvent {
  return (component as { type?: unknown } | undefined)?.type === "VEVENT";
}

function isValidDate(value: unknown): value is DateValue {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

/**
 * node-ical builds DATE values at local midnight of the server: read them
 * back with local getters. DATE-TIME values are real instants: take the day
 * in the property's zone.
 */
function toDay(value: DateValue, fullDay: boolean, timeZone: string): string {
  if (fullDay) {
    const year = String(value.getFullYear()).padStart(4, "0");
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return dayInTimeZone(value, timeZone);
}

function textValue(value: ParameterValue | undefined): string | null {
  let raw: string | null = null;
  if (typeof value === "string") {
    raw = value;
  } else if (typeof value === "object" && "val" in value) {
    raw = String(value.val);
  }
  const trimmed = raw?.replaceAll(/\s+/g, " ").trim() ?? "";
  return trimmed === ""
    ? null
    : trimmed.slice(0, ICAL_LIMITS.MAX_SUMMARY_LENGTH);
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeUid(uid: unknown): string | null {
  if (typeof uid !== "string") {
    return null;
  }
  const trimmed = uid.trim();
  if (trimmed === "") {
    return null;
  }
  // Longer than the column: a stable digest instead of a cut (no clashes).
  return trimmed.length > ICAL_LIMITS.MAX_UID_LENGTH
    ? `h:${hash(trimmed)}`
    : trimmed;
}

function instancesOf(event: VEvent, window: DayWindow): RawInstance[] {
  if (!isValidDate(event.start)) {
    return [];
  }
  const fullDay = event.datetype === "date" || event.start.dateOnly === true;
  if (!event.rrule) {
    return [
      {
        start: event.start,
        end: isValidDate(event.end) ? event.end : undefined,
        fullDay,
      },
    ];
  }
  // Recurring events (rare in channel feeds): expand within the window.
  const from = new Date(`${addDays(window.from, -1)}T00:00:00Z`);
  const to = new Date(`${addDays(window.to, 1)}T23:59:59Z`);
  return expandRecurringEvent(event, {
    from,
    to,
    expandOngoing: true,
    maxIterations: 5000,
  })
    .filter(instance => isValidDate(instance.start))
    .map(instance => ({
      start: instance.start,
      end: isValidDate(instance.end) ? instance.end : undefined,
      fullDay: instance.isFullDay,
    }));
}

/**
 * Busy ranges of an iCalendar body (VEVENTs only):
 * - CANCELLED and TRANSPARENT (free) events are ignored;
 * - DTEND is exclusive, so end_date = DTEND - 1 (never before start_date);
 * - DATE-TIME values become days in `timeZone`;
 * - only events overlapping `window` are kept;
 * - an event without UID gets one from the hash of its dates.
 * Throws IcalParseError when the body is not an iCalendar.
 */
export function parseIcalEvents(
  body: string,
  options: IcalParseOptions,
): ExternalEvent[] {
  if (!/BEGIN:VCALENDAR/i.test(body)) {
    throw new IcalParseError("El contenido no es un calendario iCal.");
  }
  let data: Record<string, CalendarComponent | undefined>;
  try {
    data = sync.parseICS(body) as Record<string, CalendarComponent | undefined>;
  } catch (error) {
    throw new IcalParseError(
      `Calendario iCal no válido: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const byUid = new Map<string, ExternalEvent>();
  for (const component of Object.values(data)) {
    if (!isVEvent(component)) {
      continue;
    }
    const status = String(component.status ?? "").toUpperCase();
    const transparency = String(component.transparency ?? "").toUpperCase();
    if (status === "CANCELLED" || transparency === "TRANSPARENT") {
      continue;
    }
    const baseUid = normalizeUid(component.uid);
    const summary = textValue(component.summary);
    const recurring = Boolean(component.rrule);

    for (const instance of instancesOf(component, options.window)) {
      const startDate = toDay(
        instance.start,
        instance.fullDay,
        options.timeZone,
      );
      const endExclusive = instance.end
        ? toDay(instance.end, instance.fullDay, options.timeZone)
        : addDays(startDate, 1);
      const lastNight = addDays(endExclusive, -1);
      // ISO days compare as strings (a same-day event keeps its day).
      const endDate = [startDate, lastNight].sort().at(-1) ?? startDate;

      if (endDate < options.window.from || startDate > options.window.to) {
        continue;
      }

      let uid = `nouid:${hash(`${startDate}|${endDate}`).slice(0, 32)}`;
      if (baseUid !== null) {
        uid = recurring ? `${baseUid}#${startDate}` : baseUid;
      }
      if (byUid.has(uid)) {
        // Same UID twice (bad feed): keep both ranges, distinct keys.
        uid = `${uid}#${startDate}`;
      }
      if (uid.length > ICAL_LIMITS.MAX_UID_LENGTH) {
        uid = `h:${hash(uid)}`;
      }
      if (byUid.has(uid)) {
        continue;
      }
      byUid.set(uid, {
        uid,
        start_date: startDate,
        end_date: endDate,
        summary,
      });
    }
  }

  const max = options.maxEvents ?? ICAL_LIMITS.MAX_EVENTS_PER_FEED;
  return [...byUid.values()]
    .sort(
      (left, right) =>
        left.start_date.localeCompare(right.start_date) ||
        left.uid.localeCompare(right.uid),
    )
    .slice(0, max);
}
