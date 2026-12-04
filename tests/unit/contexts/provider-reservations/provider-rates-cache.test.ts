import type { ProviderHotelRates } from "@/contexts/providers/domain/provider.types";

import { providerRatesCacheKey } from "@/contexts/provider-reservations/domain/provider-rates-cache";
import { ProviderRatesCacheService } from "@/contexts/provider-reservations/services/provider-rates-cache.service";

const INPUT = {
  siteId: 5,
  provider: "nuitee",
  hotelId: "lp1",
  checkin: "2027-06-10",
  checkout: "2027-06-12",
  adults: 2,
  childrenAges: [8, 3],
  currency: "eur",
};

describe("providerRatesCacheKey", () => {
  it("is stable for the same search (children order, currency case)", () => {
    const key = providerRatesCacheKey({ ...INPUT, generation: "0" });
    expect(key).toBe(
      "prv-rates:5:0:nuitee:lp1:2027-06-10:2027-06-12:a2:c3,8:EUR",
    );
    expect(
      providerRatesCacheKey({
        ...INPUT,
        childrenAges: [3, 8],
        currency: "EUR",
        generation: "0",
      }),
    ).toBe(key);
  });

  it("changes with occupancy, dates and generation", () => {
    const key = providerRatesCacheKey({ ...INPUT, generation: "0" });
    expect(
      providerRatesCacheKey({ ...INPUT, adults: 3, generation: "0" }),
    ).not.toBe(key);
    expect(
      providerRatesCacheKey({ ...INPUT, childrenAges: [], generation: "0" }),
    ).not.toBe(key);
    expect(
      providerRatesCacheKey({
        ...INPUT,
        checkout: "2027-06-13",
        generation: "0",
      }),
    ).not.toBe(key);
    expect(providerRatesCacheKey({ ...INPUT, generation: "123" })).not.toBe(
      key,
    );
  });
});

describe("ProviderRatesCacheService (memory fallback)", () => {
  const hotels: ProviderHotelRates[] = [{ hotelId: "lp1", offers: [] }];

  it("caches successful searches and never errors", async () => {
    const cache = new ProviderRatesCacheService(undefined, {
      ttlMs: 60_000,
      maxEntries: 10,
    });
    const search = vi.fn(() => Promise.resolve(hotels));
    await expect(cache.getOrSearch(INPUT, search)).resolves.toEqual(hotels);
    await expect(cache.getOrSearch(INPUT, search)).resolves.toEqual(hotels);
    expect(search).toHaveBeenCalledTimes(1);

    const failing = vi.fn(() => Promise.reject(new Error("429")));
    const other = { ...INPUT, adults: 1 };
    await expect(cache.getOrSearch(other, failing)).rejects.toThrow("429");
    await expect(cache.getOrSearch(other, search)).resolves.toEqual(hotels);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("invalidateSite forces a fresh search for that site", async () => {
    const cache = new ProviderRatesCacheService(undefined, {
      ttlMs: 60_000,
      maxEntries: 10,
    });
    const search = vi.fn(() => Promise.resolve(hotels));
    await cache.getOrSearch(INPUT, search);
    await cache.invalidateSite(INPUT.siteId);
    await cache.getOrSearch(INPUT, search);
    expect(search).toHaveBeenCalledTimes(2);
  });

  it("TTL 0 disables caching", async () => {
    const cache = new ProviderRatesCacheService(undefined, {
      ttlMs: 0,
      maxEntries: 10,
    });
    const search = vi.fn(() => Promise.resolve(hotels));
    await cache.getOrSearch(INPUT, search);
    await cache.getOrSearch(INPUT, search);
    expect(search).toHaveBeenCalledTimes(2);
  });
});
