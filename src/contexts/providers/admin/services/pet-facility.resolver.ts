import type { ProviderFacility } from "../../domain/provider.types";

import { Inject, Injectable, Logger } from "@nestjs/common";

import { PROVIDER_NAME } from "../../domain/provider.types";
import { AccommodationProviderRegistry } from "../../services/accommodation-provider.registry";
import { matchPetFacilities } from "../domain/pet-facilities";

export const PET_FACILITY_CONFIG = Symbol("PET_FACILITY_CONFIG");

export interface PetFacilityConfig {
  /** NUITEE_PETS_FACILITY_IDS parsed; null = resolve from the catalogue. */
  overrideIds: number[] | null;
  /** Cache TTL of a catalogue resolution (found or not). */
  cacheTtlMs: number;
  /** Clock (tests); defaults to Date.now. */
  now?: () => number;
}

export const PET_FACILITY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export const PET_FACILITY_SOURCE = {
  ENV: "env",
  CATALOGUE: "catalogue",
  NONE: "none",
} as const;

export type PetFacilitySource =
  (typeof PET_FACILITY_SOURCE)[keyof typeof PET_FACILITY_SOURCE];

export interface PetFacilityResolution {
  /** Empty when nothing could be resolved (search runs unfiltered). */
  ids: number[];
  source: PetFacilitySource;
}

interface CacheEntry {
  resolution: PetFacilityResolution;
  expiresAt: number;
}

/**
 * Facility ids meaning "pets allowed" for the provider hotel search:
 * NUITEE_PETS_FACILITY_IDS when set, else matched by name in the provider
 * catalogue (GET /data/facilities) and cached in memory. A catalogue failure
 * is not cached, so the next search retries.
 */
@Injectable()
export class PetFacilityResolver {
  private readonly logger = new Logger(PetFacilityResolver.name);
  private cache: CacheEntry | null = null;
  private inFlight: Promise<PetFacilityResolution> | null = null;

  constructor(
    @Inject(PET_FACILITY_CONFIG) private readonly config: PetFacilityConfig,
    private readonly registry: AccommodationProviderRegistry,
  ) {}

  private now(): number {
    return (this.config.now ?? Date.now)();
  }

  async resolve(): Promise<PetFacilityResolution> {
    if (this.config.overrideIds !== null) {
      return {
        ids: [...this.config.overrideIds],
        source: PET_FACILITY_SOURCE.ENV,
      };
    }
    if (this.cache && this.cache.expiresAt > this.now()) {
      return this.cache.resolution;
    }
    this.inFlight ??= this.fromCatalogue().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async fromCatalogue(): Promise<PetFacilityResolution> {
    let facilities: ProviderFacility[];
    try {
      facilities = await this.registry
        .get(PROVIDER_NAME.NUITEE)
        .listFacilities();
    } catch (error) {
      this.logger.warn(
        `Pets facility catalogue unavailable, searching without the pets filter: ${
          error instanceof Error
            ? `${error.name} ${error.message}`
            : String(error)
        }`,
      );
      return { ids: [], source: PET_FACILITY_SOURCE.NONE };
    }
    const matched = matchPetFacilities(facilities);
    const resolution: PetFacilityResolution =
      matched.length > 0
        ? {
            ids: matched.map(facility => facility.id),
            source: PET_FACILITY_SOURCE.CATALOGUE,
          }
        : { ids: [], source: PET_FACILITY_SOURCE.NONE };
    if (matched.length > 0) {
      this.logger.log(
        `Pets facility ids resolved from the catalogue: ${matched
          .map(facility => `${facility.id}=${JSON.stringify(facility.name)}`)
          .join(", ")}`,
      );
    } else {
      this.logger.warn(
        `No pets facility found among ${facilities.length} provider facilities; set NUITEE_PETS_FACILITY_IDS. Searching without the pets filter.`,
      );
    }
    this.cache = {
      resolution,
      expiresAt: this.now() + this.config.cacheTtlMs,
    };
    return resolution;
  }
}
