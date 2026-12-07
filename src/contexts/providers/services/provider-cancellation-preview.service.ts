import type { ProviderRateOffer } from "../domain/provider.types";
import type { ProviderLiveCancellation } from "./provider-room-rates.service";

import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";

import { RoomEntity } from "../../rooms/entities/room.entity";
import { envs } from "../../shared/configs/envs";
import { ProviderError } from "../domain/provider.errors";
import { pickCancellationPreview } from "../domain/provider-cancellation-preview";
import { sampleStays } from "../domain/provider-sample-stays";
import { AccommodationProviderRegistry } from "./accommodation-provider.registry";
import {
  ProviderRoomRatesService,
  toLiveCancellation,
} from "./provider-room-rates.service";

/** The preview is an example: reused for this long per hotel. */
const PREVIEW_CACHE_TTL_MS = 60 * 60 * 1000;
/**
 * A preview without rooms is kept only briefly: the hotel may load rates at
 * any time, and probing every sample stay again on each visit is costly.
 */
const EMPTY_PREVIEW_CACHE_TTL_MS = 5 * 60 * 1000;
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
  /** Inactive rooms (e.g. imported without price) are shown too, flagged. */
  is_active: boolean;
  refundable: CancellationPreviewRate | null;
  non_refundable: CancellationPreviewRate | null;
}

export interface ProviderCancellationPreview {
  provider_site: boolean;
  sample: { checkin: string; checkout: string; adults: number } | null;
  provider_error: boolean;
  checked_at: string | null;
  /** Hotel check-in/check-out times as the provider gives them ("HH:MM"), or null. */
  checkin_time: string | null;
  checkout_time: string | null;
  rooms: CancellationPreviewRoom[];
}

interface PreviewCacheEntry {
  at: number;
  ttl: number;
  value: ProviderCancellationPreview;
}

/**
 * Host wizard (step 6, provider sites): the provider's cancellation terms as a
 * read-only example. Probes the sample stays in order (sampleStays) and keeps
 * the first one that sells at least one of our rooms. Every room linked to
 * the provider counts, active or not (the policy belongs to the hotel's rates).
 * Never throws on a provider failure: provider_error = true and no rooms.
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
        checkin_time: null,
        checkout_time: null,
        rooms: [],
      };
    }
    const key = [property.provider, property.provider_hotel_id, siteId].join(
      "|",
    );
    const cached = this.cache.get(key);
    if (cached && now.getTime() - cached.at < cached.ttl) {
      return cached.value;
    }
    const stays = sampleStays(now.toISOString().slice(0, 10));
    const sampleOf = (stay: (typeof stays)[number]) => ({
      checkin: stay.checkin,
      checkout: stay.checkout,
      adults: stay.adults,
    });
    const failed = (): ProviderCancellationPreview => ({
      provider_site: true,
      sample: sampleOf(stays[0]),
      provider_error: true,
      checked_at: null,
      checkin_time: null,
      checkout_time: null,
      rooms: [],
    });
    if (!this.registry.has(property.provider)) {
      return failed();
    }

    const rooms = await this.roomRepository.find({
      where: { site_id: siteId },
      order: { sort_order: "ASC", id: "ASC" },
      select: {
        id: true,
        name: true,
        provider_room_id: true,
        is_active: true,
      },
    });
    const activeById = new Map(
      rooms.map(room => [room.id, Boolean(room.is_active)]),
    );
    const roomInputs = rooms.map(room => ({
      id: room.id,
      name: room.name,
      provider_room_id: room.provider_room_id ?? null,
    }));

    let picked: ReturnType<typeof pickCancellationPreview> = [];
    let sampleStay = stays[0];
    for (const stay of stays) {
      let offers: ProviderRateOffer[];
      try {
        offers = await this.rates.searchSiteOffers(property, {
          checkin: stay.checkin,
          checkout: stay.checkout,
          adults: stay.adults,
          childrenAges: [],
        });
      } catch (error) {
        if (!(error instanceof ProviderError)) {
          throw error;
        }
        this.logger.warn(
          `Cancellation preview failed for site ${siteId} (${stay.checkin}, ${error.code}): ${error.message}`,
        );
        return failed();
      }
      picked = pickCancellationPreview(roomInputs, offers, envs.CURRENCY);
      if (picked.length > 0) {
        sampleStay = stay;
        break;
      }
    }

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
    const times = await this.hotelTimes(property);
    const value: ProviderCancellationPreview = {
      provider_site: true,
      sample: sampleOf(sampleStay),
      provider_error: false,
      checked_at: now.toISOString(),
      checkin_time: times.checkin_time,
      checkout_time: times.checkout_time,
      rooms: picked.map(pick => ({
        room_id: pick.room_id,
        room_name: pick.room_name,
        is_active: activeById.get(pick.room_id) ?? false,
        refundable: toRate(pick.refundable),
        non_refundable: toRate(pick.non_refundable),
      })),
    };
    this.remember(key, {
      at: now.getTime(),
      ttl:
        value.rooms.length > 0
          ? PREVIEW_CACHE_TTL_MS
          : EMPTY_PREVIEW_CACHE_TTL_MS,
      value,
    });
    return value;
  }

  /** Horas del hotel (solo lectura). Un fallo del proveedor no tumba la vista: devuelve null. */
  private async hotelTimes(property: {
    provider: string;
    provider_hotel_id: string;
  }): Promise<{ checkin_time: string | null; checkout_time: string | null }> {
    try {
      const hotel = await this.registry
        .get(property.provider)
        .getHotel(property.provider_hotel_id);
      return { checkin_time: hotel.checkinTime, checkout_time: hotel.checkoutTime };
    } catch (error) {
      this.logger.warn(
        `Hotel times failed for ${property.provider_hotel_id}: ${(error as Error).message}`,
      );
      return { checkin_time: null, checkout_time: null };
    }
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
