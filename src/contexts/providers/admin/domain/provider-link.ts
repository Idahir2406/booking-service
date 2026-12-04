import {
  haversineMeters,
  parseLegacyCoordinate,
  toGeoPoint,
} from "./duplicate-detection";
import { LEGACY_PROFILE_MODE } from "./provider-import";

/**
 * Case B (link an existing v4p_jsites1 profile to a provider hotel) rules.
 * Pure: which profiles can be linked, how far the profile may be from the
 * hotel, which empty V4P fields the provider data fills (never overwrites)
 * and how the unlink reverts them.
 */

/** Max distance between the profile and the provider hotel (meters). */
export const LINK_MAX_DISTANCE_M = 1000;

/** Logical legacy tables touched by the gap fill (v4p_ prefix added by SQL). */
export const LINK_FILL_TABLE = {
  SITES1: "jsites1",
  SITES2: "jsites2",
} as const;

export type LinkFillTable =
  (typeof LINK_FILL_TABLE)[keyof typeof LINK_FILL_TABLE];

/**
 * Columns case A writes from the provider (insertSite / insertContent) that
 * a link may fill. Never: name, alias, SEO fields, tipsite, active,
 * poblacion (the profile keeps its identity and URL).
 */
export const LINK_FILL_COLUMNS = {
  [LINK_FILL_TABLE.SITES1]: ["geolat", "geolng"],
  [LINK_FILL_TABLE.SITES2]: ["description1_l1", "description2_l1"],
} as const;

export interface LinkFill {
  table: LinkFillTable;
  column: string;
  value: string;
}

/** Only 'legacy' profiles (null/'' = legacy default) can be linked. */
export function isLinkableProfileMode(mode: unknown): boolean {
  if (mode === null || mode === undefined) {
    return true;
  }
  const value = String(mode).trim();
  return value === "" || value === LEGACY_PROFILE_MODE.LEGACY;
}

/** Legacy coordinate usable for a distance (empty, invalid or 0 = none). */
export function legacyCoordinates(
  geolat: unknown,
  geolng: unknown,
): { latitude: number; longitude: number } | null {
  const latitude = parseLegacyCoordinate(geolat);
  const longitude = parseLegacyCoordinate(geolng);
  if (latitude === null || longitude === null) {
    return null;
  }
  if (latitude === 0 || longitude === 0) {
    return null;
  }
  return toGeoPoint(latitude, longitude);
}

export interface LinkDistanceResult {
  allowed: boolean;
  /** Rounded meters; null when either side has no usable coordinates. */
  distance_m: number | null;
  /** The profile has no usable coordinates (they become a gap to fill). */
  site_without_coords: boolean;
}

/**
 * Haversine distance profile <-> hotel. > LINK_MAX_DISTANCE_M is refused;
 * missing coordinates on either side cannot be checked and are allowed.
 */
export function checkLinkDistance(
  site: { geolat: unknown; geolng: unknown },
  hotel: { latitude: number | null; longitude: number | null },
  maxDistanceM: number = LINK_MAX_DISTANCE_M,
): LinkDistanceResult {
  const origin = legacyCoordinates(site.geolat, site.geolng);
  const target = toGeoPoint(hotel.latitude, hotel.longitude);
  if (!origin || !target) {
    return { allowed: true, distance_m: null, site_without_coords: !origin };
  }
  const distance = Math.round(haversineMeters(origin, target));
  return {
    allowed: distance <= maxDistanceM,
    distance_m: distance,
    site_without_coords: false,
  };
}

/** Current V4P values of the fillable columns (null = row/column missing). */
export interface LinkCurrentValues {
  geolat: string | null;
  geolng: string | null;
  description1_l1: string | null;
  description2_l1: string | null;
}

/** Provider values already mapped like case A (null = nothing to offer). */
export interface LinkProviderValues {
  geolat: string | null;
  geolng: string | null;
  /** Escaped plain text (jsites2.description1_l1), paraphrased if possible. */
  description1_l1: string | null;
  /** Sanitized rich text (jsites2.description2_l1), paraphrased if possible. */
  description2_l1: string | null;
}

/** Empty text: null, whitespace or only tags / &nbsp; (e.g. "<p></p>"). */
export function isEmptyLegacyText(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }
  return (
    String(value)
      .replaceAll(/<[^>]*>/g, " ")
      .replaceAll(/&nbsp;/gi, " ")
      .trim() === ""
  );
}

/** Descriptions the link would fill (decides whether to call the rewriter). */
export function descriptionGaps(
  current: Pick<LinkCurrentValues, "description1_l1" | "description2_l1">,
): { short: boolean; long: boolean } {
  return {
    short: isEmptyLegacyText(current.description1_l1),
    long: isEmptyLegacyText(current.description2_l1),
  };
}

/**
 * Gap fill plan: a provider value is written only where the V4P value is
 * empty. Coordinates go as a pair (both replaced when the profile has no
 * usable pair, e.g. "0"/"" or only one of them).
 */
export function planLinkGapFill(
  current: LinkCurrentValues,
  provider: LinkProviderValues,
): LinkFill[] {
  const fills: LinkFill[] = [];
  const providerHasCoords =
    !isEmptyLegacyText(provider.geolat) && !isEmptyLegacyText(provider.geolng);
  if (
    providerHasCoords &&
    legacyCoordinates(current.geolat, current.geolng) === null
  ) {
    fills.push(
      {
        table: LINK_FILL_TABLE.SITES1,
        column: "geolat",
        value: String(provider.geolat),
      },
      {
        table: LINK_FILL_TABLE.SITES1,
        column: "geolng",
        value: String(provider.geolng),
      },
    );
  }
  for (const column of LINK_FILL_COLUMNS[LINK_FILL_TABLE.SITES2]) {
    const value = provider[column];
    if (isEmptyLegacyText(current[column]) && !isEmptyLegacyText(value)) {
      fills.push({
        table: LINK_FILL_TABLE.SITES2,
        column,
        value: String(value),
      });
    }
  }
  return fills;
}

/**
 * Unlink: a filled value is cleared only if it is still exactly the value
 * the link wrote (an edit by the host or an admin is kept).
 */
export function planLinkFillRevert(
  fills: readonly LinkFill[],
  current: Readonly<Record<string, unknown>>,
): LinkFill[] {
  return fills
    .filter(fill => {
      const value = current[`${fill.table}.${fill.column}`];
      return (
        value !== null && value !== undefined && String(value) === fill.value
      );
    })
    .map(fill => ({ ...fill, value: "" }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const ALLOWED_FILL_COLUMNS = new Set<string>([
  ...LINK_FILL_COLUMNS[LINK_FILL_TABLE.SITES1].map(
    column => `${LINK_FILL_TABLE.SITES1}.${column}`,
  ),
  ...LINK_FILL_COLUMNS[LINK_FILL_TABLE.SITES2].map(
    column => `${LINK_FILL_TABLE.SITES2}.${column}`,
  ),
]);

/** content_snapshot.v4p_filled (tolerant; unknown columns are dropped). */
export function readLinkFills(snapshot: unknown): LinkFill[] {
  const list = isRecord(snapshot) ? snapshot.v4p_filled : null;
  if (!Array.isArray(list)) {
    return [];
  }
  const fills: LinkFill[] = [];
  for (const item of list) {
    if (
      !isRecord(item) ||
      typeof item.table !== "string" ||
      typeof item.column !== "string" ||
      typeof item.value !== "string" ||
      !ALLOWED_FILL_COLUMNS.has(`${item.table}.${item.column}`)
    ) {
      continue;
    }
    fills.push({
      table: item.table as LinkFillTable,
      column: item.column,
      value: item.value,
    });
  }
  return fills;
}

const IMAGE_FILE = /^[A-Za-z0-9._-]{1,255}$/;

/** content_snapshot.v4p_appended_images (safe base names only). */
export function readAppendedImages(snapshot: unknown): string[] {
  const list = isRecord(snapshot) ? snapshot.v4p_appended_images : null;
  if (!Array.isArray(list)) {
    return [];
  }
  const files: string[] = [];
  for (const item of list) {
    if (typeof item === "string" && IMAGE_FILE.test(item)) {
      if (!files.includes(item)) {
        files.push(item);
      }
    }
  }
  return files;
}

/** Old + new appended files (order kept, no duplicates). */
export function mergeAppendedImages(
  current: readonly string[],
  added: readonly string[],
): string[] {
  const out = [...current];
  for (const file of added) {
    const name = file.trim();
    if (IMAGE_FILE.test(name) && !out.includes(name)) {
      out.push(name);
    }
  }
  return out;
}

/** jsites1 columns the room import derives (restored on unlink). */
export interface LegacyDerivedColumns {
  precio: string;
  capacity: string;
  rooms: string;
  banos: string;
}

/** content_snapshot.v4p_previous_derived (null = not stored). */
export function readPreviousDerived(
  snapshot: unknown,
): LegacyDerivedColumns | null {
  const value = isRecord(snapshot) ? snapshot.v4p_previous_derived : null;
  if (!isRecord(value)) {
    return null;
  }
  const text = (key: string): string =>
    value[key] === null || value[key] === undefined ? "" : String(value[key]);
  return {
    precio: text("precio"),
    capacity: text("capacity"),
    rooms: text("rooms"),
    banos: text("banos"),
  };
}
