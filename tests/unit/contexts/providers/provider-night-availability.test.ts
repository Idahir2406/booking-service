import type { ProviderRateOffer } from "@/src/contexts/providers/domain/provider.types";

import { describe, expect, it } from "vitest";

import {
  buildProviderNightRooms,
  mergeSiteNights,
  PROVIDER_NIGHT_STATE,
  queryableNights,
  sellableRoomIds,
} from "@/src/contexts/providers/domain/provider-night-availability";

function offer(partial: Partial<ProviderRateOffer>): ProviderRateOffer {
  return {
    offerId: "o",
    hotelId: "h",
    roomName: null,
    providerRoomId: "r1",
    matchType: null,
    boardCode: null,
    boardName: null,
    netCents: 10_000,
    currency: "EUR",
    refundable: true,
    refundableTag: null,
    cancellationPolicies: [],
    taxesNotIncluded: [],
    taxesIncluded: [],
    maxOccupancy: null,
    remarks: null,
    ...partial,
  };
}

describe("provider night availability", () => {
  it("keeps only matched, priced offers in the platform currency", () => {
    const ids = sellableRoomIds(
      [
        offer({ providerRoomId: "r1" }),
        offer({ providerRoomId: "r2", currency: "USD" }),
        offer({ providerRoomId: "r3", netCents: null }),
        offer({ providerRoomId: null }),
      ],
      "eur",
    );
    expect([...ids]).toEqual(["r1"]);
  });

  it("never queries past nights", () => {
    expect(
      queryableNights(["2026-11-29", "2026-11-30", "2026-12-01"], "2026-11-30"),
    ).toEqual(["2026-11-30", "2026-12-01"]);
  });

  it("maps nights to available / no_offer / unknown per mapped room", () => {
    const nights = ["2026-12-01", "2026-12-02", "2026-12-03"];
    const rooms = buildProviderNightRooms(
      nights,
      [
        { id: 10, provider_room_id: "r1" },
        { id: 11, provider_room_id: "r2" },
        { id: 12, provider_room_id: null },
      ],
      new Map<string, ReadonlySet<string> | null>([
        ["2026-12-01", new Set(["r1"])],
        ["2026-12-02", null],
      ]),
    );
    expect(rooms.map(room => room.room_id)).toEqual([10, 11]);
    expect(rooms[0].nights.map(night => night.state)).toEqual([
      PROVIDER_NIGHT_STATE.AVAILABLE,
      PROVIDER_NIGHT_STATE.UNKNOWN,
      PROVIDER_NIGHT_STATE.UNKNOWN,
    ]);
    expect(rooms[1].nights[0].state).toBe(PROVIDER_NIGHT_STATE.NO_OFFER);
  });
});

describe("mergeSiteNights", () => {
  const { AVAILABLE, NO_OFFER, UNKNOWN } = PROVIDER_NIGHT_STATE;
  it("is available when any room has an offer, closed only if every room has none", () => {
    const merged = mergeSiteNights(
      ["2027-03-01", "2027-03-02", "2027-03-03"],
      [
        {
          room_id: 1,
          nights: [
            { date: "2027-03-01", state: NO_OFFER },
            { date: "2027-03-02", state: NO_OFFER },
            { date: "2027-03-03", state: UNKNOWN },
          ],
        },
        {
          room_id: 2,
          nights: [
            { date: "2027-03-01", state: AVAILABLE },
            { date: "2027-03-02", state: NO_OFFER },
            { date: "2027-03-03", state: NO_OFFER },
          ],
        },
      ],
    );
    expect(merged.map(cell => cell.state)).toEqual([
      AVAILABLE,
      NO_OFFER,
      UNKNOWN,
    ]);
  });

  it("is unknown without rooms", () => {
    expect(mergeSiteNights(["2027-03-01"], [])).toEqual([
      { date: "2027-03-01", state: UNKNOWN },
    ]);
  });
});
