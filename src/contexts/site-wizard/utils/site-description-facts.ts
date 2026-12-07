import type { SiteFormCatalog } from "@/contexts/catalogs/types/site-form-catalog.types";
import type {
  SiteWizardProperty,
  WizardDogPolicy,
  WizardDogPolicyPayload,
  WizardServicesPayload,
  WizardUnitsPayload,
} from "../types/site-wizard.types";

import { htmlToPlainText } from "./site-content.utils";

/**
 * Facts sent to Claude to draft the step 5 descriptions (wizard "Generar con
 * IA"). Labels only (no ids), empty values omitted. Contact data (emails,
 * phones, WhatsApp), coordinates and prices are NEVER included: prices
 * change and the descriptions must not promise them. Pure.
 */

/** Default name of a site created by the wizard (JS PLACEHOLDER_NAME). */
const PLACEHOLDER_NAMES = new Set(["nuevo alojamiento"]);
/** Host notes (current texts) cap, enough context without huge prompts. */
const NOTES_MAX = 6000;
const FREE_TEXT_MAX = 500;

export interface DescriptionFactsInput {
  property: SiteWizardProperty;
  units: WizardUnitsPayload;
  dogPolicy: WizardDogPolicyPayload;
  services: WizardServicesPayload;
  catalog: SiteFormCatalog;
  /** Current texts of step 5, used as host notes. */
  currentShort: string | null;
  currentLong: string | null;
}

export interface DescriptionFactsUnit {
  name: string;
  type?: string;
  whole_property?: boolean;
  max_guests?: number;
  bathrooms?: number;
  meal_plans?: string[];
  extras?: string[];
  size?: string;
  amenities?: string[];
}

export interface DescriptionFactsDogs {
  max_dogs?: number | "sin límite";
  max_size?: string;
  ppp_allowed?: boolean;
  supplement?: string;
  can_stay_alone?: string;
  left_alone_conditions?: string;
  full_unit_access?: boolean;
  deposit_required?: boolean;
  common_zones?: string[];
  dining_zones?: string[];
  notes?: string;
}

export interface DescriptionFacts {
  name: string;
  property_types?: string[];
  rental_type?: string;
  town: string;
  province?: string;
  environment?: string;
  nearby_destinations?: string[];
  location_details?: string;
  distances?: string;
  points_of_interest?: string;
  units?: DescriptionFactsUnit[];
  total_capacity?: number;
  dogs?: DescriptionFactsDogs;
  dog_amenities?: string[];
  dog_services?: string[];
  features?: Record<string, string[]>;
  services?: string[];
  cribs?: string;
  host_notes?: { short?: string; long?: string };
}

export function hasEnoughDescriptionData(
  property: SiteWizardProperty,
): boolean {
  const name = property.name.trim();
  return (
    name !== "" &&
    !PLACEHOLDER_NAMES.has(name.toLowerCase()) &&
    property.poblacion_label.trim() !== ""
  );
}

function clean(
  value: string | null | undefined,
  max = FREE_TEXT_MAX,
): string | undefined {
  const text = htmlToPlainText(value);
  if (text === "") {
    return undefined;
  }
  return text.length > max ? text.slice(0, max) : text;
}

function labels(
  ids: readonly number[],
  options: readonly { id: number; name: string }[],
): string[] {
  const byId = new Map(options.map(option => [option.id, option.name.trim()]));
  const out: string[] = [];
  for (const id of ids) {
    const label = byId.get(id);
    if (label && !out.includes(label)) {
      out.push(label);
    }
  }
  return out;
}

function codeLabel(
  code: string | null,
  options: readonly { code: string; label: string }[],
): string | undefined {
  if (code === null) {
    return undefined;
  }
  return options.find(option => option.code === code)?.label ?? undefined;
}

function nonEmpty<T>(list: T[]): T[] | undefined {
  return list.length > 0 ? list : undefined;
}

function unitFacts(
  units: WizardUnitsPayload,
  catalog: SiteFormCatalog,
): DescriptionFactsUnit[] {
  const boards = new Map(catalog.board_codes.map(b => [b.code, b.label]));
  return units.units
    .filter(unit => unit.is_active)
    .map(unit => {
      const mealPlans: string[] = [];
      for (const board of unit.board_options) {
        const label = board.is_active ? boards.get(board.code) : undefined;
        if (label !== undefined) {
          mealPlans.push(label);
        }
      }
      const extras = unit.extras
        .filter(extra => extra.is_active)
        .map(extra => extra.name.trim())
        .filter(name => name !== "");
      const room = unit.provider_room ?? null;
      return {
        name: unit.name.trim(),
        type: optionalLabel(unit.site_unit_name),
        whole_property: unit.is_full_use || undefined,
        max_guests: unit.max_guests > 0 ? unit.max_guests : undefined,
        bathrooms: unit.bathrooms > 0 ? unit.bathrooms : undefined,
        meal_plans: nonEmpty([...new Set(mealPlans)]),
        extras: nonEmpty(extras),
        size: room?.size ?? undefined,
        amenities: room ? nonEmpty(room.amenities.slice(0, 20)) : undefined,
      };
    });
}

/** Most permissive answer across active units (the site-level summary). */
function dogFacts(
  payload: WizardDogPolicyPayload,
  catalog: SiteFormCatalog,
): DescriptionFactsDogs | undefined {
  const policies: WizardDogPolicy[] = payload.units
    .filter(unit => unit.is_active)
    .map(unit => unit.policy);
  const first = policies.length > 0 ? policies[0] : undefined;
  const facts: DescriptionFactsDogs = {};
  // Max dogs is per unit since 2026-12-06: the most permissive unit.
  if (policies.some(policy => policy.max_pets_unlimited === true)) {
    facts.max_dogs = "sin límite";
  } else {
    const maxDogs = Math.max(
      0,
      ...policies.map(policy => policy.max_pets ?? 0),
    );
    if (maxDogs > 0) {
      facts.max_dogs = maxDogs;
    }
  }
  if (first !== undefined) {
    const sizes = policies
      .map(policy =>
        catalog.dog_sizes.find(size => size.id === policy.max_size_id),
      )
      .filter((size): size is NonNullable<typeof size> => size !== undefined)
      .sort((a, b) => b.rank - a.rank);
    facts.max_size = sizes[0]?.name;
    const ppp = policies
      .map(policy => policy.ppp_allowed)
      .filter(v => v !== null);
    facts.ppp_allowed = ppp.length > 0 ? ppp.includes(true) : undefined;
    facts.supplement = codeLabel(
      first.supplement_mode,
      catalog.supplement_modes,
    );
    facts.can_stay_alone = codeLabel(
      first.left_alone,
      catalog.left_alone_options,
    );
    facts.left_alone_conditions = clean(first.left_alone_conditions);
    const access = policies
      .map(policy => policy.full_unit_access)
      .filter(v => v !== null);
    facts.full_unit_access =
      access.length > 0 ? access.includes(true) : undefined;
    const deposit = policies
      .map(policy => policy.deposit_required)
      .filter(v => v !== null);
    facts.deposit_required =
      deposit.length > 0 ? deposit.includes(true) : undefined;
    const zoneNames = new Map(
      catalog.common_zones.map(zone => [zone.id, zone.name]),
    );
    const zones = new Set<string>();
    const dining = new Set<string>();
    for (const policy of policies) {
      for (const zone of policy.zones) {
        const label =
          clean(zone.other_text, 120) ?? zoneNames.get(zone.zone_id);
        if (label) {
          zones.add(label);
        }
      }
      for (const id of policy.dining_zone_ids) {
        const label = zoneNames.get(id);
        if (label) {
          dining.add(label);
        }
      }
    }
    facts.common_zones = nonEmpty([...zones]);
    facts.dining_zones = nonEmpty([...dining]);
    facts.notes = clean(policies.map(policy => policy.notes ?? "").join(" "));
  }
  return Object.values(facts).some(value => value !== undefined)
    ? facts
    : undefined;
}

function featureFacts(
  services: WizardServicesPayload,
  catalog: SiteFormCatalog,
): Record<string, string[]> | undefined {
  const out: Record<string, string[]> = {};
  for (const group of catalog.feature_groups) {
    const selected = labels(
      services.features[group.namesql] ?? [],
      group.options,
    );
    if (selected.length > 0) {
      out[group.label.trim() || group.namesql] = selected;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function cribsFact(services: WizardServicesPayload): string | undefined {
  const cribs = services.cribs;
  if (!cribs.offered) {
    return undefined;
  }
  const count =
    cribs.count !== null && cribs.count > 0 ? ` (${cribs.count})` : "";
  return `Cunas disponibles${count}${cribs.is_paid ? ", con coste" : ", gratis"}`;
}

export function buildDescriptionFacts(
  input: DescriptionFactsInput,
): DescriptionFacts {
  const { property, catalog, services } = input;
  const units = unitFacts(input.units, catalog);
  const yesSupplies = services.dog_supplies
    .filter(row => row.state === "yes")
    .map(row => row.supply_id);
  const yesServices = services.additional_services
    .filter(row => row.state === "yes")
    .map(row => row.service_id);
  const tipspecExtras = catalog.tipspec_extra
    .filter(option => services.tipspec_extra.includes(option.id))
    .map(option => option.label.trim());
  const notes = {
    short: clean(input.currentShort, NOTES_MAX),
    long: clean(input.currentLong, NOTES_MAX),
  };

  const facts: DescriptionFacts = {
    name: property.name.trim(),
    property_types: nonEmpty(labels(property.tipsite, catalog.tipsite)),
    rental_type: labels(
      property.tipo_de_alquiler === null ? [] : [property.tipo_de_alquiler],
      catalog.tipo_de_alquiler,
    )[0],
    town: property.poblacion_label.trim(),
    province: clean(property.provincia_label),
    environment: labels(
      property.tipenv === null ? [] : [property.tipenv],
      catalog.tipenv,
    )[0],
    nearby_destinations: nonEmpty(labels(property.tipdest, catalog.tipdest)),
    location_details: clean(property.ubicacion),
    distances: clean(property.distancia),
    points_of_interest: clean(property.interes),
    units: nonEmpty(units),
    total_capacity:
      input.units.summary.capacity > 0
        ? input.units.summary.capacity
        : undefined,
    dogs: dogFacts(input.dogPolicy, catalog),
    dog_amenities: nonEmpty(labels(yesSupplies, catalog.dog_supplies)),
    dog_services: nonEmpty(labels(yesServices, catalog.additional_services)),
    features: featureFacts(services, catalog),
    services: nonEmpty([
      ...labels(services.tipserv, catalog.tipserv),
      ...tipspecExtras,
    ]),
    cribs: cribsFact(services),
    host_notes:
      notes.short !== undefined || notes.long !== undefined ? notes : undefined,
  };
  return compact(facts);
}

/** Drops undefined keys (nested objects too) so the model sees no blanks. */
function compact<T extends object>(value: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined) {
      continue;
    }
    out[key] =
      typeof item === "object" && item !== null && !Array.isArray(item)
        ? compact(item as object)
        : item;
  }
  return out as T;
}

function optionalLabel(value: string | null): string | undefined {
  const label = (value ?? "").trim();
  return label === "" ? undefined : label;
}

export const DESCRIPTION_SYSTEM_PROMPT = `Eres redactor de Viajes4Patas, una web española de alojamientos que admiten perros. Recibes en JSON los datos que el anfitrión ha rellenado sobre su alojamiento y debes redactar las dos descripciones de su ficha en español de España.

Reglas:
- Usa SOLO los hechos del JSON. No inventes servicios, distancias, vistas, normas, precios ni nada que no aparezca. Si un dato no está, no lo menciones.
- "host_notes" es lo que el anfitrión ya escribió: aprovecha su información y su tono, pero reescríbelo con mejor redacción. Si contradice los datos estructurados, prioriza los datos estructurados.
- Enfoca el texto en viajar con perro: qué pueden hacer los perros, qué se les ofrece y las condiciones (tamaño, número, si pueden quedarse solos, zonas comunes), además del alojamiento y su entorno.
- Tono cercano, claro y positivo, en tercera persona ("el alojamiento", "los huéspedes"). Sin exageraciones, sin emojis, sin mayúsculas sostenidas y sin datos de contacto.
- description_short: 2 o 3 frases en texto plano (sin HTML), 350 caracteres como máximo. Es el resumen que aparece en los listados.
- description_long_html: descripción completa en HTML usando solo <p>, <br>, <strong>, <em>, <ul>, <ol> y <li>, sin atributos. Entre 120 y 450 palabras según cuántos datos haya; usa una lista para servicios y condiciones de los perros cuando ayude a leerlo.`;
