import type { AccommodationProvider } from "@/contexts/providers/domain/accommodation-provider.port";
import type {
  ProviderFacility,
  ProviderHotelSearchQuery,
  ProviderHotelSearchResult,
  ProviderHotelSummary,
} from "@/contexts/providers/domain/provider.types";
import type { AccommodationProviderRegistry } from "@/contexts/providers/services/accommodation-provider.registry";

import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { describe, expect, it, vi } from "vitest";

import {
  derivePetsAllowed,
  filterPetFriendly,
  matchPetFacilities,
  parsePetsFacilityIds,
  petsSearchFilter,
} from "@/contexts/providers/admin/domain/pet-facilities";
import { SearchProviderHotelsQueryDto } from "@/contexts/providers/admin/dto/provider-admin.dto";
import {
  PET_FACILITY_SOURCE,
  type PetFacilityConfig,
  PetFacilityResolver,
} from "@/contexts/providers/admin/services/pet-facility.resolver";
import { ProviderAdminService } from "@/contexts/providers/admin/services/provider-admin.service";
import { ProviderUnavailableError } from "@/contexts/providers/domain/provider.errors";

const CATALOGUE: ProviderFacility[] = [
  { id: 1, name: "Parking" },
  { id: 4, name: "Pets allowed" },
  { id: 9, name: "Pet sitting services" },
  { id: 33, name: "Pet basket" },
  { id: 40, name: "Pet-friendly rooms" },
  { id: 41, name: "Se admiten mascotas" },
  { id: 42, name: "No pets allowed" },
  { id: 50, name: "Carpet" },
];

function summary(
  overrides: Partial<ProviderHotelSummary> = {},
): ProviderHotelSummary {
  return {
    id: "h1",
    name: "Hotel",
    address: { line: null, city: null, postalCode: null, countryCode: "ES" },
    latitude: null,
    longitude: null,
    starRating: null,
    petsAllowed: null,
    mainPhotoUrl: null,
    facilityIds: null,
    ...overrides,
  };
}

function fakeProvider(
  overrides: Partial<AccommodationProvider> = {},
): AccommodationProvider {
  return {
    name: "nuitee",
    searchHotels: vi.fn(),
    listFacilities: vi.fn(() => Promise.resolve(CATALOGUE)),
    getHotel: vi.fn(),
    searchRates: vi.fn(),
    prebook: vi.fn(),
    book: vi.fn(),
    getBooking: vi.fn(),
    listBookings: vi.fn(),
    cancel: vi.fn(),
    ...overrides,
  };
}

function registryOf(provider: AccommodationProvider) {
  return { get: () => provider } as unknown as AccommodationProviderRegistry;
}

function resolverOf(
  provider: AccommodationProvider,
  config: Partial<PetFacilityConfig> = {},
) {
  return new PetFacilityResolver(
    { overrideIds: null, cacheTtlMs: 1000, ...config },
    registryOf(provider),
  );
}

describe("parsePetsFacilityIds", () => {
  it.each([
    [undefined, null],
    ["", null],
    [" ", null],
    ["4", [4]],
    [" 4, 211 ,4", [4, 211]],
    ["4,x", [4]],
  ])("%j -> %j", (raw, expected) => {
    expect(parsePetsFacilityIds(raw)).toEqual(expected);
  });
});

describe("matchPetFacilities", () => {
  it("keeps pet allowances, drops pet services, negations and false hits", () => {
    expect(matchPetFacilities(CATALOGUE).map(facility => facility.id)).toEqual([
      4, 40, 41,
    ]);
  });
});

describe("petsSearchFilter", () => {
  it("none / one id strict / several ids any-of", () => {
    expect(petsSearchFilter([])).toEqual({});
    expect(petsSearchFilter([4])).toEqual({
      facilityIds: [4],
      strictFacilitiesFiltering: true,
    });
    expect(petsSearchFilter([4, 40])).toEqual({
      facilityIds: [4, 40],
      strictFacilitiesFiltering: false,
    });
  });
});

describe("filterPetFriendly", () => {
  it("drops known facility lists without a pets id, keeps unknown and flagged", () => {
    const hotels = [
      summary({ id: "with", facilityIds: [1, 4] }),
      summary({ id: "without", facilityIds: [1] }),
      summary({ id: "empty", facilityIds: [] }),
      summary({ id: "unknown", facilityIds: null }),
      summary({ id: "flagged", facilityIds: [1], petsAllowed: true }),
    ];
    expect(filterPetFriendly(hotels, [4]).map(hotel => hotel.id)).toEqual([
      "with",
      "unknown",
      "flagged",
    ]);
    expect(filterPetFriendly(hotels, [])).toHaveLength(5);
  });
});

describe("derivePetsAllowed", () => {
  it("provider flag first, then the facility list, else null", () => {
    expect(
      derivePetsAllowed(summary({ petsAllowed: false, facilityIds: [4] }), [4]),
    ).toBe(false);
    expect(derivePetsAllowed(summary({ facilityIds: [1, 4] }), [4])).toBe(true);
    expect(derivePetsAllowed(summary({ facilityIds: [1] }), [4])).toBe(false);
    expect(derivePetsAllowed(summary({ facilityIds: null }), [4])).toBeNull();
    expect(derivePetsAllowed(summary({ facilityIds: [1] }), [])).toBeNull();
  });
});

describe("PetFacilityResolver", () => {
  it("env override wins and never calls the catalogue", async () => {
    const provider = fakeProvider();
    const resolver = resolverOf(provider, { overrideIds: [211] });
    await expect(resolver.resolve()).resolves.toEqual({
      ids: [211],
      source: PET_FACILITY_SOURCE.ENV,
    });
    expect(provider.listFacilities).not.toHaveBeenCalled();
  });

  it("resolves by name from the catalogue and caches until the TTL", async () => {
    let now = 0;
    const provider = fakeProvider();
    const resolver = resolverOf(provider, { now: () => now });
    const first = await resolver.resolve();
    expect(first).toEqual({
      ids: [4, 40, 41],
      source: PET_FACILITY_SOURCE.CATALOGUE,
    });
    now = 999;
    await resolver.resolve();
    expect(provider.listFacilities).toHaveBeenCalledTimes(1);
    now = 1000;
    await resolver.resolve();
    expect(provider.listFacilities).toHaveBeenCalledTimes(2);
  });

  it("concurrent calls share one catalogue request", async () => {
    const provider = fakeProvider();
    const resolver = resolverOf(provider);
    await Promise.all([resolver.resolve(), resolver.resolve()]);
    expect(provider.listFacilities).toHaveBeenCalledTimes(1);
  });

  it("no pets facility -> empty ids, source none (cached)", async () => {
    const provider = fakeProvider({
      listFacilities: vi.fn(() =>
        Promise.resolve([{ id: 1, name: "Parking" }]),
      ),
    });
    const resolver = resolverOf(provider);
    await expect(resolver.resolve()).resolves.toEqual({
      ids: [],
      source: PET_FACILITY_SOURCE.NONE,
    });
    await resolver.resolve();
    expect(provider.listFacilities).toHaveBeenCalledTimes(1);
  });

  it("catalogue failure -> empty ids and retried on the next call", async () => {
    const provider = fakeProvider({
      listFacilities: vi
        .fn<() => Promise<ProviderFacility[]>>()
        .mockRejectedValueOnce(new ProviderUnavailableError("down"))
        .mockResolvedValueOnce(CATALOGUE),
    });
    const resolver = resolverOf(provider);
    await expect(resolver.resolve()).resolves.toEqual({
      ids: [],
      source: PET_FACILITY_SOURCE.NONE,
    });
    await expect(resolver.resolve()).resolves.toMatchObject({
      ids: [4, 40, 41],
    });
  });
});

const parseSearchQuery = (plain: object) =>
  plainToInstance(SearchProviderHotelsQueryDto, plain, {
    enableImplicitConversion: true,
  });

describe("SearchProviderHotelsQueryDto.pets_only", () => {
  const parse = parseSearchQuery;

  it("defaults to true", async () => {
    const dto = parse({ city: "Madrid", country: "ES" });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.pets_only).toBe(true);
  });

  it.each([
    ["1", true],
    ["true", true],
    ["0", false],
    ["false", false],
  ])("%j -> %j", async (raw, expected) => {
    const dto = parse({ pets_only: raw });
    expect(await validate(dto)).toHaveLength(0);
    expect(dto.pets_only).toBe(expected);
  });

  it("rejects other values", async () => {
    const errors = await validate(parse({ pets_only: "maybe" }));
    expect(errors.length).toBeGreaterThan(0);
  });
});

function createService(hotels: ProviderHotelSummary[], petIds: number[]) {
  const searchHotels = vi.fn<
    (query: ProviderHotelSearchQuery) => Promise<ProviderHotelSearchResult>
  >(() => Promise.resolve({ hotels, total: hotels.length }));
  const provider = fakeProvider({ searchHotels });
  const queryBuilder = {
    select: () => queryBuilder,
    where: () => queryBuilder,
    andWhere: () => queryBuilder,
    getMany: () => Promise.resolve([]),
  };
  const repository = {
    createQueryBuilder: () => queryBuilder,
    find: () => Promise.resolve([]),
  };
  const legacyDb = { query: vi.fn(() => Promise.resolve([])) };
  const resolver = {
    resolve: vi.fn(() =>
      Promise.resolve({
        ids: petIds,
        source: petIds.length > 0 ? "env" : "none",
      }),
    ),
  };
  const service = new ProviderAdminService(
    repository as never,
    registryOf(provider),
    legacyDb as never,
    resolver as unknown as PetFacilityResolver,
  );
  return { service, searchHotels, resolver };
}

describe("ProviderAdminService.searchHotels pets filter", () => {
  const HOTELS = [
    summary({ id: "pets", facilityIds: [4] }),
    summary({ id: "nopets", facilityIds: [1] }),
    summary({ id: "unknown", facilityIds: null }),
  ];

  it("pets_only (default): sends facility filter, post-filters, derives pets_allowed", async () => {
    const { service, searchHotels } = createService(HOTELS, [4, 40]);
    const result = await service.searchHotels({
      city: "Madrid",
      country: "es",
    });
    expect(searchHotels.mock.calls[0][0]).toMatchObject({
      countryCode: "ES",
      cityName: "Madrid",
      facilityIds: [4, 40],
      strictFacilitiesFiltering: false,
    });
    expect(result.hotels.map(hotel => [hotel.id, hotel.pets_allowed])).toEqual([
      ["pets", true],
      ["unknown", null],
    ]);
    expect(result).toMatchObject({
      provider_count: 3,
      pets_only: true,
      pets_filter_applied: true,
      pets_facility_ids: [4, 40],
    });
  });

  it("single pets id -> strict filtering", async () => {
    const { service, searchHotels } = createService(HOTELS, [4]);
    await service.searchHotels({
      city: "Madrid",
      country: "ES",
      pets_only: true,
    });
    expect(searchHotels.mock.calls[0][0]).toMatchObject({
      facilityIds: [4],
      strictFacilitiesFiltering: true,
    });
  });

  it("no pets ids -> unfiltered search flagged pets_filter_applied=false", async () => {
    const { service, searchHotels } = createService(HOTELS, []);
    const result = await service.searchHotels({
      city: "Madrid",
      country: "ES",
    });
    expect(searchHotels.mock.calls[0][0].facilityIds).toBeUndefined();
    expect(result.hotels).toHaveLength(3);
    expect(result.pets_filter_applied).toBe(false);
    expect(result.pets_facility_ids).toEqual([]);
  });

  it("pets_only=false: no resolution, no filter, all rows", async () => {
    const { service, searchHotels, resolver } = createService(HOTELS, [4]);
    const result = await service.searchHotels({
      city: "Madrid",
      country: "ES",
      pets_only: false,
    });
    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(searchHotels.mock.calls[0][0].facilityIds).toBeUndefined();
    expect(result.hotels).toHaveLength(3);
    expect(result).toMatchObject({
      pets_only: false,
      pets_filter_applied: false,
    });
  });
});
