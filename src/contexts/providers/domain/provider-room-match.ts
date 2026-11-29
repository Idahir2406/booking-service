import {
  PROVIDER_ROOM_MATCH,
  type ProviderRateOffer,
} from "./provider.types";

/** Room as known on our side (rooms.provider_room_id + names). */
export interface ProviderRoomRef {
  providerRoomId: string;
  /** Names to compare with the offer (provider name, v4p name...). */
  names: (string | null | undefined)[];
}

/**
 * Loose room-name key: lower case, accents stripped, punctuation -> space,
 * collapsed spaces. "Habitación Doble - Vista" == "habitacion doble vista".
 */
export function normalizeRoomName(value: string | null | undefined): string {
  return (value ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function offerNames(offer: ProviderRateOffer): string[] {
  const names = [offer.roomTypeName ?? null, offer.roomName];
  // Multi-rate offers join names with " + ": compare each part too.
  for (const part of (offer.roomName ?? "").split(" + ")) {
    names.push(part);
  }
  return names.map(name => normalizeRoomName(name)).filter(name => name !== "");
}

/**
 * Fills providerRoomId on offers without a provider mapping by exact
 * normalized name equality against `rooms` (flagged matchType 'name').
 * A name shared by several rooms is ambiguous and left unmatched.
 * Offers already mapped by id are returned unchanged.
 */
export function matchOffersToRooms(
  offers: readonly ProviderRateOffer[],
  rooms: readonly ProviderRoomRef[],
): ProviderRateOffer[] {
  const byName = new Map<string, Set<string>>();
  for (const room of rooms) {
    for (const name of room.names) {
      const key = normalizeRoomName(name);
      if (key === "") {
        continue;
      }
      const ids = byName.get(key) ?? new Set<string>();
      ids.add(room.providerRoomId);
      byName.set(key, ids);
    }
  }
  return offers.map(offer => {
    if (offer.providerRoomId !== null) {
      return offer;
    }
    for (const name of offerNames(offer)) {
      const ids = byName.get(name);
      if (ids && ids.size === 1) {
        const [providerRoomId] = [...ids];
        return {
          ...offer,
          providerRoomId: providerRoomId ?? null,
          matchType: PROVIDER_ROOM_MATCH.NAME,
        };
      }
    }
    return offer;
  });
}

/** Offers of one provider room (after matchOffersToRooms). */
export function offersForRoom(
  offers: readonly ProviderRateOffer[],
  providerRoomId: string,
): ProviderRateOffer[] {
  return offers.filter(offer => offer.providerRoomId === providerRoomId);
}

/** Provider net per night (cents) of an offer, rounded half up. */
export function netPerNightCents(netCents: number, nights: number): number {
  return nights > 0 ? Math.round(netCents / nights) : netCents;
}

/**
 * Offer used for a room: same board code when `boardCode` is given and
 * present; else the cheapest refundable; else the cheapest. Offers without a
 * positive net are ignored. null = none.
 */
export function pickRoomOffer(
  offers: readonly ProviderRateOffer[],
  boardCode?: string | null,
): ProviderRateOffer | null {
  const priced = offers
    .filter(
      offer => offer.netCents !== null && Number.isFinite(offer.netCents),
    )
    .filter(offer => (offer.netCents ?? 0) > 0)
    .sort((a, b) => (a.netCents ?? 0) - (b.netCents ?? 0));
  if (priced.length === 0) {
    return null;
  }
  if (boardCode) {
    const wanted = boardCode.toUpperCase();
    const sameBoard = priced.filter(
      offer => (offer.boardCode ?? "").toUpperCase() === wanted,
    );
    const refundableSameBoard = sameBoard.find(offer => offer.refundable);
    if (refundableSameBoard) {
      return refundableSameBoard;
    }
    if (sameBoard[0]) {
      return sameBoard[0];
    }
  }
  return priced.find(offer => offer.refundable) ?? priced[0] ?? null;
}

/** v4p board code (room_board_options.code) -> provider board type. */
const PROVIDER_BOARD_BY_V4P_CODE: Readonly<Record<string, string>> = {
  room_only: "RO",
  breakfast_included: "BB",
  half_board: "HB",
  full_board: "FB",
  all_inclusive: "AI",
};

export function providerBoardCodeFor(
  v4pCode: string | null | undefined,
): string | null {
  return v4pCode ? (PROVIDER_BOARD_BY_V4P_CODE[v4pCode] ?? null) : null;
}
