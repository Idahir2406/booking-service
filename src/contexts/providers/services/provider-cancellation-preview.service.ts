import type { ProviderRateOffer } from "../domain/provider.types";
import type { ProviderLiveCancellation } from "./provider-room-rates.service";

import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";

import { addDays } from "../../ical/domain/ical-dates";
import { RoomEntity } from "../../rooms/entities/room.entity";
import { envs } from "../../shared/configs/envs";
import { ProviderError } from "../domain/provider.errors";
import {
  CANCELLATION_PREVIEW_ADULTS,
  CANCELLATION_PREVIEW_LEAD_DAYS,
  CANCELLATION_PREVIEW_NIGHTS,
  pickCancellationPreview,
} from "../domain/provider-cancellation-preview";
import { AccommodationProviderRegistry } from "./accommodation-provider.registry";
import {
  ProviderRoomRatesService,
  toLiveCancellation,
} from "./provider-room-rates.service";

/** The preview is an example: reused for this long per hotel. */
const PREVIEW_CACHE_TTL_MS = 60 * 60 * 1000;
const PREVIEW_CACHE_MAX_ENTRIES = 500;

export interface CancellationPreviewRate {
  board_name: string | null;
  refundable: boolean;
  /** Penalties in sell terms, deadline ASC (UTC ISO). */
  cancellation: ProviderLiveCancellation[];
}

export interface CancellationPreviewRoom {
  room_id: number;
  room_name: string;
  refundable: CancellationPreviewRate | null;
  non_refundable: CancellationPreviewRate | null;
}

export interface ProviderCancellationPreview {
  provider_site: boolean;
  sample: { checkin: string; checkout: string; adults: number } | null;
  provider_error: boolean;
  checked_at: string | null;
  rooms: CancellationPreviewRoom[];
}

interface PreviewCacheEntry {
  at: number;
  value: ProviderCancellationPreview;
}

/**
 * Host wizard (step 6, provider sites): the provider's cancellation terms as a
 * read-only example (one rates search of a sample stay). Never throws on a
 * provider failure: provider_error = true and no rooms.
 */
@Injectable()
export class ProviderCancellationPreviewService {
  private readonly logger = new Logger(ProviderCancellationPreviewService.name);
  private readonly cache = new Map<string, PreviewCacheEntry>();

  constructor(
    private readonly rates: ProviderRoomRatesService,
    private readonly registry: AccommodationProviderRegistry,
    @InjectRepository(RoomEntity)
    private readonly roomRepository: Repository<RoomEntity>,
  ) {}

  async forSite(
    siteId: number,
    now: Date = new Date(),
  ): Promise<ProviderCancellationPreview> {
    const property = await this.rates.findProperty(siteId);
    if (!property) {
      return {
        provider_site: false,
        sample: null,
        provider_error: false,
        checked_at: null,
        rooms: [],
      };
    }
    const checkin = addDays(
      now.toISOString().slice(0, 10),
      CANCELLATION_PREVIEW_LEAD_DAYS,
    );
    const sample = {
      checkin,
      checkout: addDays(checkin, CANCELLATION_PREVIEW_NIGHTS),
      adults: CANCELLATION_PREVIEW_ADULTS,
    };
    const key = [property.provider, property.provider_hotel_id, siteId].join(
      "|",
    );
    const cached = this.cache.get(key);
    if (cached && now.getTime() - cached.at < PREVIEW_CACHE_TTL_MS) {
      return cached.value;
    }
    if (!this.registry.has(property.provider)) {
      return {
        provider_site: true,
        sample,
        provider_error: true,
        checked_at: null,
        rooms: [],
      };
    }

    let offers: ProviderRateOffer[];
    try {
      offers = await this.rates.searchSiteOffers(property, {
        checkin: sample.checkin,
        checkout: sample.checkout,
        adults: sample.adults,
        childrenAges: [],
      });
    } catch (error) {
      if (!(error instanceof ProviderError)) {
        throw error;
      }
      this.logger.warn(
        `Cancellation preview failed for site ${siteId} (${error.code}): ${error.message}`,
      );
      return {
        provider_site: true,
        sample,
        provider_error: true,
        checked_at: null,
        rooms: [],
      };
    }

    const rooms = await this.roomRepository.find({
      where: { site_id: siteId, is_active: true },
      order: { sort_order: "ASC", id: "ASC" },
      select: { id: true, name: true, provider_room_id: true },
    });
    const markupRate = await this.rates.markupRate();
    const toRate = (
      offer: ProviderRateOffer | null,
    ): CancellationPreviewRate | null =>
      offer === null
        ? null
        : {
            board_name: offer.boardName,
            refundable: offer.refundable,
            cancellation: toLiveCancellation(
              offer.cancellationPolicies,
              markupRate,
            ),
          };
    const value: ProviderCancellationPreview = {
      provider_site: true,
      sample,
      provider_error: false,
      checked_at: now.toISOString(),
      rooms: pickCancellationPreview(
        rooms.map(room => ({
          id: room.id,
          name: room.name,
          provider_room_id: room.provider_room_id ?? null,
        })),
        offers,
        envs.CURRENCY,
      ).map(pick => ({
        room_id: pick.room_id,
        room_name: pick.room_name,
        refundable: toRate(pick.refundable),
        non_refundable: toRate(pick.non_refundable),
      })),
    };
    this.remember(key, { at: now.getTime(), value });
    return value;
  }

  private remember(key: string, entry: PreviewCacheEntry): void {
    if (this.cache.size >= PREVIEW_CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) {
        this.cache.delete(oldest.value);
      }
    }
    this.cache.set(key, entry);
  }
}
