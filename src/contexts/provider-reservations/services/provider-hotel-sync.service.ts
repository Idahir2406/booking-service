import type { ProviderHotel } from "../../providers/domain/provider.types";

import { Injectable, Logger, Optional } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository } from "typeorm";

import { readPetsSnapshot } from "../../providers/admin/domain/provider-import";
import {
  ProviderNotFoundError,
  ProviderRateLimitedError,
} from "../../providers/domain/provider.errors";
import { syncBackoffMs } from "../../providers/domain/provider-rate-limit";
import { ROOM_IMPORT_MODE } from "../../providers/domain/provider-room-import";
import {
  PROVIDER_PROPERTY_STATUS,
  ProviderPropertyEntity,
} from "../../providers/entities/provider-property.entity";
import { AccommodationProviderRegistry } from "../../providers/services/accommodation-provider.registry";
import { ProviderContentRewriteService } from "../../providers/services/provider-content-rewrite.service";
import { ProviderRoomImportService } from "../../providers/services/provider-room-import.service";
import { ProviderRoomPhotosService } from "../../providers/services/provider-room-photos.service";
import { envs } from "../../shared/configs/envs";
import { ProviderNotifierService } from "./provider-notifier.service";

export interface HotelSyncSummary {
  synced: number;
  paused: number;
  errors: number;
  changes: string[];
  /** 429 recibidos (cada uno con su pausa y reintento del mismo hotel). */
  rate_limited?: number;
  /** true = abortada por demasiados 429 seguidos (resto de hoteles sin tocar). */
  aborted?: boolean;
  /** Habitaciones de proveedor sin fotos locales (las baja el cron PHP). */
  rooms_pending_photos?: number;
}

export interface HotelSyncPacing {
  delayMs: number;
  backoffMaxMs: number;
  maxConsecutive429: number;
  /** Base del backoff exponencial cuando el 429 no trae Retry-After. */
  backoffBaseMs: number;
}

export function hotelSyncPacingFromEnv(): HotelSyncPacing {
  return {
    delayMs: envs.PROVIDER_SYNC_DELAY_MS,
    backoffMaxMs: envs.PROVIDER_SYNC_BACKOFF_MAX_MS,
    maxConsecutive429: envs.PROVIDER_SYNC_MAX_CONSECUTIVE_429,
    backoffBaseMs: 5000,
  };
}

function sleep(ms: number): Promise<void> {
  return ms > 0
    ? new Promise(resolve => setTimeout(resolve, ms))
    : Promise.resolve();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Same shape the booking emails read (petsAllowed + petPolicy). */
export function petsSnapshotOf(hotel: ProviderHotel): Record<string, unknown> {
  return { petsAllowed: hotel.petsAllowed, petPolicy: hotel.petPolicy };
}

/** Keys of content_snapshot owned by V4P (provider-import), not the provider. */
const CONTENT_EXTRA_KEYS = [
  "origin",
  "previous_profile_mode",
  "linked_at",
  "linked_by",
  "images_imported_at",
  "images_imported_count",
  "v4p_rewrite",
  "v4p_photos",
  "v4p_text_reviewed",
  // Caso B: sin estas claves desvincular ya no revertiría lo añadido.
  "v4p_filled",
  "v4p_appended_images",
  "v4p_previous_derived",
] as const;

/**
 * Next pets_snapshot: a policy reviewed by V4P (admin edit or approved hotel
 * policy) is kept and only the provider's raw copy is refreshed; otherwise
 * the provider's policy replaces it.
 */
export function syncedPetsSnapshot(
  previous: unknown,
  hotel: ProviderHotel,
): Record<string, unknown> {
  const reviewed = readPetsSnapshot(previous);
  if (reviewed?.reviewed) {
    return {
      ...reviewed,
      provider_pets_allowed: hotel.petsAllowed,
      provider_pet_policy: { ...hotel.petPolicy },
    };
  }
  return petsSnapshotOf(hotel);
}

/** Fresh provider content, keeping the V4P extras of the previous one. */
export function syncedContentSnapshot(
  previous: unknown,
  hotel: ProviderHotel,
): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  if (typeof previous === "object" && previous !== null) {
    for (const key of CONTENT_EXTRA_KEYS) {
      if (key in previous) {
        extras[key] = (previous as Record<string, unknown>)[key];
      }
    }
  }
  return { ...hotel, ...extras };
}

/**
 * Weekly refresh of linked provider hotels (active/paused): pets snapshot,
 * content snapshot and last_synced_at. A hotel that no longer accepts pets
 * (petsAllowed === false) or that the provider removed (404) is paused; only
 * provider_properties.status changes (the rates endpoint already requires an
 * active link), never v4p_jsites1. V4P gets one digest email per run.
 */
@Injectable()
export class ProviderHotelSyncService {
  private readonly logger = new Logger(ProviderHotelSyncService.name);

  /** Sustituible en tests (sin esperas reales). */
  sleep: (ms: number) => Promise<void> = sleep;

  constructor(
    @InjectRepository(ProviderPropertyEntity)
    private readonly propertyRepository: Repository<ProviderPropertyEntity>,
    private readonly registry: AccommodationProviderRegistry,
    private readonly notifier: ProviderNotifierService,
    @Optional() private readonly roomImport?: ProviderRoomImportService,
    @Optional() private readonly roomPhotos?: ProviderRoomPhotosService,
    @Optional() private readonly rewrites?: ProviderContentRewriteService,
  ) {}

  /**
   * Hoteles en serie con una pausa entre ellos (PROVIDER_SYNC_DELAY_MS). Un
   * 429 pausa (Retry-After o backoff exponencial) y reintenta el mismo hotel;
   * tras PROVIDER_SYNC_MAX_CONSECUTIVE_429 seguidos se aborta la ejecución
   * con log + aviso al admin (la próxima semana se vuelve a intentar).
   */
  async run(
    now: Date = new Date(),
    pacing: HotelSyncPacing = hotelSyncPacingFromEnv(),
  ): Promise<HotelSyncSummary> {
    const summary: HotelSyncSummary = {
      synced: 0,
      paused: 0,
      errors: 0,
      changes: [],
      rate_limited: 0,
      aborted: false,
    };
    const properties = await this.propertyRepository.find({
      where: {
        status: In([
          PROVIDER_PROPERTY_STATUS.ACTIVE,
          PROVIDER_PROPERTY_STATUS.PAUSED,
        ]),
      },
      order: { id: "ASC" },
    });
    let consecutive429 = 0;
    let index = 0;
    while (index < properties.length) {
      const property = properties[index];
      if (index > 0 && consecutive429 === 0) {
        await this.sleep(pacing.delayMs);
      }
      try {
        await this.syncOne(property, now, summary);
        consecutive429 = 0;
        index += 1;
      } catch (error) {
        if (error instanceof ProviderRateLimitedError) {
          consecutive429 += 1;
          summary.rate_limited = (summary.rate_limited ?? 0) + 1;
          if (consecutive429 >= pacing.maxConsecutive429) {
            summary.aborted = true;
            const pending = properties.length - index;
            this.logger.error(
              `Provider hotel sync aborted: ${consecutive429} consecutive 429 (${pending} hotels left)`,
            );
            summary.changes.push(
              `Sincronización ABORTADA: el proveedor respondió ${consecutive429} veces seguidas "demasiadas peticiones" (429). Quedan ${pending} hoteles sin sincronizar; se reintentará la próxima semana.`,
            );
            break;
          }
          const waitMs = syncBackoffMs({
            consecutive: consecutive429,
            retryAfterMs: error.retryAfterMs,
            baseMs: pacing.backoffBaseMs,
            maxMs: pacing.backoffMaxMs,
          });
          this.logger.warn(
            `Hotel sync 429 for ${property.provider}:${property.provider_hotel_id}; waiting ${waitMs} ms (${consecutive429}/${pacing.maxConsecutive429})`,
          );
          await this.sleep(waitMs);
          continue;
        }
        consecutive429 = 0;
        index += 1;
        summary.errors += 1;
        this.logger.error(
          `Hotel sync failed for ${property.provider}:${property.provider_hotel_id} (site ${property.site_id}): ${errorMessage(error)}`,
        );
      }
    }
    if (summary.errors > 0) {
      summary.changes.push(
        `${summary.errors} hoteles no se pudieron sincronizar (error del proveedor); se reintentará la próxima semana.`,
      );
    }
    await this.countPendingPhotos(summary);
    await this.notifier.sendAdminDigest(
      summary.aborted
        ? "Sincronización semanal de hoteles de proveedor ABORTADA (429)"
        : "Sincronización semanal de hoteles de proveedor",
      summary.changes,
    );
    this.logger.log(
      `Provider hotel sync: ${summary.synced} synced, ${summary.paused} paused, ${summary.errors} errors, ${summary.rate_limited ?? 0} rate limited${summary.aborted ? " (ABORTED)" : ""}, ${summary.rooms_pending_photos ?? 0} rooms pending photos`,
    );
    return summary;
  }

  /** Habitaciones nuevas sin fotos: las descarga el cron PHP provider_room_photos.php. */
  private async countPendingPhotos(summary: HotelSyncSummary): Promise<void> {
    if (!this.roomPhotos) {
      return;
    }
    try {
      const pending = await this.roomPhotos.countPendingRooms();
      summary.rooms_pending_photos = pending.rooms;
      if (pending.rooms > 0) {
        summary.changes.push(
          `${pending.rooms} habitaciones de ${pending.sites} fichas siguen sin fotos; el cron provider_room_photos.php las descargará.`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `Pending room photos count failed: ${errorMessage(error)}`,
      );
    }
  }

  private async syncOne(
    property: ProviderPropertyEntity,
    now: Date,
    summary: HotelSyncSummary,
  ): Promise<void> {
    const label = `Ficha ${property.site_id} (${property.provider} ${property.provider_hotel_id})`;
    let hotel: ProviderHotel;
    try {
      hotel = await this.registry
        .get(property.provider)
        .getHotel(property.provider_hotel_id);
    } catch (error) {
      if (!(error instanceof ProviderNotFoundError)) {
        throw error;
      }
      const patch: Partial<ProviderPropertyEntity> = { last_synced_at: now };
      if (property.status === PROVIDER_PROPERTY_STATUS.ACTIVE) {
        patch.status = PROVIDER_PROPERTY_STATUS.PAUSED;
        summary.paused += 1;
        summary.changes.push(
          `${label}: el proveedor ya no publica el hotel (404). Pausada.`,
        );
      }
      await this.propertyRepository.update(property.id, patch);
      return;
    }

    const patch: Partial<ProviderPropertyEntity> = {
      pets_snapshot: syncedPetsSnapshot(property.pets_snapshot, hotel),
      content_snapshot: syncedContentSnapshot(property.content_snapshot, hotel),
      last_synced_at: now,
    };
    const previousPets = (property.pets_snapshot ?? null) as {
      petsAllowed?: unknown;
    } | null;
    if (hotel.petsAllowed === false) {
      if (property.status === PROVIDER_PROPERTY_STATUS.ACTIVE) {
        patch.status = PROVIDER_PROPERTY_STATUS.PAUSED;
        summary.paused += 1;
        summary.changes.push(
          `${label} "${hotel.name}": ya no admite mascotas según el proveedor. Pausada.`,
        );
      }
    } else if (
      property.status === PROVIDER_PROPERTY_STATUS.PAUSED &&
      hotel.petsAllowed === true &&
      previousPets?.petsAllowed === false
    ) {
      // Never re-activated automatically: V4P decides.
      summary.changes.push(
        `${label} "${hotel.name}": vuelve a admitir mascotas; sigue pausada hasta que la revises.`,
      );
    }
    await this.propertyRepository.update(property.id, patch);
    summary.synced += 1;
    await this.syncRooms(property, hotel, now, summary, label);
  }

  /**
   * Habitaciones nuevas creadas con el texto original del proveedor: se
   * parafrasean en segundo plano (cola provider-content-rewrite).
   */
  private async requestRoomsRewrite(
    siteId: number,
    summary: HotelSyncSummary,
    label: string,
  ): Promise<void> {
    if (!this.rewrites) {
      return;
    }
    try {
      await this.rewrites.requestRewrite(siteId, "sync_rooms");
    } catch (error) {
      summary.changes.push(
        `${label}: no se pudo encolar el parafraseo de las habitaciones nuevas (${errorMessage(error)}).`,
      );
    }
  }

  /** New rooms inactive, missing rooms deactivated; price/edits untouched. */
  private async syncRooms(
    property: ProviderPropertyEntity,
    hotel: ProviderHotel,
    now: Date,
    summary: HotelSyncSummary,
    label: string,
  ): Promise<void> {
    if (!this.roomImport) {
      return;
    }
    try {
      const result = await this.roomImport.importForSite(property.site_id, {
        mode: ROOM_IMPORT_MODE.SYNC,
        hotel,
        now,
      });
      for (const change of result.changes) {
        summary.changes.push(`${label}: ${change}`);
      }
      if (result.created > 0) {
        await this.requestRoomsRewrite(property.site_id, summary, label);
      }
    } catch (error) {
      summary.changes.push(
        `${label}: no se pudieron sincronizar las habitaciones (${errorMessage(error)}).`,
      );
    }
  }
}
