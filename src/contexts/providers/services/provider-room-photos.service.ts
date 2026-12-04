import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";

import {
  PROVIDER_PROPERTY_STATUS,
  ProviderPropertyEntity,
} from "../entities/provider-property.entity";

export interface ProviderSitePendingPhotos {
  site_id: number;
  /** Habitaciones con fotos del proveedor (photo_urls) y sin image1..5. */
  rooms_pending: number;
}

/** Fila cruda de la consulta (MySQL devuelve los COUNT como texto). */
interface PendingRow {
  site_id: number | string;
  rooms_pending: number | string;
}

/** Normaliza y ordena (más habitaciones pendientes primero, luego site_id). */
export function toPendingPhotoSites(
  rows: readonly PendingRow[],
): ProviderSitePendingPhotos[] {
  return rows
    .map(row => ({
      site_id: Number(row.site_id),
      rooms_pending: Number(row.rooms_pending),
    }))
    .filter(
      row =>
        Number.isInteger(row.site_id) &&
        row.site_id > 0 &&
        row.rooms_pending > 0,
    )
    .sort((a, b) => b.rooms_pending - a.rooms_pending || a.site_id - b.site_id);
}

/**
 * Habitaciones importadas del proveedor que aún no tienen fotos locales: la
 * sincronización semanal crea habitaciones nuevas sin fotos (las descarga
 * solo PHP). Lo usan el cron PHP web/cron/provider_room_photos.php (vía
 * GET /v1/admin/providers/nuitee/rooms/pending-photos) y el resumen semanal.
 */
@Injectable()
export class ProviderRoomPhotosService {
  constructor(
    @InjectRepository(ProviderPropertyEntity)
    private readonly propertyRepository: Repository<ProviderPropertyEntity>,
  ) {}

  async sitesWithPendingRoomPhotos(
    limit = 50,
  ): Promise<ProviderSitePendingPhotos[]> {
    const rows = await this.propertyRepository
      .createQueryBuilder("p")
      .innerJoin("rooms", "r", "r.site_id = p.site_id")
      .select("p.site_id", "site_id")
      .addSelect("COUNT(r.id)", "rooms_pending")
      .where("p.status IN (:...statuses)", {
        statuses: [
          PROVIDER_PROPERTY_STATUS.DRAFT,
          PROVIDER_PROPERTY_STATUS.ACTIVE,
          PROVIDER_PROPERTY_STATUS.PAUSED,
        ],
      })
      .andWhere("r.provider_room_id IS NOT NULL")
      .andWhere(
        "COALESCE(JSON_LENGTH(JSON_EXTRACT(r.provider_room_json, '$.photo_urls')), 0) > 0",
      )
      .andWhere(
        "COALESCE(r.image1, '') = '' AND COALESCE(r.image2, '') = '' AND COALESCE(r.image3, '') = '' AND COALESCE(r.image4, '') = '' AND COALESCE(r.image5, '') = ''",
      )
      .groupBy("p.site_id")
      .orderBy("rooms_pending", "DESC")
      .addOrderBy("p.site_id", "ASC")
      .limit(Math.max(1, Math.min(500, Math.trunc(limit))))
      .getRawMany<PendingRow>();
    return toPendingPhotoSites(rows);
  }

  /** Total de habitaciones pendientes (para el resumen semanal). */
  async countPendingRooms(): Promise<{ sites: number; rooms: number }> {
    const sites = await this.sitesWithPendingRoomPhotos(500);
    return {
      sites: sites.length,
      rooms: sites.reduce((total, site) => total + site.rooms_pending, 0),
    };
  }
}
