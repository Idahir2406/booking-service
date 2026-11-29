import {
  IcalParseError,
  parseIcalEvents,
} from "@/src/contexts/ical/domain/ical-parser";

const WINDOW = { from: "2026-11-23", to: "2028-05-23" };
const OPTIONS = { window: WINDOW, timeZone: "Europe/Madrid" };

function calendar(...events: string[][]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//test//EN",
    ...events.flatMap(lines => [
      "BEGIN:VEVENT",
      "DTSTAMP:20261101T000000Z",
      ...lines,
      "END:VEVENT",
    ]),
    "END:VCALENDAR",
  ].join("\r\n");
}

describe("parseIcalEvents", () => {
  it("DATE values: DTEND is exclusive (end_date = DTEND - 1)", () => {
    const events = parseIcalEvents(
      calendar([
        "UID:airbnb-1@airbnb.com",
        "DTSTART;VALUE=DATE:20261201",
        "DTEND;VALUE=DATE:20261204",
        "SUMMARY:Reserved",
      ]),
      OPTIONS,
    );
    expect(events).toEqual([
      {
        uid: "airbnb-1@airbnb.com",
        start_date: "2026-12-01",
        end_date: "2026-12-03",
        summary: "Reserved",
      },
    ]);
  });

  it("one-night event blocks only that night; DTEND missing = 1 night", () => {
    const events = parseIcalEvents(
      calendar(
        ["UID:a", "DTSTART;VALUE=DATE:20261205", "DTEND;VALUE=DATE:20261206"],
        ["UID:b", "DTSTART;VALUE=DATE:20261210"],
      ),
      OPTIONS,
    );
    expect(
      events.map(event => [event.uid, event.start_date, event.end_date]),
    ).toEqual([
      ["a", "2026-12-05", "2026-12-05"],
      ["b", "2026-12-10", "2026-12-10"],
    ]);
  });

  it("DATE-TIME with TZID / UTC become days in Europe/Madrid", () => {
    const events = parseIcalEvents(
      calendar(
        [
          "UID:ny",
          "DTSTART;TZID=America/New_York:20261210T200000",
          "DTEND;TZID=America/New_York:20261213T100000",
        ],
        // 23:30Z = 00:30 next day in Madrid (CET, UTC+1)
        ["UID:utc", "DTSTART:20261215T233000Z", "DTEND:20261217T090000Z"],
        // Same-day event never ends before it starts
        ["UID:short", "DTSTART:20261220T100000Z", "DTEND:20261220T120000Z"],
      ),
      OPTIONS,
    );
    expect(
      Object.fromEntries(
        events.map(event => [event.uid, [event.start_date, event.end_date]]),
      ),
    ).toEqual({
      ny: ["2026-12-11", "2026-12-12"],
      utc: ["2026-12-16", "2026-12-16"],
      short: ["2026-12-20", "2026-12-20"],
    });
  });

  it("ignores CANCELLED and TRANSPARENT events", () => {
    const events = parseIcalEvents(
      calendar(
        [
          "UID:c",
          "STATUS:CANCELLED",
          "DTSTART;VALUE=DATE:20261201",
          "DTEND;VALUE=DATE:20261203",
        ],
        [
          "UID:t",
          "TRANSP:TRANSPARENT",
          "DTSTART;VALUE=DATE:20261201",
          "DTEND;VALUE=DATE:20261203",
        ],
        ["UID:ok", "DTSTART;VALUE=DATE:20261201", "DTEND;VALUE=DATE:20261203"],
      ),
      OPTIONS,
    );
    expect(events.map(event => event.uid)).toEqual(["ok"]);
  });

  it("event without UID gets a stable uid from its dates", () => {
    const ics = calendar([
      "DTSTART;VALUE=DATE:20270101",
      "DTEND;VALUE=DATE:20270105",
      "SUMMARY:Not available",
    ]);
    const first = parseIcalEvents(ics, OPTIONS);
    const second = parseIcalEvents(ics, OPTIONS);
    expect(first).toHaveLength(1);
    expect(first[0]?.uid).toMatch(/^nouid:[\da-f]{32}$/);
    expect(second[0]?.uid).toBe(first[0]?.uid);
    expect(first[0]).toMatchObject({
      start_date: "2027-01-01",
      end_date: "2027-01-04",
      summary: "Not available",
    });
  });

  it("keeps only events overlapping today .. +18 months", () => {
    const events = parseIcalEvents(
      calendar(
        [
          "UID:past",
          "DTSTART;VALUE=DATE:20261101",
          "DTEND;VALUE=DATE:20261110",
        ],
        // Ongoing (started before today): kept with its real dates
        [
          "UID:ongoing",
          "DTSTART;VALUE=DATE:20261120",
          "DTEND;VALUE=DATE:20261126",
        ],
        ["UID:far", "DTSTART;VALUE=DATE:20290101", "DTEND;VALUE=DATE:20290103"],
      ),
      OPTIONS,
    );
    expect(events).toEqual([
      expect.objectContaining({
        uid: "ongoing",
        start_date: "2026-11-20",
        end_date: "2026-11-25",
      }),
    ]);
  });

  it("rejects a body that is not an iCalendar", () => {
    expect(() => parseIcalEvents("<html>login</html>", OPTIONS)).toThrow(
      IcalParseError,
    );
  });

  it("returns no events for an empty calendar", () => {
    expect(parseIcalEvents(calendar(), OPTIONS)).toEqual([]);
  });
});
