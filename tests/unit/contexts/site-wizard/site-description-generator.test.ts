import type { SiteFormCatalog } from "@/src/contexts/catalogs/types/site-form-catalog.types";
import type {
  SiteWizardProperty,
  WizardDogPolicyPayload,
  WizardServicesPayload,
  WizardUnitsPayload,
} from "@/src/contexts/site-wizard/types/site-wizard.types";

import { HttpException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";

import { ClaudeStructuredClient } from "@/src/contexts/shared/ai/claude-structured.client";
import {
  parseGenerateDescriptionInput,
  SiteDescriptionGeneratorService,
  toGenerated,
} from "@/src/contexts/site-wizard/services/site-description-generator.service";
import {
  buildDescriptionFacts,
  hasEnoughDescriptionData,
} from "@/src/contexts/site-wizard/utils/site-description-facts";

const PROPERTY: SiteWizardProperty = {
  main_tipsite_id: 1,
  tipsite: [1],
  tipo_de_alquiler: 2,
  name: "Casa Rural El Roble",
  email: "host@example.com",
  email2: "",
  telefono: "600000000",
  whatsapp_prefix: "+34",
  whatsapp_number: "600000000",
  id_provincia: 8,
  provincia_label: "Barcelona",
  id_poblacion: 99,
  poblacion_label: "Montseny",
  geolat: 41.7,
  geolng: 2.4,
  interes: "Parque natural del Montseny",
  distancia: "",
  ubicacion: "<b>A 2 km</b> del pueblo",
  tipenv: 3,
  tipdest: [4, 999],
};

const UNITS: WizardUnitsPayload = {
  units: [
    {
      id: 1,
      site_unit_id: 1,
      site_unit_name: "Casa entera",
      is_full_use: true,
      name: "La casa",
      description: null,
      price_per_night: 150,
      max_guests: 6,
      max_children: 0,
      bathrooms: 2,
      is_active: true,
      sort_order: 10,
      board_options: [
        {
          code: "RO",
          price: 0,
          is_included: true,
          is_default: true,
          is_active: true,
        },
      ],
      extras: [
        {
          id: 1,
          name: "Leña",
          description: null,
          pricing_mode: "per_stay",
          price: 10,
          is_active: true,
        },
      ],
    },
    {
      id: 2,
      site_unit_id: 1,
      site_unit_name: null,
      is_full_use: false,
      name: "Inactiva",
      description: null,
      price_per_night: 0,
      max_guests: 2,
      max_children: 0,
      bathrooms: 1,
      is_active: false,
      sort_order: 20,
      board_options: [],
      extras: [],
    },
  ],
  summary: { count: 1, capacity: 6, bathrooms: 2, min_price: 150 },
};

const DOGS: WizardDogPolicyPayload = {
  units: [
    {
      room_id: 1,
      name: "La casa",
      site_unit_name: null,
      is_full_use: true,
      is_active: true,
      missing: [],
      policy: {
        max_pets: 2,
        max_pets_unlimited: false,
        max_size_id: 3,
        ppp_allowed: false,
        supplement_mode: null,
        supplement_amount: null,
        left_alone: null,
        left_alone_conditions: null,
        full_unit_access: true,
        deposit_required: null,
        deposit_amount: null,
        deposit_return: null,
        deposit_return_days: null,
        notes: "Jardín vallado",
        common_zones_answered: true,
        zones: [{ zone_id: 5, other_text: null }],
        dining_zones_answered: true,
        dining_zone_ids: [],
      },
    },
  ],
};

const SERVICES: WizardServicesPayload = {
  dog_supplies: [
    {
      supply_id: 10,
      state: "yes",
      is_paid: false,
      price: null,
      pricing_mode: null,
      prefilled: false,
    },
    {
      supply_id: 11,
      state: "no",
      is_paid: null,
      price: null,
      pricing_mode: null,
      prefilled: false,
    },
  ],
  additional_services: [],
  features: { piscina: [7] },
  tipserv: [],
  tipspec_extra: [],
  cribs: {
    offered: false,
    count: null,
    is_paid: false,
    price: null,
    pricing_mode: null,
    note: null,
  },
};

const CATALOG = {
  tipsite: [{ id: 1, name: "Casa rural", id_parent: 0, depth: 0 }],
  tipo_de_alquiler: [{ id: 2, name: "Alquiler completo" }],
  tipenv: [{ id: 3, name: "Montaña" }],
  tipdest: [{ id: 4, name: "Bosque" }],
  board_codes: [{ code: "RO", label: "Solo alojamiento" }],
  dog_sizes: [
    {
      id: 3,
      name: "Grande",
      slug: "grande",
      rank: 3,
      min_kg: 25,
      max_kg: null,
    },
  ],
  common_zones: [
    {
      id: 5,
      slug: "jardin",
      name: "Jardín",
      is_dining_capable: false,
      requires_text: false,
      sort_order: 1,
    },
  ],
  supplement_modes: [],
  left_alone_options: [],
  deposit_return_options: [],
  dog_supplies: [
    { id: 10, name: "Comedero", slug: "comedero", section: "x", sort_order: 1 },
    { id: 11, name: "Cama", slug: "cama", section: "x", sort_order: 2 },
  ],
  additional_services: [],
  feature_groups: [
    {
      namesql: "piscina",
      label: "Piscina",
      block: "x",
      multiple: true,
      options: [{ id: 7, name: "Piscina privada" }],
    },
  ],
  tipserv: [],
  tipspec_extra: [],
} as unknown as SiteFormCatalog;

function factsInput(overrides: Record<string, unknown> = {}) {
  return {
    property: PROPERTY,
    units: UNITS,
    dogPolicy: DOGS,
    services: SERVICES,
    catalog: CATALOG,
    currentShort: null,
    currentLong: null,
    ...overrides,
  };
}

describe("site description facts", () => {
  it("resolves labels, keeps active units only and drops contact data", () => {
    const facts = buildDescriptionFacts(factsInput());
    expect(facts).toMatchObject({
      name: "Casa Rural El Roble",
      property_types: ["Casa rural"],
      rental_type: "Alquiler completo",
      town: "Montseny",
      province: "Barcelona",
      environment: "Montaña",
      nearby_destinations: ["Bosque"],
      location_details: "A 2 km del pueblo",
      total_capacity: 6,
      dogs: {
        max_dogs: 2,
        max_size: "Grande",
        ppp_allowed: false,
        full_unit_access: true,
        common_zones: ["Jardín"],
        notes: "Jardín vallado",
      },
      dog_amenities: ["Comedero"],
      features: { Piscina: ["Piscina privada"] },
    });
    expect(facts.units).toEqual([
      {
        name: "La casa",
        type: "Casa entera",
        whole_property: true,
        max_guests: 6,
        bathrooms: 2,
        meal_plans: ["Solo alojamiento"],
        extras: ["Leña"],
      },
    ]);
    const json = JSON.stringify(facts);
    for (const secret of ["host@example.com", "600000000", "41.7", "150"]) {
      expect(json).not.toContain(secret);
    }
    expect(facts).not.toHaveProperty("distances");
    expect(facts).not.toHaveProperty("host_notes");
  });

  it("passes the current texts as host notes (plain text)", () => {
    const facts = buildDescriptionFacts(
      factsInput({
        currentShort: "Ideal con perros",
        currentLong: "<p>Tenemos <b>río</b></p>",
      }),
    );
    expect(facts.host_notes).toEqual({
      short: "Ideal con perros",
      long: "Tenemos río",
    });
  });

  it("requires a real name and a town", () => {
    expect(hasEnoughDescriptionData(PROPERTY)).toBe(true);
    expect(
      hasEnoughDescriptionData({ ...PROPERTY, name: "Nuevo alojamiento" }),
    ).toBe(false);
    expect(
      hasEnoughDescriptionData({ ...PROPERTY, poblacion_label: " " }),
    ).toBe(false);
  });
});

describe("generate description input/output", () => {
  it("validates the body", () => {
    expect(
      parseGenerateDescriptionInput({ user_id: 3, description_short: "x" }),
    ).toEqual({
      ok: true,
      value: { user_id: 3, description_short: "x", description_long: null },
    });
    const bad = parseGenerateDescriptionInput({
      foo: 1,
      user_id: -1,
      description_short: "x".repeat(401),
    });
    expect(bad.ok).toBe(false);
  });

  it("sanitizes the model output and caps the short text", () => {
    const out = toGenerated({
      description_short: `<b>${"Palabra ".repeat(80)}</b>`,
      description_long_html:
        "<h2 style='x'>Hola</h2><script>x()</script><p>Casa</p>",
    });
    expect(out?.description_long).toBe("<p>Hola</p><p>Casa</p>");
    expect(out?.description_short.length).toBeLessThanOrEqual(400);
    expect(
      toGenerated({
        description_short: "a",
        description_long_html: "<p> </p>",
      }),
    ).toBeNull();
  });
});

const NOW = new Date("2026-12-01T12:00:00Z");

function service(options: {
  previous?: Date[];
  parse?: () => Promise<unknown>;
  configured?: boolean;
}) {
  const saved: Record<string, unknown>[] = [];
  const updates: Record<string, unknown>[] = [];
  const generations = {
    find: vi.fn(() =>
      Promise.resolve(
        (options.previous ?? []).map((created_at, id) => ({ id, created_at })),
      ),
    ),
    create: vi.fn((row: Record<string, unknown>) => row),
    save: vi.fn((row: Record<string, unknown>) => {
      saved.push(row);
      return Promise.resolve({ ...row, id: 77 });
    }),
    update: vi.fn((_id: number, patch: Record<string, unknown>) => {
      updates.push(patch);
      return Promise.resolve();
    }),
  };
  const parse = vi.fn(
    options.parse ??
      (() =>
        Promise.resolve({
          stop_reason: "end_turn",
          parsed_output: {
            description_short: "Casa con jardín.",
            description_long_html: "<p>Casa con jardín vallado.</p>",
          },
        })),
  );
  const claude = new ClaudeStructuredClient(
    options.configured === false ? null : "k",
    options.configured === false
      ? undefined
      : ({ messages: { parse } } as never),
  );
  const svc = new SiteDescriptionGeneratorService(
    generations as never,
    { getState: () => Promise.resolve({ property: PROPERTY }) } as never,
    { list: () => Promise.resolve(UNITS) } as never,
    { get: () => Promise.resolve(DOGS) } as never,
    { get: () => Promise.resolve(SERVICES) } as never,
    { getSiteFormCatalog: () => Promise.resolve(CATALOG) } as never,
    claude,
    { enabled: true, model: "claude-haiku-5-5", timeoutMs: 5000 },
  );
  return { svc, parse, saved, updates };
}

function minutesAgo(n: number): Date {
  return new Date(NOW.getTime() - n * 60_000);
}

describe("SiteDescriptionGeneratorService", () => {
  it("generates, records the attempt and reports remaining quota", async () => {
    const { svc, parse, saved, updates } = service({
      previous: [minutesAgo(10)],
    });
    const result = await svc.generate(
      14,
      { user_id: 5, description_short: "Mi casa" },
      NOW,
    );
    expect(result).toEqual({
      description_short: "Casa con jardín.",
      description_long: "<p>Casa con jardín vallado.</p>",
      limits: { hour_remaining: 3, day_remaining: 18 },
    });
    expect(saved[0]).toMatchObject({
      site_id: 14,
      user_id: 5,
      status: "pending",
    });
    expect(updates[0]).toMatchObject({ status: "ok", error: null });
    const [params, options] = parse.mock.calls[0] as unknown as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(params.model).toBe("claude-haiku-5-5");
    expect(
      String((params.messages as { content: string }[])[0]?.content),
    ).toContain("Mi casa");
    expect(options).toMatchObject({ maxRetries: 0, timeout: 5000 });
  });

  it("429 with retry_after_seconds after 5 in the last hour", async () => {
    const previous = [50, 40, 30, 20, 10].map(n => minutesAgo(n));
    const { svc, parse } = service({ previous });
    const error = await svc
      .generate(14, {}, NOW)
      .catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(429);
    expect((error as HttpException).getResponse()).toMatchObject({
      code: "generation_rate_limited",
      retry_after_seconds: 10 * 60,
    });
    expect(parse).not.toHaveBeenCalled();
  });

  it("429 after 20 in the last 24 h", async () => {
    const previous = Array.from({ length: 20 }, (_, i) =>
      minutesAgo(23 * 60 - i * 60),
    );
    const error = await service({ previous })
      .svc.generate(14, {}, NOW)
      .catch((error_: unknown) => error_);
    expect((error as HttpException).getStatus()).toBe(429);
  });

  it("422 without enough data, 503 when not configured or Claude fails", async () => {
    const noTown = service({});
    (noTown.svc as unknown as { wizard: unknown }).wizard = {
      getState: () =>
        Promise.resolve({ property: { ...PROPERTY, poblacion_label: "" } }),
    };
    expect(
      (
        (await noTown.svc
          .generate(14, {}, NOW)
          .catch((error_: unknown) => error_)) as HttpException
      ).getStatus(),
    ).toBe(422);

    const off = service({ configured: false });
    expect(
      (
        (await off.svc
          .generate(14, {}, NOW)
          .catch((error_: unknown) => error_)) as HttpException
      ).getStatus(),
    ).toBe(503);

    const failing = service({
      parse: () =>
        Promise.resolve({ stop_reason: "refusal", parsed_output: null }),
    });
    const error = await failing.svc
      .generate(14, {}, NOW)
      .catch((error_: unknown) => error_);
    expect((error as HttpException).getStatus()).toBe(503);
    expect(failing.updates[0]).toMatchObject({
      status: "failed",
      error: "stop_reason refusal",
    });
  });
});
