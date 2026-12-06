import type { SiteWizardProperty } from "../types/site-wizard.types";

/**
 * Wizard rules for provider profiles (v4p_jsites1.profile_mode =
 * 'provider', plan provider-host-claim): price, availability, units,
 * booking settings, Stripe and publication come from the provider / V4P
 * review, never from the hotel. Pure.
 */

export const PROVIDER_MANAGED_CODE = "provider_managed";

export const PROVIDER_MANAGED_MESSAGE =
  "Precio, disponibilidad y cancelación los gestiona tu channel o mayorista: se muestran en vivo.";

export const PROVIDER_PROFILE_MODE = "provider";

export function isProviderMode(profileMode: unknown): boolean {
  return profileMode === PROVIDER_PROFILE_MODE;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function itemHasPrice(item: unknown): boolean {
  if (!isRecord(item)) {
    return false;
  }
  const price = item.price;
  return (
    item.is_paid === true ||
    (price !== undefined && price !== null && price !== "") ||
    (item.pricing_mode !== undefined && item.pricing_mode !== null)
  );
}

/** PUT services body with a paid supply/service (not allowed for providers). */
export function servicesBodyHasPrices(body: unknown): boolean {
  if (!isRecord(body)) {
    return false;
  }
  return ["dog_supplies", "additional_services"].some(key => {
    const list = body[key];
    return Array.isArray(list) && list.some(item => itemHasPrice(item));
  });
}

function stripItem(item: unknown): unknown {
  if (!isRecord(item)) {
    return item;
  }
  return {
    ...item,
    is_paid: item.is_paid === true ? null : (item.is_paid ?? null),
    price: null,
    pricing_mode: null,
  };
}

/**
 * Provider profiles: services yes, prices no (the provider sells). Paid
 * flags and prices of supplies, services and cribs are dropped (never
 * rejected) before the normal step 4 validation.
 */
export function stripServicePrices(body: unknown): unknown {
  if (!isRecord(body)) {
    return body;
  }
  const next: Record<string, unknown> = { ...body };
  for (const key of ["dog_supplies", "additional_services"]) {
    const list = body[key];
    if (Array.isArray(list)) {
      next[key] = list.map(item => stripItem(item));
    }
  }
  if (isRecord(body.cribs)) {
    next.cribs = {
      ...body.cribs,
      is_paid: false,
      price: null,
      pricing_mode: null,
    };
  }
  return next;
}

/** Fields of step 1 a provider profile keeps from the import. */
export const PROVIDER_LOCKED_PROPERTY_FIELDS = [
  "name",
  "email",
  "id_provincia",
  "id_poblacion",
  "geolat",
  "geolng",
] as const;

export interface LockedPropertyInput {
  name: string;
  email: string;
  id_provincia: number;
  id_poblacion: number;
  geolat?: number | null;
  geolng?: number | null;
}

/**
 * Keeps the imported name/location and the login email (uslogin finds the
 * profile by v4p_jsites1.email) whatever the hotel sends.
 */
export function lockProviderPropertyFields<T extends LockedPropertyInput>(
  dto: T,
  current: SiteWizardProperty,
): T {
  return {
    ...dto,
    name: current.name === "" ? dto.name : current.name,
    email: current.email === "" ? dto.email : current.email,
    id_provincia: current.id_provincia ?? dto.id_provincia,
    id_poblacion: current.id_poblacion ?? dto.id_poblacion,
    geolat: current.geolat,
    geolng: current.geolng,
  };
}

/**
 * Step 2 fields a provider profile may edit on an imported room. Capacity,
 * beds and photos-from-provider stay read-only; create/delete/copies are
 * blocked (rooms come from the provider).
 */
export const PROVIDER_UNIT_EDITABLE_FIELDS = [
  "name",
  "description",
  "price_per_night",
  "board_options",
  "extras",
] as const;

export type ProviderUnitEditableField =
  (typeof PROVIDER_UNIT_EDITABLE_FIELDS)[number];

export interface ProviderUnitCurrent {
  site_unit_id: number | null;
  name: string;
  description: string | null;
  price_per_night: number;
  max_guests: number;
  max_children: number;
  bathrooms: number;
  board_options: unknown[];
  extras: unknown[];
}

/**
 * PATCH units/:roomId body of a provider profile: whitelisted keys of
 * `body` over the current values (anything else is ignored, never
 * rejected), plus the list of whitelisted keys the host sent.
 */
export function providerUnitBody(
  body: unknown,
  current: ProviderUnitCurrent,
): { merged: Record<string, unknown>; fields: ProviderUnitEditableField[] } {
  const input = isRecord(body) ? body : {};
  const fields = PROVIDER_UNIT_EDITABLE_FIELDS.filter(field => field in input);
  const merged: Record<string, unknown> = {
    // site_unit_id is not editable; the parser only needs a valid id.
    site_unit_id: current.site_unit_id ?? 1,
    name: current.name,
    description: current.description,
    price_per_night: current.price_per_night,
    max_guests: current.max_guests,
    max_children: current.max_children,
    bathrooms: current.bathrooms,
    board_options: current.board_options,
    extras: current.extras,
  };
  for (const field of fields) {
    merged[field] = input[field];
  }
  return { merged, fields };
}

/**
 * An imported room created inactive only for lack of a reference price
 * (price 0) goes live when the host gives it a price. Rooms deactivated for
 * another reason (delisted by the provider) already had a price, so they
 * stay inactive.
 */
export function shouldActivateOnPrice(
  room: { is_active: boolean; price_per_night: number },
  nextPrice: number | null | undefined,
): boolean {
  const previous = Number(room.price_per_night);
  const next = Number(nextPrice);
  return (
    !room.is_active &&
    !(Number.isFinite(previous) && previous > 0) &&
    Number.isFinite(next) &&
    next > 0
  );
}
