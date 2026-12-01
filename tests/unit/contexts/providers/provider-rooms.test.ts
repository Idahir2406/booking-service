import type { ProviderRateOffer, ProviderRoom } from "@/src/contexts/providers/domain/provider.types";
import type { ExistingRoom } from "@/src/contexts/providers/domain/provider-room-import";

import { describe, expect, it } from "vitest";

import {
  mapHotelResponse,
  mapRatesResponse,
} from "@/src/contexts/providers/infrastructure/nuitee/nuitee.mapper";
import {
  mergeHostEditedFields,
  pickSiteUnitId,
  planRoomImport,
  ROOM_IMPORT_MODE,
} from "@/src/contexts/providers/domain/provider-room-import";
import {
  matchOffersToRooms,
  normalizeRoomName,
  pickRoomOffer,
  providerBoardCodeFor,
} from "@/src/contexts/providers/domain/provider-room-match";
import {
  decideProviderRoomPrice,
  needsProviderReconfirmation,
  providerFloorWithinCharged,
} from "@/src/contexts/providers/domain/provider-room-pricing";
import { resolveChildrenAges } from "@/src/contexts/providers/services/provider-room-rates.service";
import {
  PROVIDER_UNIT_EDITABLE_FIELDS,
  providerUnitBody,
  shouldActivateOnPrice,
} from "@/src/contexts/site-wizard/utils/provider-managed.utils";

import { HOTEL_RESPONSE, RATES_RESPONSE } from "./fixtures/nuitee.fixtures";

const HOTEL_WITH_ROOMS = {
  data: {
    ...HOTEL_RESPONSE.data,
    rooms: [
      {
        id: 101,
        roomName: "Habitación Doble",
        description: "<p>Doble <b>con</b> terraza</p>",
        maxAdults: 2,
        maxChildren: 1,
        maxOccupancy: 3,
        bedTypes: [{ quantity: 1, bedType: "Double", bedSize: "150x200" }],
        roomSizeSquare: 25,
        roomSizeUnit: "m2",
        roomAmenities: [{ amenitiesId: 1, name: "Wifi" }, { amenitiesId: 2 }],
        photos: [
          { url: "https://img/r1.jpg", hd_url: "https://img/r1hd.jpg" },
          { url: "https://img/r1main.jpg", mainPhoto: true },
          { hd_url: "" },
        ],
      },
      { id: 102, roomName: "Twin Room", maxAdults: 2 },
      { roomName: "sin id" },
      { id: 101, roomName: "duplicado" },
    ],
  },
};

function offer(overrides: Partial<ProviderRateOffer> = {}): ProviderRateOffer {
  return {
    offerId: "O",
    hotelId: "lp1",
    roomName: null,
    roomTypeName: null,
    providerRoomId: null,
    matchType: null,
    boardCode: "RO",
    boardName: "Room Only",
    netCents: 10_000,
    currency: "EUR",
    refundable: true,
    refundableTag: "RFN",
    cancellationPolicies: [],
    taxesNotIncluded: [],
    taxesIncluded: [],
    maxOccupancy: 2,
    remarks: null,
    ...overrides,
  };
}

function providerRoom(overrides: Partial<ProviderRoom> = {}): ProviderRoom {
  return {
    id: "101",
    name: "Doble",
    description: "<p>Bonita</p>",
    maxAdults: 2,
    maxChildren: 0,
    maxOccupancy: null,
    bedTypes: [],
    sizeSquare: null,
    sizeUnit: null,
    amenities: [],
    photos: [],
    ...overrides,
  };
}

function existing(overrides: Partial<ExistingRoom> = {}): ExistingRoom {
  return {
    id: 1,
    provider_room_id: "101",
    name: "Doble",
    description: "Bonita",
    price_per_night: 80,
    max_guests: 2,
    is_active: true,
    sort_order: 10,
    host_edited_fields: null,
    ...overrides,
  };
}

const CATALOG = [
  { id: 1, slug: "habitacion-individual", is_full_use: false, is_active: true, sort_order: 10 },
  { id: 2, slug: "habitacion-doble", is_full_use: false, is_active: true, sort_order: 20 },
  { id: 3, slug: "habitacion-triple", is_full_use: false, is_active: true, sort_order: 30 },
  { id: 4, slug: "habitacion-familiar", is_full_use: false, is_active: true, sort_order: 40 },
];

describe("nuitee.mapper · rooms and mappedRoomId", () => {
  it("maps data.rooms[] (dedup, skips rooms without id, main photo first)", () => {
    const hotel = mapHotelResponse(HOTEL_WITH_ROOMS);
    expect(hotel.rooms.map(room => room.id)).toEqual(["101", "102"]);
    expect(hotel.rooms[0]).toMatchObject({
      name: "Habitación Doble",
      maxAdults: 2,
      maxChildren: 1,
      maxOccupancy: 3,
      bedTypes: [{ quantity: 1, bedType: "Double", bedSize: "150x200" }],
      sizeSquare: 25,
      sizeUnit: "m2",
      amenities: ["Wifi"],
    });
    expect(hotel.rooms[0]?.photos.map(photo => photo.url)).toEqual([
      "https://img/r1main.jpg",
      "https://img/r1.jpg",
    ]);
    expect(mapHotelResponse(HOTEL_RESPONSE).rooms).toEqual([]);
  });

  it("reads mappedRoomId tolerantly (roomType, rate) as string", () => {
    const payload = structuredClone(RATES_RESPONSE) as {
      data: { roomTypes: Record<string, unknown>[] }[];
    };
    const [first, second] = payload.data[0]?.roomTypes ?? [];
    (first as Record<string, unknown>).mappedRoomId = 101;
    ((second as { rates: Record<string, unknown>[] }).rates[0] as Record<string, unknown>).mappedRoomId = "102";
    const [hotel] = mapRatesResponse(payload);
    expect(hotel?.offers.map(item => [item.providerRoomId, item.matchType])).toEqual([
      ["101", "id"],
      ["102", "id"],
    ]);
    const [plain] = mapRatesResponse(RATES_RESPONSE);
    expect(plain?.offers.every(item => item.providerRoomId === null && item.matchType === null)).toBe(true);
  });

  it("falls back to a unique normalized name match (flagged 'name')", () => {
    const offers = matchOffersToRooms(
      [
        offer({ offerId: "A", roomName: "HABITACIÓN doble - " }),
        offer({ offerId: "B", roomName: "Suite" }),
        offer({ offerId: "C", roomName: "Twin", providerRoomId: "999", matchType: "id" }),
        offer({ offerId: "D", roomName: "Shared" }),
      ],
      [
        { providerRoomId: "101", names: ["Habitación Doble"] },
        { providerRoomId: "102", names: ["Shared"] },
        { providerRoomId: "103", names: ["shared"] },
      ],
    );
    expect(offers.map(item => [item.offerId, item.providerRoomId, item.matchType])).toEqual([
      ["A", "101", "name"],
      ["B", null, null],
      ["C", "999", "id"],
      ["D", null, null], // ambiguous name
    ]);
    expect(normalizeRoomName(" Habitación  Doble! ")).toBe("habitacion doble");
  });

  it("picks same board, else cheapest refundable, else cheapest", () => {
    const list = [
      offer({ offerId: "nrfn", netCents: 8000, refundable: false, boardCode: "RO" }),
      offer({ offerId: "rfn", netCents: 9000, refundable: true, boardCode: "RO" }),
      offer({ offerId: "bb", netCents: 12_000, refundable: false, boardCode: "BB" }),
    ];
    expect(pickRoomOffer(list, "BB")?.offerId).toBe("bb");
    expect(pickRoomOffer(list, null)?.offerId).toBe("rfn");
    expect(pickRoomOffer([list[0] as ProviderRateOffer])?.offerId).toBe("nrfn");
    expect(pickRoomOffer([offer({ netCents: null })])).toBeNull();
    expect(providerBoardCodeFor("breakfast_included")).toBe("BB");
    expect(providerBoardCodeFor("unknown")).toBeNull();
  });
});

describe("provider room import plan", () => {
  it("creates rooms with defaults; rooms without rate stay inactive", () => {
    const plan = planRoomImport({
      mode: ROOM_IMPORT_MODE.IMPORT,
      provider: "nuitee",
      providerRooms: [
        providerRoom({ maxOccupancy: 3 }),
        providerRoom({ id: "102", name: null, maxAdults: null, maxChildren: null }),
      ],
      existing: [],
      prices: new Map([["101", 115]]),
      maxPets: 2,
      catalog: CATALOG,
    });
    expect(plan.skipped).toBeNull();
    expect(plan.creates).toMatchObject([
      { providerRoomId: "101", name: "Doble", description: "Bonita", maxGuests: 3, maxPets: 2, bathrooms: 1, isActive: true, pricePerNight: 115, siteUnitId: 3 },
      { providerRoomId: "102", name: "Habitación", maxGuests: 2, isActive: false, pricePerNight: 0, siteUnitId: 2 },
    ]);
    expect(plan.changes).toHaveLength(1);
  });

  it("is idempotent and the sync never overwrites price nor host-edited fields", () => {
    const input = {
      provider: "nuitee",
      providerRooms: [providerRoom({ name: "Doble Superior", description: "Nueva", maxOccupancy: 4 })],
      prices: new Map([["101", 999]]),
      maxPets: 1,
      catalog: CATALOG,
    };
    const sync = planRoomImport({
      ...input,
      mode: ROOM_IMPORT_MODE.SYNC,
      existing: [existing({ host_edited_fields: ["name"] })],
    });
    expect(sync.creates).toEqual([]);
    expect(sync.updates[0]?.patch).toEqual({ description: "Nueva", max_guests: 4 });

    const again = planRoomImport({
      ...input,
      mode: ROOM_IMPORT_MODE.SYNC,
      existing: [existing({ name: "Mi doble", description: "Nueva", max_guests: 4, host_edited_fields: ["name"] })],
    });
    expect(again.updates[0]?.patch).toEqual({});
    expect(again.changes).toEqual([]);
  });

  it("sync: new rooms inactive, missing rooms deactivated, pending price filled", () => {
    const plan = planRoomImport({
      mode: ROOM_IMPORT_MODE.SYNC,
      provider: "nuitee",
      providerRooms: [providerRoom({ id: "103", name: "Suite" }), providerRoom()],
      existing: [existing({ price_per_night: 0, is_active: false }), existing({ id: 2, provider_room_id: "102", name: "Twin" })],
      prices: new Map([["103", 200], ["101", 90]]),
      maxPets: 1,
      catalog: CATALOG,
    });
    expect(plan.creates).toMatchObject([{ providerRoomId: "103", isActive: false, pricePerNight: 200 }]);
    expect(plan.deactivated).toEqual([2]);
    expect(plan.updates[0]?.patch).toEqual({ price_per_night: 90 });
    expect(plan.changes).toHaveLength(2);
  });

  it("never mixes provider rooms into a site with its own rooms", () => {
    const plan = planRoomImport({
      mode: ROOM_IMPORT_MODE.IMPORT,
      provider: "nuitee",
      providerRooms: [providerRoom()],
      existing: [existing({ provider_room_id: null })],
      prices: new Map(),
      maxPets: 1,
      catalog: CATALOG,
    });
    expect(plan.skipped).toBe("site_has_own_rooms");
    expect(plan.creates).toEqual([]);
  });

  it("picks a catalog unit with fallbacks", () => {
    expect(pickSiteUnitId(CATALOG, 1)).toBe(1);
    expect(pickSiteUnitId(CATALOG, 6)).toBe(4);
    expect(pickSiteUnitId([{ id: 9, slug: "habitacion", is_full_use: false, is_active: true, sort_order: 0 }], 2)).toBe(9);
    expect(pickSiteUnitId([{ id: 7, slug: "villa", is_full_use: true, is_active: true, sort_order: 0 }], 2)).toBe(7);
    expect(pickSiteUnitId([], 2)).toBeNull();
    expect(mergeHostEditedFields(["name"], ["price_per_night", "name"])).toEqual(["name", "price_per_night"]);
  });
});

describe("provider room min-margin check", () => {
  const base = { boardCents: 0, netCents: 10_000, minMarginRate: 0.05, markupRate: 0.15 };

  it("above and equal to the floor keep the v4p price", () => {
    expect(decideProviderRoomPrice({ ...base, accommodationCents: 12_000 })).toMatchObject({ repriced: false, accommodationCents: 12_000, floorCents: 10_500 });
    expect(decideProviderRoomPrice({ ...base, accommodationCents: 10_000, boardCents: 500 })).toMatchObject({ repriced: false, v4pAccommodationCents: 10_500 });
  });

  it("below the floor reprices the accommodation with computeSellPrice(net)", () => {
    const decision = decideProviderRoomPrice({ ...base, accommodationCents: 10_000, boardCents: 400 });
    expect(decision).toMatchObject({ repriced: true, accommodationCents: 11_500, deltaCents: 1500 });
    expect(needsProviderReconfirmation(true, 20_000, undefined)).toBe(true);
    expect(needsProviderReconfirmation(true, 20_000, 19_999)).toBe(true);
    expect(needsProviderReconfirmation(true, 20_000, 20_000)).toBe(false);
    expect(needsProviderReconfirmation(false, 20_000, null)).toBe(false);
  });

  it("post-payment guard compares the floor with the charged accommodation part", () => {
    expect(providerFloorWithinCharged(10_000, 0.05, 10_500)).toBe(true);
    expect(providerFloorWithinCharged(10_001, 0.05, 10_500)).toBe(false);
  });

  it("children count without ages gets default ages", () => {
    expect(resolveChildrenAges(0, undefined)).toEqual([]);
    expect(resolveChildrenAges(2, [4])).toEqual([4, 10]);
    expect(resolveChildrenAges(undefined, [3, 40])).toEqual([3]);
  });
});

describe("wizard step 2 whitelist for provider rooms", () => {
  it("keeps only editable fields over the current values", () => {
    const { merged, fields } = providerUnitBody(
      { name: "Nueva", price_per_night: 99, max_guests: 9, bathrooms: 4, site_unit_id: 77, copies: 3 },
      { site_unit_id: null, name: "Doble", description: null, price_per_night: 80, max_guests: 2, bathrooms: 1, board_options: [], extras: [] },
    );
    expect(fields).toEqual(["name", "price_per_night"]);
    expect(merged).toMatchObject({ name: "Nueva", price_per_night: 99, max_guests: 2, bathrooms: 1, site_unit_id: 1 });
    expect(merged).not.toHaveProperty("copies");
    expect(PROVIDER_UNIT_EDITABLE_FIELDS).not.toContain("max_guests");
  });
});

describe("wizard step 2 activation of priceless provider rooms", () => {
  it("activates an inactive room imported without price when it gets one", () => {
    expect(shouldActivateOnPrice({ is_active: false, price_per_night: 0 }, 80)).toBe(true);
  });

  it("keeps it inactive while the price is still 0 or missing", () => {
    expect(shouldActivateOnPrice({ is_active: false, price_per_night: 0 }, 0)).toBe(false);
    expect(shouldActivateOnPrice({ is_active: false, price_per_night: 0 }, null)).toBe(false);
  });

  it("never reactivates a priced room (delisted by the provider)", () => {
    expect(shouldActivateOnPrice({ is_active: false, price_per_night: 95 }, 110)).toBe(false);
  });

  it("does nothing for active rooms", () => {
    expect(shouldActivateOnPrice({ is_active: true, price_per_night: 0 }, 80)).toBe(false);
  });
});
