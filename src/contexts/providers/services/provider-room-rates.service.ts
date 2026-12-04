import type {
  PrebookResult,
  ProviderCancellationPolicy,
  ProviderHotel,
  ProviderRateOffer,
} from "../domain/provider.types";
import type { ProviderRoomRef } from "../domain/provider-room-match";

import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Not, Repository } from "typeorm";

import { PlatformSettingsService } from "../../payments/services/platform-settings.service";
import { RoomEntity } from "../../rooms/entities/room.entity";
import { envs } from "../../shared/configs/envs";
import {
  PROVIDER_RATE_LIMITED_CODE,
  ProviderError,
  ProviderRateLimitedError,
} from "../domain/provider.errors";
import { computeSellPrice } from "../domain/provider-pricing";
import {
  matchOffersToRooms,
  offersForRoom,
  pickRoomOffer,
} from "../domain/provider-room-match";
import {
  PROVIDER_PROPERTY_STATUS,
  ProviderPropertyEntity,
} from "../entities/provider-property.entity";
import { AccommodationProviderRegistry } from "./accommodation-provider.registry";

/** Default age when the traveler gives a children count without ages. */
export const DEFAULT_CHILD_AGE = 10;
/** Live rates of one search are reused for this long (quote re-renders). */
const RATES_CACHE_TTL_MS = 2 * 60 * 1000;
const RATES_CACHE_MAX_ENTRIES = 500;

export const PROVIDER_LIVE_REASON = {
  NOT_PROVIDER: "not_provider_room",
  NOT_BOOKABLE: "property_not_active",
  ROOM_NOT_MAPPED: "room_not_mapped",
  NO_OFFER: "no_offer",
  PROVIDER_ERROR: "provider_error",
  /** Persistent 429 of the provider (retry in a minute). */
  RATE_LIMITED: PROVIDER_RATE_LIMITED_CODE,
  CURRENCY: "currency_unsupported",
} as const;

export type ProviderLiveReason =
  (typeof PROVIDER_LIVE_REASON)[keyof typeof PROVIDER_LIVE_REASON];

export interface ProviderLiveStayQuery {
  checkin: string;
  checkout: string;
  adults: number;
  childrenAges: number[];
  /** Provider board type wanted (RO/BB/...), null = any. */
  boardCode?: string | null;
}

export interface ProviderLiveCancellation {
  /** UTC ISO instant from which `amount_cents` is charged. */
  until: string;
  /** Penalty in sell terms (provider amount + V4P markup). */
  amount_cents: number;
  currency: string | null;
}

export interface ProviderLiveOffer {
  property: ProviderPropertyEntity;
  offer: ProviderRateOffer;
  netCents: number;
}

export interface ProviderLiveResult {
  available: boolean;
  reason: ProviderLiveReason | null;
  live: ProviderLiveOffer | null;
}

type RoomLike = Pick<
  RoomEntity,
  "id" | "site_id" | "name" | "provider_room_id" | "provider_room_json"
>;

interface CacheEntry {
  at: number;
  offers: ProviderRateOffer[];
}

function sameCurrency(a: string | null | undefined, b: string): boolean {
  return (a ?? "").toUpperCase() === b.toUpperCase();
}

/** Provider room names known from the import snapshot of the hotel. */
function snapshotRoomNames(contentSnapshot: unknown): Map<string, string> {
  const names = new Map<string, string>();
  const rooms = (contentSnapshot as Partial<ProviderHotel> | null)?.rooms;
  if (Array.isArray(rooms)) {
    for (const room of rooms) {
      if (room && typeof room.id === "string" && room.name) {
        names.set(room.id, room.name);
      }
    }
  }
  return names;
}

/** Penalties in sell terms (same basis as ProviderCancellationService). */
export function toLiveCancellation(
  policies: readonly ProviderCancellationPolicy[],
  markupRate: number,
): ProviderLiveCancellation[] {
  return policies.map(policy => ({
    until: policy.deadline,
    amount_cents: computeSellPrice(
      Math.max(0, Math.round(policy.amountCents)),
      markupRate,
    ).sellCents,
    currency: policy.currency,
  }));
}

/**
 * Live provider availability of one v4p room (rooms imported from the
 * provider, plan provider-rooms-unified-booking): rates search with room
 * mapping, offer of this room (mappedRoomId, else unique name match), board
 * preference, then cheapest refundable, then cheapest. Never touches v4p
 * availability rows.
 */
@Injectable()
export class ProviderRoomRatesService {
  private readonly logger = new Logger(ProviderRoomRatesService.name);
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    @InjectRepository(ProviderPropertyEntity)
    private readonly propertyRepository: Repository<ProviderPropertyEntity>,
    @InjectRepository(RoomEntity)
    private readonly roomRepository: Repository<RoomEntity>,
    private readonly registry: AccommodationProviderRegistry,
    private readonly settings: PlatformSettingsService,
  ) {}

  /** Provider link of the site (any status but delisted), null = v4p site. */
  async findProperty(siteId: number): Promise<ProviderPropertyEntity | null> {
    return this.propertyRepository.findOne({
      where: { site_id: siteId, status: Not(PROVIDER_PROPERTY_STATUS.DELISTED) },
    });
  }

  isBookable(property: ProviderPropertyEntity): boolean {
    return (
      property.status === PROVIDER_PROPERTY_STATUS.ACTIVE &&
      this.registry.has(property.provider)
    );
  }

  markupRate(): Promise<number> {
    return this.settings.get("provider_markup_rate");
  }

  minMarginRate(): Promise<number> {
    return this.settings.get("provider_min_margin_rate");
  }

  /**
   * Offer to sell for `room` and the stay. Provider errors become
   * reason provider_error / provider_rate_limited (never thrown).
   */
  async findRoomOffer(
    property: ProviderPropertyEntity,
    room: RoomLike,
    stay: ProviderLiveStayQuery,
  ): Promise<ProviderLiveResult> {
    if (!this.isBookable(property)) {
      return this.unavailable(PROVIDER_LIVE_REASON.NOT_BOOKABLE);
    }
    if (!room.provider_room_id) {
      return this.unavailable(PROVIDER_LIVE_REASON.ROOM_NOT_MAPPED);
    }
    let offers: ProviderRateOffer[];
    try {
      offers = await this.searchSiteOffers(property, stay);
    } catch (error) {
      if (error instanceof ProviderError) {
        this.logger.warn(
          `Live rates failed for site ${property.site_id} (${error.name} ${error.code}): ${error.message}`,
        );
        return this.unavailable(
          error instanceof ProviderRateLimitedError
            ? PROVIDER_LIVE_REASON.RATE_LIMITED
            : PROVIDER_LIVE_REASON.PROVIDER_ERROR,
        );
      }
      throw error;
    }
    const currency = envs.CURRENCY.toUpperCase();
    const own = offersForRoom(offers, room.provider_room_id).filter(offer =>
      sameCurrency(offer.currency, currency),
    );
    const offer = pickRoomOffer(own, stay.boardCode ?? null);
    if (!offer || offer.netCents === null) {
      return this.unavailable(PROVIDER_LIVE_REASON.NO_OFFER);
    }
    return {
      available: true,
      reason: null,
      live: { property, offer, netCents: offer.netCents },
    };
  }

  /** Locks the offer (callers map provider errors). */
  prebook(providerName: string, offerId: string): Promise<PrebookResult> {
    return this.registry.get(providerName).prebook(offerId);
  }

  /**
   * Offers of every room of the site, matched to our provider rooms (one
   * search per hotel/stay, cached RATES_CACHE_TTL_MS).
   */
  async searchSiteOffers(
    property: ProviderPropertyEntity,
    stay: ProviderLiveStayQuery,
  ): Promise<ProviderRateOffer[]> {
    const key = [
      property.provider,
      property.provider_hotel_id,
      stay.checkin,
      stay.checkout,
      stay.adults,
      stay.childrenAges.join("-"),
    ].join("|");
    const now = Date.now();
    const cached = this.cache.get(key);
    let offers: ProviderRateOffer[];
    if (cached && now - cached.at < RATES_CACHE_TTL_MS) {
      offers = cached.offers;
    } else {
      const hotels = await this.registry.get(property.provider).searchRates({
        hotelIds: [property.provider_hotel_id],
        checkin: stay.checkin,
        checkout: stay.checkout,
        occupancies: [{ adults: stay.adults, childrenAges: stay.childrenAges }],
        currency: envs.CURRENCY.toUpperCase(),
        roomMapping: true,
      });
      offers = hotels
        .filter(hotel => hotel.hotelId === property.provider_hotel_id)
        .flatMap(hotel => hotel.offers);
      this.remember(key, { at: now, offers });
    }
    return matchOffersToRooms(offers, await this.roomRefs(property));
  }

  private async roomRefs(
    property: ProviderPropertyEntity,
  ): Promise<ProviderRoomRef[]> {
    const rooms = await this.roomRepository.find({
      where: { site_id: property.site_id },
      select: {
        id: true,
        name: true,
        provider_room_id: true,
        provider_room_json: true,
      },
    });
    const snapshotNames = snapshotRoomNames(property.content_snapshot);
    return rooms
      .filter(
        (room): room is RoomEntity & { provider_room_id: string } =>
          typeof room.provider_room_id === "string" &&
          room.provider_room_id !== "",
      )
      .map(room => ({
        providerRoomId: room.provider_room_id,
        names: [
          room.provider_room_json?.name ?? null,
          snapshotNames.get(room.provider_room_id) ?? null,
          room.name,
        ],
      }));
  }

  private remember(key: string, entry: CacheEntry): void {
    if (this.cache.size >= RATES_CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) {
        this.cache.delete(oldest.value);
      }
    }
    this.cache.set(key, entry);
  }

  private unavailable(reason: ProviderLiveReason): ProviderLiveResult {
    return { available: false, reason, live: null };
  }
}

/** children count + optional ages -> provider ages (0-17). */
export function resolveChildrenAges(
  children: number | null | undefined,
  ages: readonly number[] | null | undefined,
): number[] {
  const valid = (ages ?? []).filter(
    age => Number.isInteger(age) && age >= 0 && age <= 17,
  );
  const count = Math.max(Math.trunc(children ?? 0), valid.length);
  const result = valid.slice(0, count);
  while (result.length < count) {
    result.push(DEFAULT_CHILD_AGE);
  }
  return result;
}
