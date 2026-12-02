import type { ProviderHotel } from "../../providers/domain/provider.types";

import { Injectable, Logger, Optional } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository } from "typeorm";

import { readPetsSnapshot } from "../../providers/admin/domain/provider-import";
import { ProviderNotFoundError } from "../../providers/domain/provider.errors";
import { ROOM_IMPORT_MODE } from "../../providers/domain/provider-room-import";
import {
  PROVIDER_PROPERTY_STATUS,
  ProviderPropertyEntity,
} from "../../providers/entities/provider-property.entity";
import { AccommodationProviderRegistry } from "../../providers/services/accommodation-provider.registry";
import { ProviderRoomImportService } from "../../providers/services/provider-room-import.service";
import { ProviderNotifierService } from "./provider-notifier.service";

export interface HotelSyncSummary {
  synced: number;
  paused: number;
  errors: number;
  changes: string[];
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

  constructor(
    @InjectRepository(ProviderPropertyEntity)
    private readonly propertyRepository: Repository<ProviderPropertyEntity>,
    private readonly registry: AccommodationProviderRegistry,
    private readonly notifier: ProviderNotifierService,
    @Optional() private readonly roomImport?: ProviderRoomImportService,
  ) {}

  async run(now: Date = new Date()): Promise<HotelSyncSummary> {
    const summary: HotelSyncSummary = {
      synced: 0,
      paused: 0,
      errors: 0,
      changes: [],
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
    for (const property of properties) {
      try {
        await this.syncOne(property, now, summary);
      } catch (error) {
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
    await this.notifier.sendAdminDigest(
      "Sincronización semanal de hoteles de proveedor",
      summary.changes,
    );
    this.logger.log(
      `Provider hotel sync: ${summary.synced} synced, ${summary.paused} paused, ${summary.errors} errors`,
    );
    return summary;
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
    } catch (error) {
      summary.changes.push(
        `${label}: no se pudieron sincronizar las habitaciones (${errorMessage(error)}).`,
      );
    }
  }
}
