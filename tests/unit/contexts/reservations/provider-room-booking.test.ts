import type { EntityManager } from "typeorm";

import { ConflictException, ServiceUnavailableException } from "@nestjs/common";

import { createEconomics, createEconomicsStub } from "@/tests/utils/economics";
import { FakeReservationDb } from "@/tests/utils/fake-reservation-db";
import { DOG_SIZES, pricedQuote } from "@/tests/utils/quote";

import { ReservationPriceLineEntity } from "@/src/contexts/payments/entities/reservation-price-line.entity";
import { ProviderOfferEntity } from "@/src/contexts/providers/entities/provider-offer.entity";
import { ProviderUnavailableError } from "@/src/contexts/providers/domain/provider.errors";
import {
  ReservationService,
  type QuoteReservationResult,
} from "@/src/contexts/reservations/services/reservation.service";

const SITE_ID = 42;
const ROOM_ID = 3;
const CHECKIN = "2027-05-10";
const CHECKOUT = "2027-05-12";

const ROOM = {
  id: ROOM_ID,
  site_id: SITE_ID,
  name: "Doble",
  max_guests: 3,
  max_pets: 2,
  price_per_night: "60.00",
  is_active: true,
  provider_room_id: "101",
  provider_room_json: null,
};

const BOARD = {
  id: 1,
  code: "room_only",
  name: "Solo alojamiento",
  description: null,
  is_included: true,
  price: 0,
};

const PROPERTY = {
  id: 7,
  site_id: SITE_ID,
  provider: "nuitee",
  provider_hotel_id: "lp1",
  status: "active",
  content_snapshot: { timezone: "Europe/Madrid" },
};

function liveOffer(netCents: number) {
  return {
    offerId: "OFFER-1",
    hotelId: "lp1",
    roomName: "Doble",
    providerRoomId: "101",
    matchType: "id",
    boardCode: "RO",
    boardName: "Room Only",
    netCents,
    currency: "EUR",
    refundable: true,
    refundableTag: "RFN",
    cancellationPolicies: [
      { deadline: "2027-05-01T00:00:00.000Z", amountCents: 0, currency: "EUR", timezone: "GMT" },
      { deadline: "2027-05-08T00:00:00.000Z", amountCents: netCents, currency: "EUR", timezone: "GMT" },
    ],
    taxesNotIncluded: [],
    taxesIncluded: [],
    maxOccupancy: 2,
    remarks: null,
  };
}

function rates(
  netCents: number | null,
  options: { prebookError?: Error; reason?: string; prebookNetCents?: number } = {},
) {
  return {
    findProperty: vi.fn().mockResolvedValue(PROPERTY),
    isBookable: vi.fn().mockReturnValue(true),
    findRoomOffer: vi.fn().mockResolvedValue(
      netCents === null
        ? { available: false, reason: options.reason ?? "no_offer", live: null }
        : { available: true, reason: null, live: { property: PROPERTY, offer: liveOffer(netCents), netCents } },
    ),
    prebook: options.prebookError
      ? vi.fn().mockRejectedValue(options.prebookError)
      : vi.fn().mockResolvedValue({
          prebookId: "PB-1",
          offerId: "OFFER-1",
          hotelId: "lp1",
          offer: liveOffer(options.prebookNetCents ?? netCents ?? 0),
          priceDifferencePercent: 0,
          cancellationChanged: false,
          boardChanged: false,
          termsAndConditions: null,
          raw: {},
        }),
    markupRate: vi.fn().mockResolvedValue(0.15),
    minMarginRate: vi.fn().mockResolvedValue(0.05),
  };
}

function quoteService(providerRates: ReturnType<typeof rates>) {
  const availability = { findByRoomAndIsoRange: vi.fn() };
  const blocks = { find_blocking_overlap: vi.fn() };
  const stripe = { getConnectStatus: vi.fn() };
  const service = new ReservationService(
    {} as never,
    { queryOne: vi.fn().mockResolvedValue({ id: SITE_ID, user_id: null, profile_mode: "provider" }) } as never,
    availability as never,
    blocks as never,
    { findOneForSite: vi.fn().mockResolvedValue({ ...ROOM }) } as never,
    {
      findActiveBoardOptionsByRoom: vi.fn().mockResolvedValue([{ ...BOARD, is_default: true, is_active: true }]),
      resolveBoardOptionFromList: vi.fn((list: unknown[]) => list[0]),
      toResolvedBoardOption: vi.fn(() => ({ ...BOARD })),
    } as never,
    { findActiveExtrasByRoom: vi.fn().mockResolvedValue([]) } as never,
    stripe as never,
    {} as never,
    createEconomicsStub() as never,
    {
      load: vi.fn().mockResolvedValue({
        speciesId: 1,
        sizes: DOG_SIZES,
        policy: null,
        siteSettings: null,
        dogServices: [],
        additionalServices: [],
        schedule: null,
        cribOffer: null,
      }),
    } as never,
    {} as never,
    undefined,
    undefined,
    providerRates as never,
  );
  const quote = (extra: Record<string, unknown> = {}) =>
    service.quoteReservation({
      site_id: SITE_ID,
      room_id: ROOM_ID,
      checkin: CHECKIN,
      checkout: CHECKOUT,
      guests: 2,
      ...extra,
    } as never);
  return { service, quote, availability, blocks, stripe };
}

describe("quoteReservation · provider room branch", () => {
  it("prices with the v4p engine, without availability rows / blocks / host Stripe", async () => {
    const providerRates = rates(10_000);
    const { quote, availability, blocks, stripe } = quoteService(providerRates);
    const result = await quote();
    expect(result.valid).toBe(true);
    expect(availability.findByRoomAndIsoRange).not.toHaveBeenCalled();
    expect(blocks.find_blocking_overlap).not.toHaveBeenCalled();
    expect(stripe.getConnectStatus).not.toHaveBeenCalled();
    expect(result.availability_mode).toBe("live");
    expect(result.totals?.total_cents).toBe(12_000); // 2 x 60 €
    expect(result.provider).toMatchObject({
      board_name: "Room Only",
      refundable: true,
      repriced: false,
      requires_reconfirmation: false,
      total_cents: 12_000,
    });
    // Sell terms: first entry = free until, then penalty (net + 15 %).
    expect(result.provider?.cancellation).toEqual([
      { until: "2027-05-01T00:00:00.000Z", amount_cents: 0, currency: "EUR" },
      { until: "2027-05-08T00:00:00.000Z", amount_cents: 11_500, currency: "EUR" },
    ]);
    expect(providerRates.findRoomOffer).toHaveBeenCalledWith(
      PROPERTY,
      expect.objectContaining({ id: ROOM_ID }),
      expect.objectContaining({ adults: 2, childrenAges: [], boardCode: "RO" }),
    );
    expect(result.internal?.provider?.v4pRoomPriceCents).toBe(12_000);
  });

  it("equal to the floor is accepted as is", async () => {
    const { quote } = quoteService(rates(11_429)); // floor = 12000.45 -> 12000
    const result = await quote();
    expect(result.provider?.repriced).toBe(false);
  });

  it("below net + min margin reprices to the live price WITHOUT reconfirmation (it is the first price shown)", async () => {
    // The v4p nightly rate (60 €) is only an estimate: the live price for the
    // stay is what the room list / first quote shows, so it is not a "change".
    const { quote } = quoteService(rates(12_000));
    const result = await quote();
    expect(result.valid).toBe(true);
    expect(result.price_lines?.find(line => line.type === "accommodation")?.amount_cents).toBe(13_800);
    expect(result.provider).toMatchObject({
      repriced: true,
      requires_reconfirmation: false,
      previous_total_cents: 12_000,
      quoted_total_cents: 13_800,
      total_cents: 13_800,
    });
  });

  it("prebook NET different from the searched one asks for reconfirmation until accepted", async () => {
    // Search NET 120 € -> shown 138 €; prebook NET 130 € -> 149,50 €.
    const { quote } = quoteService(rates(12_000, { prebookNetCents: 13_000 }));
    const result = await quote();
    expect(result.valid).toBe(true);
    expect(result.provider).toMatchObject({
      repriced: true,
      requires_reconfirmation: true,
      quoted_total_cents: 13_800,
      total_cents: 14_950,
    });
    const accepted = await quote({ accepted_price_cents: 14_950 });
    expect(accepted.provider?.requires_reconfirmation).toBe(false);
  });

  it("providerSearchOnly prices from the rates search without prebook", async () => {
    const providerRates = rates(12_000);
    const { service } = quoteService(providerRates);
    const result = await service.quoteReservation(
      { site_id: SITE_ID, room_id: ROOM_ID, checkin: CHECKIN, checkout: CHECKOUT, guests: 2 } as never,
      { providerSearchOnly: true },
    );
    expect(result.totals?.total_cents).toBe(13_800);
    expect(result.provider?.requires_reconfirmation).toBe(false);
    expect(providerRates.prebook).not.toHaveBeenCalled();
  });

  it("no live offer -> 409 provider_unavailable_dates; provider down -> 503", async () => {
    await expect(quoteService(rates(null)).quote()).rejects.toMatchObject({
      response: { code: "provider_unavailable_dates" },
    });
    await expect(quoteService(rates(null)).quote()).rejects.toBeInstanceOf(ConflictException);
    await expect(
      quoteService(rates(null, { reason: "provider_error" })).quote(),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(
      quoteService(rates(10_000, { prebookError: new ProviderUnavailableError("gone") })).quote(),
    ).rejects.toMatchObject({ response: { code: "provider_unavailable_dates" } });
  });
});

describe("checkout · provider room branch", () => {
  function fixture() {
    const db = new FakeReservationDb();
    const { economics } = createEconomics(db.store);
    const stripeService = {
      createSitePaymentLink: vi.fn(),
      createManualCaptureCheckoutSession: vi.fn().mockResolvedValue({
        sessionId: "cs_manual",
        url: "https://checkout.stripe.test/manual",
        expiresAt: new Date("2027-05-01T00:00:00Z"),
      }),
    };
    const service = new ReservationService(
      { manager: { transaction: <T>(run: (m: EntityManager) => Promise<T>) => db.transaction(run) } } as never,
      { queryOne: vi.fn().mockResolvedValue({ id: SITE_ID, name: "Hotel Perruno", email: "h@x.es" }) } as never,
      {} as never,
      {} as never,
      { findOne: vi.fn().mockResolvedValue({ ...ROOM }) } as never,
      {} as never,
      {} as never,
      stripeService as never,
      { logEventInTransaction: vi.fn(() => Promise.resolve()) } as never,
      economics,
      {} as never,
      { findActiveOwnedIds: vi.fn().mockResolvedValue(new Set()) } as never,
    );
    return { db, service, stripeService };
  }

  function providerQuote(): QuoteReservationResult {
    const quote = pricedQuote({ nightlyRateCents: 6000, board: null, legacyPets: 0 }, null);
    quote.provider = {
      board_name: "Room Only",
      refundable: true,
      cancellation: [],
      repriced: false,
      requires_reconfirmation: false,
      previous_total_cents: 12_000,
      quoted_total_cents: 12_000,
      total_cents: 12_000,
    };
    if (quote.internal) {
      quote.internal.provider = {
        property: PROPERTY as never,
        prebook: { prebookId: "PB-1", raw: {} } as never,
        offer: liveOffer(10_000) as never,
        offerId: "OFFER-1",
        netCents: 10_000,
        markupRate: 0.15,
        v4pRoomPriceCents: 12_000,
        providerRoomId: "101",
        adults: 2,
        childrenAges: [],
      };
    }
    return quote;
  }

  const body = {
    site_id: SITE_ID,
    room_id: ROOM_ID,
    checkin: CHECKIN,
    checkout: CHECKOUT,
    guests: 2,
    guest_name: "Ana López",
    guest_email: "ana@example.com",
    guest_phone: "600000000",
  };

  it("creates a nuitee reservation on our room + offer row and uses manual capture", async () => {
    const { db, service, stripeService } = fixture();
    vi.spyOn(service, "quoteReservation").mockResolvedValue(providerQuote());
    const result = await service.checkout(body as never);
    expect(result.checkout_url).toBe("https://checkout.stripe.test/manual");
    expect(stripeService.createSitePaymentLink).not.toHaveBeenCalled();
    expect(stripeService.createManualCaptureCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({ amountCents: 12_000, reservationId: result.reservation_id }),
    );
    expect(db.reservations.get(result.reservation_id)).toMatchObject({
      source: "nuitee",
      room_id: ROOM_ID,
      provider_status: "prebooked",
      total_cents: 12_000,
      client_reference: `V4P-${result.reservation_id}`,
      stripe_checkout_session_id: "cs_manual",
    });
    const [offer] = db.store.rows(ProviderOfferEntity);
    expect(offer).toMatchObject({
      reservation_id: result.reservation_id,
      prebook_id: "PB-1",
      provider_room_id: "101",
      v4p_room_price_cents: 12_000,
      net_cents: 10_000,
    });
    const lines = db.store.rows(ReservationPriceLineEntity);
    expect(lines.map(line => line.type)).toContain("accommodation");
  });

  it("refuses a repriced quote that was not accepted", async () => {
    const { service, stripeService } = fixture();
    const quote = providerQuote();
    if (quote.provider) {
      quote.provider.requires_reconfirmation = true;
    }
    vi.spyOn(service, "quoteReservation").mockResolvedValue(quote);
    await expect(service.checkout(body as never)).rejects.toMatchObject({
      response: { code: "provider_price_changed" },
    });
    expect(stripeService.createManualCaptureCheckoutSession).not.toHaveBeenCalled();
  });
});
