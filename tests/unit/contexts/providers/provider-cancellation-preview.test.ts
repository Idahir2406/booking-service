import type { ProviderRateOffer } from "@/src/contexts/providers/domain/provider.types";

import { describe, expect, it } from "vitest";

import { pickCancellationPreview } from "@/src/contexts/providers/domain/provider-cancellation-preview";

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

const rooms = [
  { id: 1, name: "Studio", provider_room_id: "r1" },
  { id: 2, name: "Duplex", provider_room_id: "r2" },
  { id: 3, name: "Own room", provider_room_id: null },
];

describe("provider cancellation preview", () => {
  it("picks the cheapest refundable and non-refundable offer per room", () => {
    const picks = pickCancellationPreview(
      rooms,
      [
        offer({ offerId: "a", netCents: 12_000, refundable: true }),
        offer({ offerId: "b", netCents: 11_000, refundable: true }),
        offer({ offerId: "c", netCents: 9000, refundable: false }),
        offer({ offerId: "d", netCents: 8000, refundable: false }),
      ],
      "eur",
    );
    expect(picks).toHaveLength(1);
    expect(picks[0].room_id).toBe(1);
    expect(picks[0].refundable?.offerId).toBe("b");
    expect(picks[0].non_refundable?.offerId).toBe("d");
  });

  it("ignores other currencies, unpriced offers and unmapped rooms", () => {
    const picks = pickCancellationPreview(
      rooms,
      [
        offer({ providerRoomId: "r2", currency: "USD" }),
        offer({ providerRoomId: "r2", netCents: null }),
        offer({ providerRoomId: "r2", netCents: 0 }),
        offer({ providerRoomId: null }),
      ],
      "EUR",
    );
    expect(picks).toEqual([]);
  });

  it("returns null for the missing rate kind", () => {
    const picks = pickCancellationPreview(
      rooms,
      [offer({ providerRoomId: "r2", refundable: false })],
      "EUR",
    );
    expect(picks).toHaveLength(1);
    expect(picks[0].room_name).toBe("Duplex");
    expect(picks[0].refundable).toBeNull();
    expect(picks[0].non_refundable).not.toBeNull();
  });
});
