/**
 * "Pets only" admin hotel search: which provider facility ids mean "pets
 * allowed", the local post-filter and the `pets_allowed` view value. Pure
 * functions; the runtime resolution/cache lives in PetFacilityResolver.
 */
import type {
  ProviderFacility,
  ProviderHotelSearchQuery,
  ProviderHotelSummary,
} from "../../domain/provider.types";

/** Facility names that state pets are allowed (EN/ES). */
const PET_FACILITY_NAME =
  /\bpets?\b|pet[- ]friendly|mascotas?|animals? allowed|animales? permitidos?/i;

/** Pet services that do not say pets are allowed ("pet sitting", "pet basket"). */
const PET_SERVICE_NAME =
  /pet[- ](sitting|sitter|basket|bowls?|grooming|bed|walking)|not allowed|no pets|prohibid/i;

/**
 * "1, 2,3" -> [1, 2, 3]; empty/undefined -> null (resolve at runtime).
 * Non-integer parts are ignored; no valid id -> null.
 */
export function parsePetsFacilityIds(raw: string | undefined): number[] | null {
  if (raw === undefined) {
    return null;
  }
  const ids = raw
    .split(",")
    .map(part => part.trim())
    .filter(part => /^\d+$/.test(part))
    .map(Number);
  const unique = [...new Set(ids)];
  return unique.length > 0 ? unique : null;
}

/** Catalogue entries whose name means "pets allowed". */
export function matchPetFacilities(
  facilities: readonly ProviderFacility[],
): ProviderFacility[] {
  return facilities.filter(
    facility =>
      PET_FACILITY_NAME.test(facility.name) &&
      !PET_SERVICE_NAME.test(facility.name),
  );
}

function hasPetFacility(
  facilityIds: readonly number[],
  petIds: readonly number[],
): boolean {
  return facilityIds.some(id => petIds.includes(id));
}

/**
 * Drops hotels whose facility list is known (array) and has no pets id.
 * Rows without facilityIds (null) are kept: the provider filter already ran.
 * A row whose own flag says petsAllowed=true is always kept.
 */
export function filterPetFriendly<
  T extends Pick<ProviderHotelSummary, "facilityIds" | "petsAllowed">,
>(hotels: readonly T[], petIds: readonly number[]): T[] {
  if (petIds.length === 0) {
    return [...hotels];
  }
  return hotels.filter(
    hotel =>
      hotel.petsAllowed === true ||
      hotel.facilityIds === null ||
      hasPetFacility(hotel.facilityIds, petIds),
  );
}

/**
 * `pets_allowed` of a search row: the provider flag first, then the facility
 * list (pets id present -> true, list present without it -> false), else null.
 */
export function derivePetsAllowed(
  hotel: Pick<ProviderHotelSummary, "petsAllowed" | "facilityIds">,
  petIds: readonly number[],
): boolean | null {
  if (hotel.petsAllowed !== null) {
    return hotel.petsAllowed;
  }
  if (hotel.facilityIds === null || petIds.length === 0) {
    return null;
  }
  return hasPetFacility(hotel.facilityIds, petIds);
}

/**
 * Provider query part of the pets filter: none without ids; one id -> strict
 * (that facility required); several ids -> any of them (non-strict).
 */
export function petsSearchFilter(
  petIds: readonly number[],
): Pick<ProviderHotelSearchQuery, "facilityIds" | "strictFacilitiesFiltering"> {
  if (petIds.length === 0) {
    return {};
  }
  return {
    facilityIds: [...petIds],
    strictFacilitiesFiltering: petIds.length === 1,
  };
}
