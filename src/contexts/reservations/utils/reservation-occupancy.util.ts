import { addDays, isIsoDay, toIsoDay } from "../../ical/domain/ical-dates";
import {
  getNightDatesUtc,
  isReservationBlockingInventory,
} from "./reservation-policy.util";

/**
 * Read-only occupancy calendar of the host panel (Reservas tab, 2026-11-27).
 * Pure: the service loads rooms / reservations / blocks / availability and
 * this builder turns them into per-room night ranges. Free nights are not
 * listed (the client paints every missing night as "Libre").
 *
 * Rules:
 * - Reservation nights are [checkin, checkout): checkout is exclusive.
 * - Block nights are [start_date, end_date]: end_date is inclusive.
 * - Night precedence: reserved > external > blocked > unavailable > free.
 * - Provider sites (profile_mode = provider): only v4p reservations; blocks,
 *   availability and iCal do not apply (availability is live from Nuitee).
 * - Old provider reservations with room_id 0 go to the "unassigned" row.
 */

export const OCCUPANCY_STATE = {
  RESERVED: "reserved",
  EXTERNAL: "external",
  BLOCKED: "blocked",
  UNAVAILABLE: "unavailable",
} as const;

export type OccupancyState =
  (typeof OCCUPANCY_STATE)[keyof typeof OCCUPANCY_STATE];

export const OCCUPANCY_SOURCE = {
  V4P: "v4p",
  NUITEE: "nuitee",
} as const;

export type OccupancySource =
  (typeof OCCUPANCY_SOURCE)[keyof typeof OCCUPANCY_SOURCE];

export const OCCUPANCY_RANGE_ERROR = {
  INVALID_FROM: "occupancy_from_invalid",
  INVALID_TO: "occupancy_to_invalid",
  REVERSED: "occupancy_range_reversed",
  TOO_LONG: "occupancy_range_too_long",
} as const;

export type OccupancyRangeError =
  (typeof OCCUPANCY_RANGE_ERROR)[keyof typeof OCCUPANCY_RANGE_ERROR];

/** Max nights per request (two months view + margin). */
export const OCCUPANCY_MAX_NIGHTS = 62;

/** Bucket of reservations without a v4p room (old provider flow). */
export const UNASSIGNED_ROOM_ID = 0;
export const UNASSIGNED_ROOM_NAME = "Sin habitación asignada";

const STATE_PRIORITY: Record<OccupancyState, number> = {
  [OCCUPANCY_STATE.UNAVAILABLE]: 1,
  [OCCUPANCY_STATE.BLOCKED]: 2,
  [OCCUPANCY_STATE.EXTERNAL]: 3,
  [OCCUPANCY_STATE.RESERVED]: 4,
};

export interface OccupancyRoomInput {
  id: number;
  name: string | null;
  is_active?: boolean | null;
}

export interface OccupancyReservationInput {
  id: number;
  room_id: number;
  room_name?: string | null;
  checkin: string | Date;
  checkout: string | Date;
  status: string;
  payment_status: string;
  source: string;
}

export interface OccupancyBlockInput {
  room_id: number;
  start_date: string | Date;
  end_date: string | Date;
  type: string;
}

export interface OccupancyAvailabilityInput {
  room_id: number;
  date: string | Date;
  is_available: boolean | number | null;
}

export interface OccupancyBuildInput {
  site_id: number;
  /** First night shown (YYYY-MM-DD, inclusive). */
  from: string;
  /** Last night shown (YYYY-MM-DD, inclusive). */
  to: string;
  provider_site: boolean;
  rooms: OccupancyRoomInput[];
  reservations: OccupancyReservationInput[];
  blocks: OccupancyBlockInput[];
  availability: OccupancyAvailabilityInput[];
}

/** What the host already sees in the reservations list (no guest data). */
export interface OccupancyReservationRef {
  id: number;
  code: string;
  checkin: string;
  checkout: string;
  status: string;
  source: OccupancySource;
}

export interface OccupancyRange {
  /** First night (inclusive). */
  start: string;
  /** Last night (inclusive). */
  end: string;
  nights: number;
  state: OccupancyState;
  reservation: OccupancyReservationRef | null;
}

export interface OccupancyRoom {
  room_id: number;
  room_name: string;
  unassigned: boolean;
  ranges: OccupancyRange[];
}

export interface SiteOccupancy {
  site_id: number;
  from: string;
  to: string;
  nights: number;
  provider_site: boolean;
  rooms: OccupancyRoom[];
}

export interface OccupancyRangeOk {
  ok: true;
  from: string;
  to: string;
  nights: number;
}

export interface OccupancyRangeFail {
  ok: false;
  error: OccupancyRangeError;
}

export type OccupancyRangeResult = OccupancyRangeOk | OccupancyRangeFail;

interface NightCell {
  state: OccupancyState;
  reservation: OccupancyReservationRef | null;
}

function isRealIsoDay(value: unknown): value is string {
  if (typeof value !== "string" || !isIsoDay(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

/** Validates `from` / `to` (inclusive nights, max OCCUPANCY_MAX_NIGHTS). */
export function parseOccupancyRange(
  from: unknown,
  to: unknown,
): OccupancyRangeResult {
  if (!isRealIsoDay(from)) {
    return { ok: false, error: OCCUPANCY_RANGE_ERROR.INVALID_FROM };
  }
  if (!isRealIsoDay(to)) {
    return { ok: false, error: OCCUPANCY_RANGE_ERROR.INVALID_TO };
  }
  if (to < from) {
    return { ok: false, error: OCCUPANCY_RANGE_ERROR.REVERSED };
  }
  const nights = getNightDatesUtc(from, addDays(to, 1)).length;
  if (nights > OCCUPANCY_MAX_NIGHTS) {
    return { ok: false, error: OCCUPANCY_RANGE_ERROR.TOO_LONG };
  }
  return { ok: true, from, to, nights };
}

function reservationRef(
  reservation: OccupancyReservationInput,
): OccupancyReservationRef {
  return {
    id: reservation.id,
    code: `RES-${reservation.id}`,
    checkin: toIsoDay(reservation.checkin),
    checkout: toIsoDay(reservation.checkout),
    status: reservation.status,
    // Same rule as isProviderReservation (source = nuitee).
    source:
      reservation.source === OCCUPANCY_SOURCE.NUITEE
        ? OCCUPANCY_SOURCE.NUITEE
        : OCCUPANCY_SOURCE.V4P,
  };
}

function blockState(type: string): OccupancyState | null {
  if (type === "external") {
    return OCCUPANCY_STATE.EXTERNAL;
  }
  if (type === "manual_block" || type === "maintenance") {
    return OCCUPANCY_STATE.BLOCKED;
  }
  return null;
}

function isUnavailable(value: boolean | number | null): boolean {
  return value === false || value === 0;
}

function normalizeRoomId(roomId: number): number {
  const id = Number(roomId);
  return Number.isInteger(id) && id > 0 ? id : UNASSIGNED_ROOM_ID;
}

class RoomGrid {
  private readonly cells = new Map<string, NightCell>();

  constructor(private readonly nightSet: ReadonlySet<string>) {}

  paint(night: string, cell: NightCell): void {
    if (!this.nightSet.has(night)) {
      return;
    }
    const current = this.cells.get(night);
    if (
      current &&
      STATE_PRIORITY[current.state] >= STATE_PRIORITY[cell.state]
    ) {
      return;
    }
    this.cells.set(night, cell);
  }

  get hasCells(): boolean {
    return this.cells.size > 0;
  }

  toRanges(nights: readonly string[]): OccupancyRange[] {
    const ranges: OccupancyRange[] = [];
    let open: OccupancyRange | null = null;
    for (const night of nights) {
      const cell = this.cells.get(night);
      if (!cell) {
        open = null;
        continue;
      }
      const sameAsOpen =
        open !== null &&
        open.state === cell.state &&
        (open.reservation?.id ?? null) === (cell.reservation?.id ?? null);
      if (open !== null && sameAsOpen) {
        open.end = night;
        open.nights += 1;
        continue;
      }
      open = {
        start: night,
        end: night,
        nights: 1,
        state: cell.state,
        reservation: cell.reservation,
      };
      ranges.push(open);
    }
    return ranges;
  }
}

/** Builds the per-room occupancy of [from, to] (both inclusive nights). */
export function buildSiteOccupancy(input: OccupancyBuildInput): SiteOccupancy {
  const nights = getNightDatesUtc(input.from, addDays(input.to, 1));
  const nightSet = new Set(nights);
  const grids = new Map<number, RoomGrid>();
  const names = new Map<number, string>();

  const gridFor = (roomId: number): RoomGrid => {
    let grid = grids.get(roomId);
    if (!grid) {
      grid = new RoomGrid(nightSet);
      grids.set(roomId, grid);
    }
    return grid;
  };

  for (const room of input.rooms) {
    const id = normalizeRoomId(room.id);
    if (id === UNASSIGNED_ROOM_ID) {
      continue;
    }
    names.set(id, String(room.name ?? "").trim() || `Habitación ${id}`);
  }

  for (const reservation of input.reservations) {
    if (!isReservationBlockingInventory(reservation)) {
      continue;
    }
    const roomId = normalizeRoomId(reservation.room_id);
    if (!names.has(roomId) && roomId !== UNASSIGNED_ROOM_ID) {
      names.set(
        roomId,
        String(reservation.room_name ?? "").trim() || `Habitación ${roomId}`,
      );
    }
    const ref = reservationRef(reservation);
    const grid = gridFor(roomId);
    for (const night of getNightDatesUtc(ref.checkin, ref.checkout)) {
      grid.paint(night, { state: OCCUPANCY_STATE.RESERVED, reservation: ref });
    }
  }

  if (!input.provider_site) {
    for (const block of input.blocks) {
      const state = blockState(block.type);
      const roomId = normalizeRoomId(block.room_id);
      if (state === null || !names.has(roomId)) {
        continue;
      }
      const start = toIsoDay(block.start_date);
      const end = toIsoDay(block.end_date);
      const grid = gridFor(roomId);
      for (const night of getNightDatesUtc(start, addDays(end, 1))) {
        grid.paint(night, { state, reservation: null });
      }
    }
    for (const row of input.availability) {
      const roomId = normalizeRoomId(row.room_id);
      if (!isUnavailable(row.is_available) || !names.has(roomId)) {
        continue;
      }
      gridFor(roomId).paint(toIsoDay(row.date), {
        state: OCCUPANCY_STATE.UNAVAILABLE,
        reservation: null,
      });
    }
  }

  const rooms: OccupancyRoom[] = [];
  const inactive = new Set(
    input.rooms
      .filter(room => room.is_active === false)
      .map(room => normalizeRoomId(room.id)),
  );
  for (const [roomId, name] of names) {
    const grid = grids.get(roomId);
    // Inactive rooms are shown only when something happens in the range.
    if (inactive.has(roomId) && !grid?.hasCells) {
      continue;
    }
    rooms.push({
      room_id: roomId,
      room_name: name,
      unassigned: false,
      ranges: grid ? grid.toRanges(nights) : [],
    });
  }
  const unassigned = grids.get(UNASSIGNED_ROOM_ID);
  if (unassigned?.hasCells) {
    rooms.push({
      room_id: UNASSIGNED_ROOM_ID,
      room_name: UNASSIGNED_ROOM_NAME,
      unassigned: true,
      ranges: unassigned.toRanges(nights),
    });
  }

  return {
    site_id: input.site_id,
    from: input.from,
    to: input.to,
    nights: nights.length,
    provider_site: input.provider_site,
    rooms,
  };
}
