import { findIcalConflicts } from "@/src/contexts/ical/domain/ical-conflicts";
import { diffExternalBlocks } from "@/src/contexts/ical/domain/ical-diff";
import {
  buildRoomCalendar,
  groupDayRanges,
} from "@/src/contexts/ical/domain/ical-export";
import { maskFeedUrl } from "@/src/contexts/ical/domain/ical-url";

function event(uid: string, start: string, end: string) {
  return { uid, start_date: start, end_date: end, summary: "Reserved" };
}

describe("diffExternalBlocks", () => {
  it("inserts new, updates changed, removes gone, keeps unchanged", () => {
    const diff = diffExternalBlocks(
      [
        {
          id: 1,
          external_uid: "same",
          start_date: "2026-12-01",
          end_date: "2026-12-03",
          summary: "Reserved",
        },
        {
          id: 2,
          external_uid: "moved",
          start_date: "2026-12-10",
          end_date: "2026-12-12",
          summary: "Reserved",
        },
        {
          id: 3,
          external_uid: "gone",
          start_date: "2026-12-20",
          end_date: "2026-12-21",
          summary: "Reserved",
        },
        {
          id: 4,
          external_uid: "same",
          start_date: "2026-12-01",
          end_date: "2026-12-03",
          summary: "Reserved",
        },
      ],
      [
        event("same", "2026-12-01", "2026-12-03"),
        event("moved", "2026-12-11", "2026-12-14"),
        event("new", "2027-01-05", "2027-01-06"),
      ],
    );
    expect(diff.insert.map(item => item.uid)).toEqual(["new"]);
    expect(diff.update).toEqual([
      { id: 2, event: event("moved", "2026-12-11", "2026-12-14") },
    ]);
    // gone + duplicated uid
    expect(diff.remove).toEqual([3, 4]);
  });

  it("an empty feed removes every block", () => {
    const diff = diffExternalBlocks(
      [
        {
          id: 9,
          external_uid: "x",
          start_date: "2026-12-01",
          end_date: "2026-12-01",
          summary: null,
        },
      ],
      [],
    );
    expect(diff).toEqual({ insert: [], update: [], remove: [9] });
  });
});

describe("findIcalConflicts", () => {
  it("matches shared nights only (checkout day is free)", () => {
    const conflicts = findIcalConflicts(
      [
        { external_uid: "a", start_date: "2026-12-05", end_date: "2026-12-06" },
        { external_uid: "b", start_date: "2026-12-10", end_date: "2026-12-10" },
      ],
      [
        // checkout 12-05: last night 12-04 -> no clash with "a"
        { id: 1, checkin: "2026-12-01", checkout: "2026-12-05" },
        // nights 12-06..12-07 -> clashes with "a" (12-06)
        { id: 2, checkin: "2026-12-06", checkout: "2026-12-08" },
        // starts the day after "b"
        { id: 3, checkin: "2026-12-11", checkout: "2026-12-12" },
      ],
    );
    expect(
      conflicts.map(item => [item.external_uid, item.reservation_id]),
    ).toEqual([["a", 2]]);
  });
});

describe("buildRoomCalendar", () => {
  const window = { from: "2026-11-23", to: "2028-05-23" };

  it("exports reservations, blocks (end + 1) and uncovered closed ranges", () => {
    const ics = buildRoomCalendar({
      roomId: 7,
      window,
      reservations: [
        {
          id: 55,
          checkin: "2026-12-01",
          checkout: "2026-12-04",
          updated_at: new Date("2026-11-20T10:00:00Z"),
        },
      ],
      blocks: [{ id: 9, start_date: "2026-12-10", end_date: "2026-12-12" }],
      closedDays: [
        "2026-12-02", // covered by the reservation
        "2026-12-11", // covered by the block
        "2026-12-20",
        "2026-12-21",
        "2026-12-22",
        "2026-12-30",
        "2026-11-01", // outside the window
      ],
    });
    const lines = ics.split("\r\n");
    expect(lines[0]).toBe("BEGIN:VCALENDAR");
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);

    expect(ics).toContain("UID:v4p-res-55@viajes4patas.com");
    expect(ics).toContain("DTSTAMP:20261120T100000Z");
    expect(ics).toContain(
      "DTSTART;VALUE=DATE:20261201\r\nDTEND;VALUE=DATE:20261204",
    );
    expect(ics).toContain("SUMMARY:Reservado – viajes4patas");

    expect(ics).toContain("UID:v4p-block-9@viajes4patas.com");
    expect(ics).toContain(
      "DTSTART;VALUE=DATE:20261210\r\nDTEND;VALUE=DATE:20261213",
    );

    expect(ics).toContain("UID:v4p-closed-7-2026-12-20@viajes4patas.com");
    expect(ics).toContain(
      "DTSTART;VALUE=DATE:20261220\r\nDTEND;VALUE=DATE:20261223",
    );
    expect(ics).toContain("UID:v4p-closed-7-2026-12-30@viajes4patas.com");
    expect(ics).not.toContain("v4p-closed-7-2026-12-02");
    expect(ics).not.toContain("v4p-closed-7-2026-12-11");
    expect(ics).not.toContain("20261101");
    expect(lines.filter(line => line === "BEGIN:VEVENT")).toHaveLength(4);
  });

  it("is deterministic (stable ETag between polls)", () => {
    const input = {
      roomId: 1,
      window,
      reservations: [{ id: 1, checkin: "2026-12-01", checkout: "2026-12-02" }],
      blocks: [],
      closedDays: ["2027-01-01"],
    };
    expect(buildRoomCalendar(input)).toBe(buildRoomCalendar(input));
  });

  it("groups consecutive days", () => {
    expect(
      groupDayRanges(["2026-12-03", "2026-12-01", "2026-12-02", "2026-12-05"]),
    ).toEqual([
      { start: "2026-12-01", end: "2026-12-03" },
      { start: "2026-12-05", end: "2026-12-05" },
    ]);
  });
});

describe("maskFeedUrl", () => {
  it("never returns the token in path or query", () => {
    const masked = maskFeedUrl(
      "https://www.airbnb.es/calendar/ical/12345678.ics?s=abcdefSECRET",
    );
    expect(masked).toBe("https://www.airbnb.es/calendar/…");
    expect(masked).not.toContain("SECRET");
    expect(masked).not.toContain("12345678");
    expect(
      maskFeedUrl("https://admin.booking.com/hotel/hoteladmin/ical.html?t=tok"),
    ).toBe("https://admin.booking.com/hotel/…");
  });
});
