import type { ProviderGuestReview } from "../domain/provider.types";

import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";

import { ProviderPropertyEntity } from "../entities/provider-property.entity";
import { AccommodationProviderRegistry } from "./accommodation-provider.registry";

/** Reviews shown per site; the page reveals them locally ("Ver más"). */
export const PROVIDER_GUEST_REVIEWS_MAX = 20;

/** Successful reads are reused this long (display-only, nothing persisted). */
const CACHE_TTL_MS = 60 * 60 * 1000;
/** Empty or failed reads are retried sooner. */
const EMPTY_CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;

export interface ProviderGuestReviewsView {
  source: string;
  items: ProviderGuestReview[];
}

interface CacheEntry {
  expiresAt: number;
  value: ProviderGuestReviewsView;
}

/**
 * Live guest reviews of a provider site, for the public listing. Reads the
 * provider on demand and keeps them in a small in-memory cache: they are
 * never written to our database (copying third-party content is not needed).
 * Failures degrade to an empty list so the listing never breaks.
 */
@Injectable()
export class ProviderGuestReviewsService {
  private readonly logger = new Logger(ProviderGuestReviewsService.name);
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    @InjectRepository(ProviderPropertyEntity)
    private readonly propertyRepository: Repository<ProviderPropertyEntity>,
    private readonly registry: AccommodationProviderRegistry,
  ) {}

  /** null when the site is not a provider property. */
  async forSite(siteId: number): Promise<ProviderGuestReviewsView | null> {
    const property = await this.propertyRepository.findOne({
      where: { site_id: siteId },
    });
    if (!property) {
      return null;
    }

    const key = `${property.provider}:${property.provider_hotel_id}`;
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > now) {
      return hit.value;
    }

    let items: ProviderGuestReview[] = [];
    let ok = true;
    try {
      const provider = this.registry.get(property.provider);
      items = (
        await provider.getHotelReviews(property.provider_hotel_id)
      ).slice(0, PROVIDER_GUEST_REVIEWS_MAX);
    } catch (error) {
      ok = false;
      this.logger.warn(
        `Guest reviews unavailable for site ${siteId} (${key}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const value: ProviderGuestReviewsView = {
      source: property.provider,
      items,
    };
    this.remember(key, {
      value,
      expiresAt: now + (ok && items.length > 0 ? CACHE_TTL_MS : EMPTY_CACHE_TTL_MS),
    });
    return value;
  }

  private remember(key: string, entry: CacheEntry): void {
    if (this.cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
    this.cache.set(key, entry);
  }
}
