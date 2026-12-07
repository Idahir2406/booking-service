import type {
  ProviderRoomBedType,
  ProviderRoomSnapshot,
} from "../../rooms/entities/room.entity";
import type { ProviderRoom } from "./provider.types";

import { htmlToPlainText } from "../../site-wizard/utils/site-content.utils";

/**
 * Nuitee rooms -> v4p `rooms` (plan provider-rooms-unified-booking). v4p is
 * the source of truth: the import creates the rooms once, the weekly sync
 * only adds/deactivates rooms and refreshes provider-owned data, never the
 * price nor any field the host edited. Pure.
 */

export const ROOM_IMPORT_MODE = {
  /** Admin import/link/re-run: new rooms are active when they got a price. */
  IMPORT: "import",
  /** Weekly sync: new rooms are created inactive (admin is told). */
  SYNC: "sync",
} as const;

export type RoomImportMode =
  (typeof ROOM_IMPORT_MODE)[keyof typeof ROOM_IMPORT_MODE];

/** Host-editable fields of a provider room (wizard step 2 whitelist). */
export const PROVIDER_ROOM_EDITABLE_FIELDS = [
  "name",
  "description",
  "price_per_night",
  "board_options",
  "extras",
] as const;

export type ProviderRoomEditableField =
  (typeof PROVIDER_ROOM_EDITABLE_FIELDS)[number];

export const ROOM_DESCRIPTION_MAX = 2000;
export const DEFAULT_ROOM_BATHROOMS = 1;
export const DEFAULT_ROOM_MAX_GUESTS = 2;
/** rooms.max_pets of a new room until its step 3 dog policy answers max dogs. */
export const DEFAULT_ROOM_MAX_PETS = 1;
export const ROOM_PHOTO_URLS_MAX = 20;
export const ROOM_NAME_FALLBACK = "Habitación";
/** v4p board code for "Solo alojamiento". */
export const ROOM_ONLY_BOARD_CODE = "room_only";
const SORT_ORDER_STEP = 10;

export const IMPORT_SKIP_REASON = {
  /** Case B profile with its own v4p rooms: never mixed with provider rooms. */
  SITE_HAS_OWN_ROOMS: "site_has_own_rooms",
  NO_PROVIDER_ROOMS: "no_provider_rooms",
} as const;

export type ImportSkipReason =
  (typeof IMPORT_SKIP_REASON)[keyof typeof IMPORT_SKIP_REASON];

export function roomMaxGuests(room: ProviderRoom): number {
  if (room.maxOccupancy !== null && room.maxOccupancy > 0) {
    return Math.trunc(room.maxOccupancy);
  }
  const sum = (room.maxAdults ?? 0) + (room.maxChildren ?? 0);
  return sum > 0 ? Math.trunc(sum) : DEFAULT_ROOM_MAX_GUESTS;
}

/** Children the provider room takes (capped at its max guests). */
export function roomMaxChildren(room: ProviderRoom, maxGuests: number): number {
  const children =
    room.maxChildren !== null && room.maxChildren >= 0
      ? Math.trunc(room.maxChildren)
      : maxGuests;
  return Math.min(children, maxGuests);
}

export function plainRoomDescription(
  value: string | null | undefined,
): string | null {
  const text = htmlToPlainText(value);
  if (text === "") {
    return null;
  }
  if (text.length <= ROOM_DESCRIPTION_MAX) {
    return text;
  }
  return `${text.slice(0, ROOM_DESCRIPTION_MAX - 1).replace(/\s+\S*$/, "")}…`;
}

function roomSize(room: ProviderRoom): string | null {
  if (room.sizeSquare === null || room.sizeSquare <= 0) {
    return null;
  }
  const unit = (room.sizeUnit ?? "m2").trim() || "m2";
  return `${room.sizeSquare} ${unit}`;
}

export function buildRoomSnapshot(
  room: ProviderRoom,
  provider: string,
): ProviderRoomSnapshot {
  const beds: ProviderRoomBedType[] = room.bedTypes.map(bed => ({
    quantity: bed.quantity,
    bed_type: bed.bedType,
    bed_size: bed.bedSize,
  }));
  return {
    provider,
    name: room.name,
    description: room.description,
    max_adults: room.maxAdults,
    max_children: room.maxChildren,
    max_occupancy: room.maxOccupancy,
    bed_types: beds,
    size: roomSize(room),
    amenities: [...room.amenities],
    photo_urls: room.photos
      .map(photo => photo.urlHd ?? photo.url)
      .slice(0, ROOM_PHOTO_URLS_MAX),
  };
}

export interface CatalogUnit {
  id: number;
  slug: string;
  is_full_use: boolean;
  is_active: boolean;
  sort_order: number;
}

/** Hotel catalog unit by guests (seed 1790800000001 slugs). */
const HOTEL_UNIT_BY_GUESTS: readonly (readonly [number, string])[] = [
  [1, "habitacion-individual"],
  [2, "habitacion-doble"],
  [3, "habitacion-triple"],
  [Number.MAX_SAFE_INTEGER, "habitacion-familiar"],
];
const GENERIC_ROOM_SLUGS = ["habitacion", "habitacion-privada"];

/**
 * Catalog unit (site_units of the main tipsite) for a hotel room: by guests
 * for hotel tipsites, else a generic "habitación", else the first active
 * non-full-use unit, else the first active unit. null = empty catalog.
 */
export function pickSiteUnitId(
  units: readonly CatalogUnit[],
  maxGuests: number,
): number | null {
  const active = units
    .filter(unit => unit.is_active)
    .sort((a, b) => a.sort_order - b.sort_order || a.id - b.id);
  const bySlug = new Map(active.map(unit => [unit.slug, unit]));
  const target = HOTEL_UNIT_BY_GUESTS.find(([max]) => maxGuests <= max);
  const byGuests = target ? bySlug.get(target[1]) : undefined;
  if (byGuests) {
    return byGuests.id;
  }
  for (const slug of ["habitacion-doble", ...GENERIC_ROOM_SLUGS]) {
    const unit = bySlug.get(slug);
    if (unit) {
      return unit.id;
    }
  }
  return active.find(unit => !unit.is_full_use)?.id ?? active[0]?.id ?? null;
}

export interface ExistingRoom {
  id: number;
  provider_room_id: string | null;
  name: string;
  description: string | null;
  price_per_night: number;
  max_guests: number;
  /** rooms.max_children (absent = not compared). */
  max_children?: number;
  is_active: boolean;
  sort_order: number;
  host_edited_fields: readonly string[] | null;
  /** provider_room_json.description_rewritten (V4P paraphrase kept). */
  description_rewritten?: boolean;
}

export interface RoomCreatePlan {
  providerRoomId: string;
  name: string;
  description: string | null;
  maxGuests: number;
  maxChildren: number;
  maxPets: number;
  bathrooms: number;
  isActive: boolean;
  /** Decimal euros (0 = pending price, room inactive). */
  pricePerNight: number;
  siteUnitId: number | null;
  sortOrder: number;
  snapshot: ProviderRoomSnapshot;
}

export interface RoomUpdatePatch {
  name?: string;
  description?: string | null;
  max_guests?: number;
  max_children?: number;
  price_per_night?: number;
  is_active?: boolean;
}

export interface RoomUpdatePlan {
  roomId: number;
  providerRoomId: string;
  patch: RoomUpdatePatch;
  snapshot: ProviderRoomSnapshot;
}

export interface RoomImportPlanInput {
  mode: RoomImportMode;
  provider: string;
  providerRooms: readonly ProviderRoom[];
  existing: readonly ExistingRoom[];
  /** Reference sell price per night (decimal) by provider room id. */
  prices: ReadonlyMap<string, number>;
  maxPets: number;
  catalog: readonly CatalogUnit[];
  /** Paraphrased plain descriptions by provider room id (import time). */
  rewrittenDescriptions?: ReadonlyMap<string, string>;
}

export interface RoomImportPlan {
  skipped: ImportSkipReason | null;
  creates: RoomCreatePlan[];
  updates: RoomUpdatePlan[];
  /** Provider rooms the provider no longer lists (deactivated). */
  deactivated: number[];
  /** Human lines for the admin (sync digest / import result). */
  changes: string[];
}

function withRewriteFlag(
  snapshot: ProviderRoomSnapshot,
  rewritten: boolean,
): ProviderRoomSnapshot {
  return rewritten ? { ...snapshot, description_rewritten: true } : snapshot;
}

function edited(room: ExistingRoom, field: string): boolean {
  return (room.host_edited_fields ?? []).includes(field);
}

function hasPrice(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Idempotent plan: running it twice with the same input yields no change the
 * second time (rooms are keyed by provider_room_id).
 */
export function planRoomImport(input: RoomImportPlanInput): RoomImportPlan {
  const plan: RoomImportPlan = {
    skipped: null,
    creates: [],
    updates: [],
    deactivated: [],
    changes: [],
  };
  const providerOwned = input.existing.filter(
    room => room.provider_room_id !== null && room.provider_room_id !== "",
  );
  if (input.existing.length > 0 && providerOwned.length === 0) {
    plan.skipped = IMPORT_SKIP_REASON.SITE_HAS_OWN_ROOMS;
    return plan;
  }
  if (input.providerRooms.length === 0 && providerOwned.length === 0) {
    plan.skipped = IMPORT_SKIP_REASON.NO_PROVIDER_ROOMS;
    return plan;
  }

  const byProviderId = new Map(
    providerOwned.map(room => [String(room.provider_room_id), room]),
  );
  const seen = new Set<string>();
  let sortOrder = input.existing.reduce(
    (max, room) => Math.max(max, room.sort_order),
    0,
  );

  for (const providerRoom of input.providerRooms) {
    seen.add(providerRoom.id);
    const snapshot = buildRoomSnapshot(providerRoom, input.provider);
    const name = (providerRoom.name ?? "").trim() || ROOM_NAME_FALLBACK;
    const rewritten = input.rewrittenDescriptions?.get(providerRoom.id);
    const description =
      rewritten ?? plainRoomDescription(providerRoom.description);
    const maxGuests = roomMaxGuests(providerRoom);
    const maxChildren = roomMaxChildren(providerRoom, maxGuests);
    const price = input.prices.get(providerRoom.id) ?? 0;
    const current = byProviderId.get(providerRoom.id);

    if (!current) {
      sortOrder += SORT_ORDER_STEP;
      const priced = hasPrice(price);
      const isActive = input.mode === ROOM_IMPORT_MODE.IMPORT && priced;
      plan.creates.push({
        providerRoomId: providerRoom.id,
        name: name.slice(0, 255),
        description,
        maxGuests,
        maxChildren,
        maxPets: input.maxPets,
        bathrooms: DEFAULT_ROOM_BATHROOMS,
        isActive,
        pricePerNight: priced ? price : 0,
        siteUnitId: pickSiteUnitId(input.catalog, maxGuests),
        sortOrder,
        snapshot: withRewriteFlag(snapshot, rewritten !== undefined),
      });
      if (input.mode === ROOM_IMPORT_MODE.SYNC) {
        plan.changes.push(
          `Habitación nueva del proveedor "${name}" creada inactiva${priced ? "" : " y sin precio"}: revísala y actívala.`,
        );
      } else if (!priced) {
        plan.changes.push(
          `Habitación "${name}" sin tarifa de referencia: creada inactiva, pendiente de precio.`,
        );
      }
      continue;
    }

    const patch: RoomUpdatePatch = {};
    if (!edited(current, "name") && current.name !== name) {
      patch.name = name.slice(0, 255);
    }
    // A V4P paraphrase is kept until a newer paraphrase replaces it; the
    // provider text never overwrites it (nor a host edit).
    const keepsRewrite = current.description_rewritten === true;
    let rewrittenNow = keepsRewrite;
    if (!edited(current, "description")) {
      if (rewritten !== undefined) {
        rewrittenNow = true;
        if (current.description !== rewritten) {
          patch.description = rewritten;
        }
      } else if (!keepsRewrite && current.description !== description) {
        patch.description = description;
      }
    }
    if (current.max_guests !== maxGuests) {
      patch.max_guests = maxGuests;
    }
    if (
      current.max_children !== undefined &&
      current.max_children !== maxChildren
    ) {
      patch.max_children = maxChildren;
    }
    // Price is never overwritten; a room still pending its first price
    // (0, never edited) takes the reference one.
    if (
      !hasPrice(Number(current.price_per_night)) &&
      !edited(current, "price_per_night") &&
      hasPrice(price)
    ) {
      patch.price_per_night = price;
      if (input.mode === ROOM_IMPORT_MODE.IMPORT && !current.is_active) {
        patch.is_active = true;
      }
    }
    plan.updates.push({
      roomId: current.id,
      providerRoomId: providerRoom.id,
      patch,
      snapshot: withRewriteFlag(snapshot, rewrittenNow),
    });
  }

  for (const room of providerOwned) {
    if (seen.has(String(room.provider_room_id)) || !room.is_active) {
      continue;
    }
    plan.deactivated.push(room.id);
    plan.changes.push(
      `Habitación "${room.name}" ya no aparece en el proveedor: desactivada.`,
    );
  }
  return plan;
}

/** host_edited_fields after a host edit of `fields` (sorted, unique). */
export function mergeHostEditedFields(
  previous: readonly string[] | null | undefined,
  fields: readonly string[],
): string[] {
  return [...new Set([...(previous ?? []), ...fields])].sort();
}
