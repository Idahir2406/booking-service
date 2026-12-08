import type { ProviderRateOffer } from "./provider.types";

/**
 * Live provider availability per room and night for the host occupancy
 * calendar (Reservas tab, provider sites). Pure: the service runs one
 * 1-night rates search per night and this module turns the offers into
 * per-room states.
 *
 * "no_offer" is NOT "occupied": the provider sells nothing for that night
 * (sold out, minimum stay, closed to arrival, no allotment for the
 * wholesaler...). Only v4p reservations are certain occupancy.
 */

export const PROVIDER_NIGHT_STATE = {
  /** The provider sells this room for the night (1 night, reference adults). */
  AVAILABLE: "available",
  /** No sellable offer for this room and night. */
  NO_OFFER: "no_offer",
  /** Not checked: past night, provider error or room not mapped. */
  UNKNOWN: "unknown",
} as const;

export type ProviderNightState =
  (typeof PROVIDER_NIGHT_STATE)[keyof typeof PROVIDER_NIGHT_STATE];

/** Max nights per request (weekly calendar view). */
export const PROVIDER_AVAILABILITY_MAX_NIGHTS = 7;

export const PROVIDER_AVAILABILITY_ERROR = {
  TOO_LONG: "provider_availability_range_too_long",
} as const;

export interface ProviderNightRoomInput {
  id: number;
  provider_room_id: string | null;
}

export interface ProviderNightCell {
  date: string;
  state: ProviderNightState;
}

export interface ProviderNightRoom {
  room_id: number;
  nights: ProviderNightCell[];
}

export interface ProviderSiteAvailability {
  site_id: number;
  from: string;
  to: string;
  provider_site: boolean;
  /** Reference occupancy of every search (1 night). */
  adults: number;
  /** ISO instant of the oldest search used (cache). Null = nothing queried. */
  checked_at: string | null;
  /** At least one night failed at the provider (its cells are unknown). */
  provider_error: boolean;
  rooms: ProviderNightRoom[];
}

/**
 * Provider room ids with a sellable offer (currency of the platform, known
 * net) in one night's search.
 */
export function sellableRoomIds(
  offers: readonly ProviderRateOffer[],
  currency: string,
): Set<string> {
  const wanted = currency.toUpperCase();
  const ids = new Set<string>();
  for (const offer of offers) {
    if (
      offer.providerRoomId !== null &&
      offer.providerRoomId !== "" &&
      offer.netCents !== null &&
      (offer.currency ?? "").toUpperCase() === wanted
    ) {
      ids.add(offer.providerRoomId);
    }
  }
  return ids;
}

/** Nights the provider can be asked about (today or later). */
export function queryableNights(
  nights: readonly string[],
  today: string,
): string[] {
  return nights.filter(night => night >= today);
}

/**
 * Per-room states. `results` maps each queried night to the sellable provider
 * room ids, or null when that search failed; nights missing from `results`
 * (past) are unknown. Rooms without provider_room_id are left out.
 */
export function buildProviderNightRooms(
  nights: readonly string[],
  rooms: readonly ProviderNightRoomInput[],
  results: ReadonlyMap<string, ReadonlySet<string> | null>,
): ProviderNightRoom[] {
  return rooms
    .filter(
      (room): room is ProviderNightRoomInput & { provider_room_id: string } =>
        typeof room.provider_room_id === "string" &&
        room.provider_room_id !== "",
    )
    .map(room => ({
      room_id: room.id,
      nights: nights.map(date => {
        const sellable = results.get(date);
        if (sellable === undefined || sellable === null) {
          return { date, state: PROVIDER_NIGHT_STATE.UNKNOWN };
        }
        return {
          date,
          state: sellable.has(room.provider_room_id)
            ? PROVIDER_NIGHT_STATE.AVAILABLE
            : PROVIDER_NIGHT_STATE.NO_OFFER,
        };
      }),
    }));
}

/**
 * Whole-hotel view of the /reservar step 1 picker (no room chosen yet): a
 * night is available when at least one room has an offer, no_offer when
 * every checked room has none, unknown otherwise. Orientative only (1 night,
 * reference adults): the room step re-checks the real stay.
 */
export function mergeSiteNights(
  nights: readonly string[],
  rooms: readonly ProviderNightRoom[],
): ProviderNightCell[] {
  return nights.map(date => {
    const states = rooms.map(
      room => room.nights.find(cell => cell.date === date)?.state,
    );
    let state: ProviderNightState = PROVIDER_NIGHT_STATE.UNKNOWN;
    if (states.includes(PROVIDER_NIGHT_STATE.AVAILABLE)) {
      state = PROVIDER_NIGHT_STATE.AVAILABLE;
    } else if (
      states.length > 0 &&
      states.every(value => value === PROVIDER_NIGHT_STATE.NO_OFFER)
    ) {
      state = PROVIDER_NIGHT_STATE.NO_OFFER;
    }
    return { date, state };
  });
}
