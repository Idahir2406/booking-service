import type { ProviderHotelRates } from "../../providers/domain/provider.types";
import type { ProviderRatesCacheKeyInput } from "../domain/provider-rates-cache";

import { Injectable, Logger, Optional } from "@nestjs/common";

import { RedisKvService } from "../../shared/cache/redis-kv.service";
import { TtlLruCache } from "../../shared/cache/ttl-lru-cache";
import { envs } from "../../shared/configs/envs";
import {
  providerRatesCacheKey,
  providerRatesGenerationKey,
} from "../domain/provider-rates-cache";

export interface ProviderRatesCacheOptions {
  ttlMs: number;
  maxEntries: number;
}

/**
 * Caché de la búsqueda de tarifas del proveedor para GET rates (no para
 * quote/prebook, que siempre van en vivo). Redis si está disponible (compartida
 * entre instancias); si no, LRU en memoria. Solo se guardan respuestas
 * correctas (también "sin disponibilidad"); los errores nunca.
 */
@Injectable()
export class ProviderRatesCacheService {
  private readonly logger = new Logger(ProviderRatesCacheService.name);
  private readonly memory: TtlLruCache<string>;
  private readonly options: ProviderRatesCacheOptions;

  constructor(
    @Optional() private readonly kv?: RedisKvService,
    @Optional() options?: ProviderRatesCacheOptions,
  ) {
    this.options = options ?? {
      ttlMs: envs.PROVIDER_RATES_CACHE_TTL_SECONDS * 1000,
      maxEntries: envs.PROVIDER_RATES_CACHE_MAX_ENTRIES,
    };
    this.memory = new TtlLruCache<string>(this.options.maxEntries);
  }

  get enabled(): boolean {
    return this.options.ttlMs > 0;
  }

  async getOrSearch(
    input: Omit<ProviderRatesCacheKeyInput, "generation">,
    search: () => Promise<ProviderHotelRates[]>,
  ): Promise<ProviderHotelRates[]> {
    if (!this.enabled) {
      return search();
    }
    const generation = await this.read(
      providerRatesGenerationKey(input.siteId),
    );
    const key = providerRatesCacheKey({
      ...input,
      generation: generation ?? "0",
    });
    const cached = await this.read(key);
    if (cached !== null) {
      try {
        return JSON.parse(cached) as ProviderHotelRates[];
      } catch {
        // Entrada corrupta: se vuelve a buscar.
      }
    }
    const hotels = await search();
    await this.write(key, JSON.stringify(hotels), this.options.ttlMs);
    return hotels;
  }

  /** Invalida todas las búsquedas guardadas del sitio (nueva generación). */
  async invalidateSite(siteId: number): Promise<void> {
    if (!this.enabled) {
      return;
    }
    await this.write(
      providerRatesGenerationKey(siteId),
      String(Date.now()),
      // Debe sobrevivir a las entradas que invalida.
      this.options.ttlMs * 2,
    );
    this.logger.log(`Rates cache invalidated for site ${siteId}`);
  }

  private async read(key: string): Promise<string | null> {
    if (this.kv?.enabled) {
      const value = await this.kv.get(key);
      if (value !== null) {
        return value;
      }
    }
    return this.memory.get(key) ?? null;
  }

  /** Siempre en memoria (respaldo si Redis cae) y en Redis si está. */
  private async write(
    key: string,
    value: string,
    ttlMs: number,
  ): Promise<void> {
    this.memory.set(key, value, ttlMs);
    if (this.kv?.enabled) {
      await this.kv.set(key, value, ttlMs);
    }
  }
}
