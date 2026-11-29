import { type Cents, type Rate } from "../../payments/utils/money.util";
import { computeSellPrice } from "./provider-pricing";

/**
 * Host-priced provider rooms (plan provider-rooms-unified-booking): the v4p
 * engine prices the stay (price_per_night x nights + board + dogs + extras),
 * but the accommodation part must never fall under the provider NET plus the
 * minimum margin. Pure.
 */
export interface ProviderRoomPriceInput {
  /** v4p accommodation line (nights x price_per_night), cents. */
  accommodationCents: Cents;
  /** v4p board line (0 when included), cents. */
  boardCents: Cents;
  /** Provider NET of the live offer (whole stay), cents. */
  netCents: Cents;
  /** platform_settings.provider_min_margin_rate (0.05 = 5 %). */
  minMarginRate: Rate;
  /** platform_settings.provider_markup_rate (repricing basis). */
  markupRate: Rate;
}

export interface ProviderRoomPriceDecision {
  /** accommodation + board as priced by v4p. */
  v4pAccommodationCents: Cents;
  /** net x (1 + min margin). */
  floorCents: Cents;
  /** true = v4p price under the floor: accommodation line replaced. */
  repriced: boolean;
  /**
   * Accommodation line amount to charge: the v4p one, or
   * computeSellPrice(net, markup) when repriced (board kept unchanged).
   */
  accommodationCents: Cents;
  /** accommodationCents - input.accommodationCents (0 when not repriced). */
  deltaCents: Cents;
}

export function decideProviderRoomPrice(
  input: ProviderRoomPriceInput,
): ProviderRoomPriceDecision {
  const v4pAccommodationCents = input.accommodationCents + input.boardCents;
  const floorCents = computeSellPrice(
    input.netCents,
    input.minMarginRate,
  ).sellCents;
  if (v4pAccommodationCents >= floorCents) {
    return {
      v4pAccommodationCents,
      floorCents,
      repriced: false,
      accommodationCents: input.accommodationCents,
      deltaCents: 0,
    };
  }
  const accommodationCents = computeSellPrice(
    input.netCents,
    input.markupRate,
  ).sellCents;
  return {
    v4pAccommodationCents,
    floorCents,
    repriced: true,
    accommodationCents,
    deltaCents: accommodationCents - input.accommodationCents,
  };
}

/**
 * Same `accepted_price_cents` semantics as the legacy provider quote: a
 * repriced total must be accepted explicitly (exact cents) by the traveler.
 */
export function needsProviderReconfirmation(
  repriced: boolean,
  totalCents: Cents,
  acceptedPriceCents: number | null | undefined,
): boolean {
  if (!repriced) {
    return false;
  }
  return acceptedPriceCents !== totalCents;
}

/**
 * Post-payment guard (ProviderBookingService re-prebook): the new provider
 * net is still acceptable when its floor stays within the accommodation part
 * the traveler was charged.
 */
export function providerFloorWithinCharged(
  netCents: Cents,
  minMarginRate: Rate,
  chargedAccommodationCents: Cents,
): boolean {
  return (
    computeSellPrice(netCents, minMarginRate).sellCents <=
    chargedAccommodationCents
  );
}
