import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";

import { isPhotosStale, PHOTOS_STATE } from "../admin/domain/provider-async-status";

import {
  PROVIDER_PROPERTY_STATUS,
  ProviderPropertyEntity,
} from "../entities/provider-property.entity";

export interface ProviderSitePendingPhotos {
  site_id: number;
  /** Habitaciones con fotos del proveedor (photo_urls) y sin image1..5. */
  rooms_pending: number;
}

export interface ProviderSiteStalePhotos {
  site_id: number;
  /** pending | running (colgado). */
  photos_status: string;
  updated_at: string;
}

/** Filas crudas (site_id, status, updated_at de v4p_photos) → colgadas, las más viejas primero. Pura. */
export function toStalePhotoSites(
  rows: readonly {
    site_id: number | string;
    photos_status: string | null;
    updated_at: string | null;
  }[],
  now: Date,
): ProviderSiteStalePhotos[] {
  const out: ProviderSiteStalePhotos[] = [];
  for (const row of rows) {
    const siteId = Number(row.site_id);
    const status = row.photos_status;
    if (
      !Number.isInteger(siteId) ||
      siteId <= 0 ||
      (status !== PHOTOS_STATE.PENDING && status !== PHOTOS_STATE.RUNNING)
    ) {
      continue;
    }
    const updatedAt = row.updated_at ?? "";
    if (isPhotosStale({ status, updated_at: updatedAt }, now)) {
      out.push({ site_id: siteId, photos_status: status, updated_at: updatedAt });
    }
  }
  return out.sort((a, b) => a.updated_at.localeCompare(b.updated_at));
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

  /**
   * Fichas cuya descarga de fotos (content_snapshot.v4p_photos) quedó en
   * pending > 2 min o running > 15 min (PHP murió tras responder, o el
   * servidor no admite terminar la respuesta antes): las retoma el cron.
   */
  async sitesWithStalePhotos(
    limit = 20,
    now: Date = new Date(),
  ): Promise<ProviderSiteStalePhotos[]> {
    // Solo los campos de v4p_photos (el snapshot completo pesa mucho).
    const rows = await this.propertyRepository
      .createQueryBuilder("p")
      .select("p.site_id", "site_id")
      .addSelect(
        "JSON_UNQUOTE(JSON_EXTRACT(p.content_snapshot, '$.v4p_photos.status'))",
        "photos_status",
      )
      .addSelect(
        "JSON_UNQUOTE(JSON_EXTRACT(p.content_snapshot, '$.v4p_photos.updated_at'))",
        "updated_at",
      )
      .where("p.status IN (:...statuses)", {
        statuses: [
          PROVIDER_PROPERTY_STATUS.DRAFT,
          PROVIDER_PROPERTY_STATUS.ACTIVE,
          PROVIDER_PROPERTY_STATUS.PAUSED,
        ],
      })
      .andWhere(
        "JSON_UNQUOTE(JSON_EXTRACT(p.content_snapshot, '$.v4p_photos.status')) IN ('pending', 'running')",
      )
      .limit(500)
      .getRawMany<{
        site_id: number | string;
        photos_status: string | null;
        updated_at: string | null;
      }>();
    return toStalePhotoSites(rows, now).slice(
      0,
      Math.max(1, Math.min(500, Math.trunc(limit))),
    );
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
