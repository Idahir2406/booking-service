import { describe, expect, it } from "vitest";

import {
  buildSiteOccupancy,
  OCCUPANCY_MAX_NIGHTS,
  OCCUPANCY_RANGE_ERROR,
  OCCUPANCY_SOURCE,
  OCCUPANCY_STATE,
  type OccupancyBuildInput,
  type OccupancyReservationInput,
  parseOccupancyRange,
  UNASSIGNED_ROOM_ID,
  UNASSIGNED_ROOM_NAME,
} from "@/contexts/reservations/utils/reservation-occupancy.util";

function reservation(
  overrides: Partial<OccupancyReservationInput> = {},
): OccupancyReservationInput {
  return {
    id: 10,
    room_id: 1,
    checkin: "2026-12-03",
    checkout: "2026-12-06",
    status: "confirmed",
    payment_status: "paid",
    source: "internal",
    ...overrides,
  };
}

function input(
  overrides: Partial<OccupancyBuildInput> = {},
): OccupancyBuildInput {
  return {
    site_id: 7,
    from: "2026-12-01",
    to: "2026-12-31",
    provider_site: false,
    rooms: [
      { id: 1, name: "Doble", is_active: true },
      { id: 2, name: "Suite", is_active: true },
    ],
    reservations: [],
    blocks: [],
    availability: [],
    ...overrides,
  };
}

function room(result: ReturnType<typeof buildSiteOccupancy>, id: number) {
  const found = result.rooms.find(row => row.room_id === id);
  if (!found) {
    throw new Error(`room ${id} missing`);
  }
  return found;
}

describe("parseOccupancyRange", () => {
  it("accepts a month (inclusive nights)", () => {
    expect(parseOccupancyRange("2026-12-01", "2026-12-31")).toEqual({
      ok: true,
      from: "2026-12-01",
      to: "2026-12-31",
      nights: 31,
    });
  });

  it("accepts a single night", () => {
    const result = parseOccupancyRange("2026-12-01", "2026-12-01");
    expect(result.ok && result.nights).toBe(1);
  });

  it("rejects invalid or impossible dates", () => {
    expect(parseOccupancyRange("2026-13-01", "2026-12-31")).toEqual({
      ok: false,
      error: OCCUPANCY_RANGE_ERROR.INVALID_FROM,
    });
    expect(parseOccupancyRange("2026-12-01", "2026-02-30")).toEqual({
      ok: false,
      error: OCCUPANCY_RANGE_ERROR.INVALID_TO,
    });
    expect(parseOccupancyRange(undefined, "2026-12-31")).toEqual({
      ok: false,
      error: OCCUPANCY_RANGE_ERROR.INVALID_FROM,
    });
    expect(parseOccupancyRange("2026-12-01T00:00:00Z", "2026-12-31")).toEqual({
      ok: false,
      error: OCCUPANCY_RANGE_ERROR.INVALID_FROM,
    });
  });

  it("rejects reversed ranges", () => {
    expect(parseOccupancyRange("2026-12-10", "2026-12-09")).toEqual({
      ok: false,
      error: OCCUPANCY_RANGE_ERROR.REVERSED,
    });
  });

  it(`caps the range at ${OCCUPANCY_MAX_NIGHTS} nights`, () => {
    // 2026-12-01 .. 2027-01-31 = 62 nights
    expect(parseOccupancyRange("2026-12-01", "2027-01-31").ok).toBe(true);
    expect(parseOccupancyRange("2026-12-01", "2027-02-01")).toEqual({
      ok: false,
      error: OCCUPANCY_RANGE_ERROR.TOO_LONG,
    });
  });
});

describe("buildSiteOccupancy", () => {
  it("lists every room, free rooms with no ranges", () => {
    const result = buildSiteOccupancy(input());
    expect(result.nights).toBe(31);
    expect(result.rooms.map(row => [row.room_id, row.room_name])).toEqual([
      [1, "Doble"],
      [2, "Suite"],
    ]);
    expect(room(result, 2).ranges).toEqual([]);
  });

  it("paints reservation nights with an exclusive checkout", () => {
    const result = buildSiteOccupancy(input({ reservations: [reservation()] }));
    expect(room(result, 1).ranges).toEqual([
      {
        start: "2026-12-03",
        end: "2026-12-05",
        nights: 3,
        state: OCCUPANCY_STATE.RESERVED,
        reservation: {
          id: 10,
          code: "RES-10",
          checkin: "2026-12-03",
          checkout: "2026-12-06",
          status: "confirmed",
          source: OCCUPANCY_SOURCE.V4P,
        },
      },
    ]);
  });

  it("keeps back-to-back reservations as separate ranges", () => {
    const result = buildSiteOccupancy(
      input({
        reservations: [
          reservation(),
          reservation({
            id: 11,
            checkin: "2026-12-06",
            checkout: "2026-12-08",
          }),
        ],
      }),
    );
    const ranges = room(result, 1).ranges;
    expect(ranges.map(r => [r.start, r.end, r.reservation?.id])).toEqual([
      ["2026-12-03", "2026-12-05", 10],
      ["2026-12-06", "2026-12-07", 11],
    ]);
  });

  it("clips reservations to the requested range", () => {
    const result = buildSiteOccupancy(
      input({
        reservations: [
          reservation({ checkin: "2026-11-28", checkout: "2026-12-02" }),
        ],
      }),
    );
    const ranges = room(result, 1).ranges;
    expect(ranges).toHaveLength(1);
    expect(ranges.at(0)?.start).toBe("2026-12-01");
    expect(ranges.at(0)?.end).toBe("2026-12-01");
    expect(ranges.at(0)?.reservation?.checkin).toBe("2026-11-28");
  });

  it("ignores non-blocking reservations (pending unpaid)", () => {
    const result = buildSiteOccupancy(
      input({
        reservations: [
          reservation({ status: "pending", payment_status: "pending" }),
        ],
      }),
    );
    expect(room(result, 1).ranges).toEqual([]);
  });

  it("paints block nights with an inclusive end_date, external vs manual", () => {
    const result = buildSiteOccupancy(
      input({
        blocks: [
          {
            room_id: 1,
            start_date: "2026-12-10",
            end_date: "2026-12-11",
            type: "manual_block",
          },
          {
            room_id: 1,
            start_date: "2026-12-12",
            end_date: "2026-12-12",
            type: "maintenance",
          },
          {
            room_id: 2,
            start_date: "2026-12-20",
            end_date: "2026-12-22",
            type: "external",
          },
        ],
      }),
    );
    expect(
      room(result, 1).ranges.map(r => [r.start, r.end, r.nights, r.state]),
    ).toEqual([["2026-12-10", "2026-12-12", 3, OCCUPANCY_STATE.BLOCKED]]);
    expect(
      room(result, 2).ranges.map(r => [r.start, r.end, r.nights, r.state]),
    ).toEqual([["2026-12-20", "2026-12-22", 3, OCCUPANCY_STATE.EXTERNAL]]);
  });

  it("groups consecutive unavailable nights and skips available ones", () => {
    const result = buildSiteOccupancy(
      input({
        availability: [
          { room_id: 1, date: "2026-12-15", is_available: false },
          { room_id: 1, date: "2026-12-16", is_available: 0 },
          { room_id: 1, date: "2026-12-17", is_available: true },
          {
            room_id: 1,
            date: new Date("2026-12-18T00:00:00Z"),
            is_available: false,
          },
        ],
      }),
    );
    expect(room(result, 1).ranges.map(r => [r.start, r.end, r.state])).toEqual([
      ["2026-12-15", "2026-12-16", OCCUPANCY_STATE.UNAVAILABLE],
      ["2026-12-18", "2026-12-18", OCCUPANCY_STATE.UNAVAILABLE],
    ]);
  });

  it("applies precedence reserved > external > blocked > unavailable", () => {
    const result = buildSiteOccupancy(
      input({
        reservations: [
          reservation({ checkin: "2026-12-03", checkout: "2026-12-04" }),
        ],
        blocks: [
          {
            room_id: 1,
            start_date: "2026-12-02",
            end_date: "2026-12-04",
            type: "manual_block",
          },
          {
            room_id: 1,
            start_date: "2026-12-04",
            end_date: "2026-12-04",
            type: "external",
          },
        ],
        availability: [
          { room_id: 1, date: "2026-12-01", is_available: false },
          { room_id: 1, date: "2026-12-02", is_available: false },
          { room_id: 1, date: "2026-12-03", is_available: false },
        ],
      }),
    );
    expect(room(result, 1).ranges.map(r => [r.start, r.end, r.state])).toEqual([
      ["2026-12-01", "2026-12-01", OCCUPANCY_STATE.UNAVAILABLE],
      ["2026-12-02", "2026-12-02", OCCUPANCY_STATE.BLOCKED],
      ["2026-12-03", "2026-12-03", OCCUPANCY_STATE.RESERVED],
      ["2026-12-04", "2026-12-04", OCCUPANCY_STATE.EXTERNAL],
    ]);
  });

  it("provider site: only v4p reservations, blocks and availability ignored", () => {
    const result = buildSiteOccupancy(
      input({
        provider_site: true,
        reservations: [reservation({ source: "nuitee" })],
        blocks: [
          {
            room_id: 2,
            start_date: "2026-12-10",
            end_date: "2026-12-11",
            type: "manual_block",
          },
        ],
        availability: [{ room_id: 2, date: "2026-12-15", is_available: false }],
      }),
    );
    expect(result.provider_site).toBe(true);
    const ranges = room(result, 1).ranges;
    expect(ranges).toHaveLength(1);
    expect(ranges[0]?.reservation?.source).toBe(OCCUPANCY_SOURCE.NUITEE);
    expect(room(result, 2).ranges).toEqual([]);
  });

  it("puts room_id 0 reservations in the unassigned row (last)", () => {
    const result = buildSiteOccupancy(
      input({
        provider_site: true,
        reservations: [reservation({ id: 30, room_id: 0, source: "nuitee" })],
      }),
    );
    const last = result.rooms.at(-1);
    expect(last?.room_id).toBe(UNASSIGNED_ROOM_ID);
    expect(last?.room_name).toBe(UNASSIGNED_ROOM_NAME);
    expect(last?.unassigned).toBe(true);
    expect(last?.ranges[0]?.reservation?.code).toBe("RES-30");
  });

  it("omits the unassigned row when nothing falls in it", () => {
    const result = buildSiteOccupancy(input({ provider_site: true }));
    expect(result.rooms.some(row => row.unassigned)).toBe(false);
  });

  it("hides inactive rooms unless they have occupancy in the range", () => {
    const rooms = [
      { id: 1, name: "Doble", is_active: true },
      { id: 3, name: "Antigua", is_active: false },
    ];
    expect(
      buildSiteOccupancy(input({ rooms })).rooms.map(r => r.room_id),
    ).toEqual([1]);
    expect(
      buildSiteOccupancy(
        input({ rooms, reservations: [reservation({ room_id: 3 })] }),
      ).rooms.map(r => r.room_id),
    ).toEqual([1, 3]);
  });

  it("keeps a reservation on a room missing from the room list", () => {
    const result = buildSiteOccupancy(
      input({
        reservations: [reservation({ room_id: 9, room_name: "Borrada" })],
      }),
    );
    expect(room(result, 9).room_name).toBe("Borrada");
  });
});
