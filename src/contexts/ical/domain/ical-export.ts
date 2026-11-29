import type { DayWindow } from "./ical-dates";

import { ICAL_EXPORT_SUMMARY, ICAL_EXPORT_UID_DOMAIN } from "./ical.constants";
import { addDays, eachDay } from "./ical-dates";

/** Reservation holding nights (checkout exclusive, like DTEND). */
export interface ExportReservation {
  id: number;
  checkin: string;
  checkout: string;
  updated_at?: Date | null;
}

/** Manual / maintenance block (end_date inclusive). Never `external`. */
export interface ExportBlock {
  id: number;
  start_date: string;
  end_date: string;
  updated_at?: Date | null;
}

export interface RoomCalendarInput {
  roomId: number;
  window: DayWindow;
  reservations: readonly ExportReservation[];
  blocks: readonly ExportBlock[];
  /** Nights with availability.is_available = false. */
  closedDays: readonly string[];
  /** DTSTAMP of the closed ranges (latest availability change). */
  closedStamp?: Date | null;
}

export interface DayRange {
  /** First night (inclusive). */
  start: string;
  /** Last night (inclusive). */
  end: string;
}

interface CalendarEvent {
  uid: string;
  start: string;
  /** Exclusive (DTEND). */
  endExclusive: string;
  summary: string;
  stamp: Date | null | undefined;
}

/** Consecutive days grouped into inclusive ranges (input in any order). */
export function groupDayRanges(days: readonly string[]): DayRange[] {
  const sorted = [...new Set(days)].sort();
  const ranges: DayRange[] = [];
  for (const day of sorted) {
    const last = ranges.at(-1);
    if (last && addDays(last.end, 1) === day) {
      last.end = day;
    } else {
      ranges.push({ start: day, end: day });
    }
  }
  return ranges;
}

function escapeText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll(";", String.raw`\;`)
    .replaceAll(",", String.raw`\,`)
    .replaceAll(/\r?\n/g, String.raw`\n`);
}

/** RFC 5545 3.1: lines longer than 75 octets are folded. */
function foldLine(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) {
    return line;
  }
  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char, "utf8");
    const limit = parts.length === 0 ? 75 : 74;
    if (currentBytes + size > limit) {
      parts.push(current);
      current = "";
      currentBytes = 0;
    }
    current += char;
    currentBytes += size;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

function basicDay(day: string): string {
  return day.replaceAll("-", "");
}

const EPOCH_STAMP = "20260101T000000Z";

function basicStamp(stamp: Date | null | undefined): string {
  if (!(stamp instanceof Date) || Number.isNaN(stamp.getTime())) {
    return EPOCH_STAMP;
  }
  return stamp
    .toISOString()
    .replaceAll(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}

function uid(kind: string, id: string | number): string {
  return `v4p-${kind}-${String(id)}@${ICAL_EXPORT_UID_DOMAIN}`;
}

function nightsOf(start: string, lastNight: string): string[] {
  return lastNight < start ? [] : eachDay(start, lastNight);
}

/**
 * Public .ics of one room: reservations holding nights, manual/maintenance
 * blocks and closed nights not covered by those (grouped in ranges). Fixed
 * summaries, no guest data, stable UIDs and DTSTAMPs (so the ETag only
 * changes when the calendar does). Pure.
 */
export function buildRoomCalendar(input: RoomCalendarInput): string {
  const events: CalendarEvent[] = [];
  const covered = new Set<string>();

  for (const reservation of input.reservations) {
    events.push({
      uid: uid("res", reservation.id),
      start: reservation.checkin,
      endExclusive: reservation.checkout,
      summary: ICAL_EXPORT_SUMMARY.RESERVED,
      stamp: reservation.updated_at,
    });
    for (const night of nightsOf(
      reservation.checkin,
      addDays(reservation.checkout, -1),
    )) {
      covered.add(night);
    }
  }

  for (const block of input.blocks) {
    events.push({
      uid: uid("block", block.id),
      start: block.start_date,
      endExclusive: addDays(block.end_date, 1),
      summary: ICAL_EXPORT_SUMMARY.UNAVAILABLE,
      stamp: block.updated_at,
    });
    for (const night of nightsOf(block.start_date, block.end_date)) {
      covered.add(night);
    }
  }

  const closed = input.closedDays.filter(
    day =>
      day >= input.window.from && day <= input.window.to && !covered.has(day),
  );
  for (const range of groupDayRanges(closed)) {
    events.push({
      uid: uid("closed", `${input.roomId}-${range.start}`),
      start: range.start,
      endExclusive: addDays(range.end, 1),
      summary: ICAL_EXPORT_SUMMARY.UNAVAILABLE,
      stamp: input.closedStamp,
    });
  }

  events.sort(
    (left, right) =>
      left.start.localeCompare(right.start) ||
      left.uid.localeCompare(right.uid),
  );

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//viajes4patas//Booking iCal//ES",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:viajes4patas",
  ];
  for (const event of events) {
    lines.push(
      "BEGIN:VEVENT",
      `UID:${event.uid}`,
      `DTSTAMP:${basicStamp(event.stamp)}`,
      `DTSTART;VALUE=DATE:${basicDay(event.start)}`,
      `DTEND;VALUE=DATE:${basicDay(event.endExclusive)}`,
      `SUMMARY:${escapeText(event.summary)}`,
      "TRANSP:OPAQUE",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(line => foldLine(line)).join("\r\n")}\r\n`;
}
