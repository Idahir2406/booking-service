import type { ProviderRateOffer } from "./provider.types";

/**
 * Read-only preview of the provider's cancellation terms for the host wizard
 * (step 6, provider sites). Nuitee has no hotel-level policy: every rate
 * carries its own, so the preview shows, per room, the cheapest refundable and
 * the cheapest non-refundable rate of one sample stay. Hosts cannot change it:
 * V4P pays the provider under the rate's policy.
 */

/** Sample stay: check-in this many days ahead. */
export const CANCELLATION_PREVIEW_LEAD_DAYS = 30;
export const CANCELLATION_PREVIEW_NIGHTS = 2;
export const CANCELLATION_PREVIEW_ADULTS = 2;

export interface CancellationPreviewRoomInput {
  id: number;
  name: string;
  provider_room_id: string | null;
}

/** Offer picked for a room (the service converts penalties to sell terms). */
export interface CancellationPreviewPick {
  room_id: number;
  room_name: string;
  refundable: ProviderRateOffer | null;
  non_refundable: ProviderRateOffer | null;
}

function cheapest(
  offers: readonly ProviderRateOffer[],
): ProviderRateOffer | null {
  let best: ProviderRateOffer | null = null;
  for (const offer of offers) {
    if (best === null || (offer.netCents ?? 0) < (best.netCents ?? 0)) {
      best = offer;
    }
  }
  return best;
}

/**
 * Per mapped room: cheapest refundable and cheapest non-refundable offer in
 * `currency` with a positive net. Rooms without provider_room_id or without
 * any offer are left out.
 */
export function pickCancellationPreview(
  rooms: readonly CancellationPreviewRoomInput[],
  offers: readonly ProviderRateOffer[],
  currency: string,
): CancellationPreviewPick[] {
  const wanted = currency.toUpperCase();
  const sellable = offers.filter(
    offer =>
      offer.netCents !== null &&
      offer.netCents > 0 &&
      (offer.currency ?? "").toUpperCase() === wanted,
  );
  const picks: CancellationPreviewPick[] = [];
  for (const room of rooms) {
    if (!room.provider_room_id) {
      continue;
    }
    const own = sellable.filter(
      offer => offer.providerRoomId === room.provider_room_id,
    );
    const refundable = cheapest(own.filter(offer => offer.refundable));
    const nonRefundable = cheapest(own.filter(offer => !offer.refundable));
    if (refundable === null && nonRefundable === null) {
      continue;
    }
    picks.push({
      room_id: room.id,
      room_name: room.name,
      refundable,
      non_refundable: nonRefundable,
    });
  }
  return picks;
}
