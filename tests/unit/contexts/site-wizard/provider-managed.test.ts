import type { SiteWizardProperty } from "@/src/contexts/site-wizard/types/site-wizard.types";

import { ConflictException } from "@nestjs/common";

import { ProviderManagedGuard } from "@/src/contexts/site-wizard/guards/provider-managed.guard";
import { ProviderManagedSiteService } from "@/src/contexts/site-wizard/services/provider-managed-site.service";
import {
  lockProviderPropertyFields,
  servicesBodyHasPrices,
  stripServicePrices,
} from "@/src/contexts/site-wizard/utils/provider-managed.utils";

function context(siteId: string | undefined) {
  return {
    switchToHttp: () => ({ getRequest: () => ({ params: { siteId } }) }),
  } as never;
}

function guardFor(profileMode: string | null) {
  const legacyDb = {
    queryOne: vi.fn(() =>
      Promise.resolve(profileMode === null ? undefined : { profile_mode: profileMode }),
    ),
  };
  return new ProviderManagedGuard(new ProviderManagedSiteService(legacyDb as never));
}

describe("ProviderManagedGuard", () => {
  it("rejects provider sites with 409 provider_managed", async () => {
    const error = await guardFor("provider")
      .canActivate(context("42"))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toMatchObject({ code: "provider_managed" });
  });

  it("lets legacy/booking/unknown sites and bad params through", async () => {
    await expect(guardFor("booking").canActivate(context("42"))).resolves.toBe(true);
    await expect(guardFor(null).canActivate(context("42"))).resolves.toBe(true);
    await expect(guardFor("provider").canActivate(context("abc"))).resolves.toBe(true);
  });
});

describe("provider services / property rules", () => {
  it("detects and strips prices (supplies, services, cribs)", () => {
    const body = {
      dog_supplies: [{ supply_id: 1, state: "yes", is_paid: true, price: 5, pricing_mode: "per_stay" }],
      additional_services: [{ service_id: 2, state: "yes", is_paid: null, price: null, pricing_mode: null }],
      cribs: { offered: true, count: 1, is_paid: true, price: 10, pricing_mode: "per_night" },
    };
    expect(servicesBodyHasPrices(body)).toBe(true);
    const stripped = stripServicePrices(body) as typeof body;
    expect(stripped.dog_supplies[0]).toMatchObject({ is_paid: null, price: null, pricing_mode: null, state: "yes" });
    expect(stripped.additional_services[0]).toMatchObject({ is_paid: null, price: null });
    expect(stripped.cribs).toMatchObject({ offered: true, is_paid: false, price: null, pricing_mode: null });
    expect(servicesBodyHasPrices(stripped)).toBe(false);
  });

  it("keeps the imported name, location and login email", () => {
    const current = {
      name: "Hotel Sol",
      email: "login@hotel.es",
      id_provincia: 8,
      id_poblacion: 99,
      geolat: 41.1,
      geolng: 2.1,
    } as SiteWizardProperty;
    const next = lockProviderPropertyFields(
      { name: "Otro", email: "x@y.es", email2: "b@hotel.es", id_provincia: 1, id_poblacion: 2, geolat: 0, geolng: 0 },
      current,
    );
    expect(next).toMatchObject({ name: "Hotel Sol", email: "login@hotel.es", email2: "b@hotel.es", id_provincia: 8, id_poblacion: 99, geolat: 41.1, geolng: 2.1 });
  });
});

describe("wizard routes gated for provider profiles (provider rooms)", () => {
  async function guardedHandlers(): Promise<Map<string, boolean>> {
    const { GUARDS_METADATA } = await import("@nestjs/common/constants");
    const { SiteWizardController } = await import(
      "@/src/contexts/site-wizard/api/site-wizard.controller"
    );
    const prototype = SiteWizardController.prototype as unknown as Record<string, object>;
    const map = new Map<string, boolean>();
    for (const name of Object.getOwnPropertyNames(prototype)) {
      const guards = (Reflect.getMetadata(GUARDS_METADATA, prototype[name] as object) ?? []) as unknown[];
      map.set(name, guards.includes(ProviderManagedGuard));
    }
    return map;
  }

  it("unblocks PATCH units/:roomId, units/confirm and dog-policy copy; keeps create/delete/booking/publish blocked", async () => {
    const guarded = await guardedHandlers();
    expect(guarded.get("updateUnit")).toBe(false);
    expect(guarded.get("confirmUnits")).toBe(false);
    expect(guarded.get("copyUnitDogPolicy")).toBe(false);
    expect(guarded.get("createUnits")).toBe(true);
    expect(guarded.get("removeUnit")).toBe(true);
    for (const [name, value] of guarded) {
      if (/^(update|confirm)BookingSettings$|^publish$/.test(name)) {
        expect(value).toBe(true);
      }
    }
  });
});
