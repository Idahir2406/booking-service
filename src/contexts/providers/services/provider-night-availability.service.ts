import type { ProviderNightRoom } from "../domain/provider-night-availability";

import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";

import { addDays } from "../../ical/domain/ical-dates";
import { RoomEntity } from "../../rooms/entities/room.entity";
import { envs } from "../../shared/configs/envs";
import { ProviderError } from "../domain/provider.errors";
import {
  buildProviderNightRooms,
  queryableNights,
  sellableRoomIds,
} from "../domain/provider-night-availability";
import { AccommodationProviderRegistry } from "./accommodation-provider.registry";
import { ProviderRoomRatesService } from "./provider-room-rates.service";

/** Reference occupancy of the 1-night searches. */
export const PROVIDER_NIGHT_ADULTS = 2;
/** A night's search is reused for this long (calendar navigation). */
const NIGHT_CACHE_TTL_MS = 60 * 60 * 1000;
const NIGHT_CACHE_MAX_ENTRIES = 5000;
/** Parallel searches per request (provider rate limit). */
const NIGHT_SEARCH_CONCURRENCY = 3;

interface NightCacheEntry {
  at: number;
  ids: Set<string>;
}

export interface ProviderNightAvailabilityResult {
  provider_site: boolean;
  adults: number;
  checked_at: string | null;
  provider_error: boolean;
  rooms: ProviderNightRoom[];
}

/** Runs `worker` over `items` with at most `limit` calls in flight. */
async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const runners = Array.from(
    { length: Math.min(limit, queue.length) },
    async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        await worker(item);
      }
    },
  );
  await Promise.all(runners);
}

/**
 * Live provider availability per room and night (host occupancy calendar and
 * /reservar date picker): one 1-night rates search per night, cached
 * NIGHT_CACHE_TTL_MS per hotel and night. Past nights are never queried.
 * "no_offer" means the provider sells nothing that night, not "occupied".
 */
@Injectable()
export class ProviderNightAvailabilityService {
  private readonly logger = new Logger(ProviderNightAvailabilityService.name);
  private readonly cache = new Map<string, NightCacheEntry>();

  constructor(
    private readonly rates: ProviderRoomRatesService,
    private readonly registry: AccommodationProviderRegistry,
    @InjectRepository(RoomEntity)
    private readonly roomRepository: Repository<RoomEntity>,
  ) {}

  async forSite(
    siteId: number,
    nights: readonly string[],
    options: { roomId?: number; now?: Date; activeOnly?: boolean } = {},
  ): Promise<ProviderNightAvailabilityResult> {
    const empty: ProviderNightAvailabilityResult = {
      provider_site: false,
      adults: PROVIDER_NIGHT_ADULTS,
      checked_at: null,
      provider_error: false,
      rooms: [],
    };
    const property = await this.rates.findProperty(siteId);
    if (!property) {
      return empty;
    }
    const rooms = await this.roomRepository.find({
      where: {
        site_id: siteId,
        ...(options.roomId === undefined ? {} : { id: options.roomId }),
        ...(options.activeOnly === true ? { is_active: true } : {}),
      },
      select: { id: true, provider_room_id: true },
    });
    const results = new Map<string, Set<string> | null>();
    let providerError = false;
    const stamps: number[] = [];

    const now = options.now ?? new Date();
    const today = now.toISOString().slice(0, 10);
    const toQuery = this.registry.has(property.provider)
      ? queryableNights(nights, today)
      : [];
    if (!this.registry.has(property.provider)) {
      providerError = true;
    }

    const currency = envs.CURRENCY.toUpperCase();
    await runWithConcurrency(toQuery, NIGHT_SEARCH_CONCURRENCY, async night => {
      const key = [property.provider, property.provider_hotel_id, night].join(
        "|",
      );
      const cached = this.cache.get(key);
      if (cached && now.getTime() - cached.at < NIGHT_CACHE_TTL_MS) {
        results.set(night, cached.ids);
        stamps.push(cached.at);
        return;
      }
      try {
        const offers = await this.rates.searchSiteOffers(property, {
          checkin: night,
          checkout: addDays(night, 1),
          adults: PROVIDER_NIGHT_ADULTS,
          childrenAges: [],
        });
        const ids = sellableRoomIds(offers, currency);
        const at = Date.now();
        this.remember(key, { at, ids });
        results.set(night, ids);
        stamps.push(at);
      } catch (error) {
        if (!(error instanceof ProviderError)) {
          throw error;
        }
        providerError = true;
        results.set(night, null);
        this.logger.warn(
          `Night availability failed for site ${siteId} on ${night} (${error.code}): ${error.message}`,
        );
      }
    });

    return {
      provider_site: true,
      adults: PROVIDER_NIGHT_ADULTS,
      checked_at:
        stamps.length === 0
          ? null
          : new Date(Math.min(...stamps)).toISOString(),
      provider_error: providerError,
      rooms: buildProviderNightRooms(
        nights,
        rooms.map(room => ({
          id: room.id,
          provider_room_id: room.provider_room_id ?? null,
        })),
        results,
      ),
    };
  }

  private remember(key: string, entry: NightCacheEntry): void {
    if (this.cache.size >= NIGHT_CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) {
        this.cache.delete(oldest.value);
      }
    }
    this.cache.set(key, entry);
  }
}
