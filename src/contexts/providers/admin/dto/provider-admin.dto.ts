import { Transform, Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from "class-validator";

import { PROVIDER_PROPERTY_STATUS } from "../../entities/provider-property.entity";
import {
  PHOTOS_STATE,
  type PhotosStateStatus,
} from "../domain/provider-async-status";

const HOTEL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const TRUE_QUERY = new Set(["1", "true", "yes", "on"]);
const FALSE_QUERY = new Set(["0", "false", "no", "off"]);

/**
 * Query-string boolean read from the RAW value (obj[key]): with
 * enableImplicitConversion "0"/"false" would otherwise become true.
 * Unknown words are left as-is so @IsBoolean rejects them.
 */
export function queryBoolean({
  obj,
  key,
  value,
}: {
  obj: Record<string, unknown>;
  key: string;
  value: unknown;
}): unknown {
  const raw = Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : value;
  if (typeof raw === "boolean") {
    return raw;
  }
  if (typeof raw === "string") {
    const word = raw.trim().toLowerCase();
    if (TRUE_QUERY.has(word)) {
      return true;
    }
    if (FALSE_QUERY.has(word)) {
      return false;
    }
  }
  return raw;
}

/** GET /v1/admin/providers/nuitee/hotels/search */
export class SearchProviderHotelsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  city?: string;

  /** Filtro por nombre del alojamiento (opcional, dentro de la ciudad o coordenadas). */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  hotel_name?: string;

  /** ISO 3166-1 alpha-2 (required by Nuitee unless lat/lng are sent). */
  @IsOptional()
  @Matches(/^[A-Za-z]{2}$/)
  country?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lat?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lng?: number;

  /** Meters (coordinates search). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(100)
  @Max(50_000)
  radius?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(100_000)
  offset?: number;

  /** Only pet-friendly hotels (pets facility filter). Default true. */
  @IsOptional()
  @Transform(queryBoolean)
  @IsBoolean()
  pets_only?: boolean = true;
}

/** POST /v1/admin/providers/nuitee/import (case A). */
export class ImportProviderHotelDto {
  @Matches(HOTEL_ID_PATTERN)
  hotel_id!: string;

  @IsInt()
  @Min(1)
  id_poblacion!: number;

  /** Optional: checked against the poblacion's province. */
  @IsOptional()
  @IsInt()
  @Min(1)
  id_provincia?: number;

  /** alias_l1 wanted (slugified; made unique). Default: hotel name. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  alias?: string;

  /** jsites1.tipsite CSV of v4p_jtipsite ids ("3" or "3,7"). */
  @IsOptional()
  @Matches(/^\d{1,6}(,\d{1,6}){0,9}$/)
  tipsite?: string;

  /** Import although pets are unknown / the policy is unreadable. */
  @IsOptional()
  @IsBoolean()
  force_pets_review?: boolean;

  /** Import although nearby sites look like the same hotel (case B). */
  @IsOptional()
  @IsBoolean()
  ignore_duplicates?: boolean;
}

/** POST /v1/admin/providers/nuitee/link (case B). */
export class LinkProviderHotelDto {
  @Matches(HOTEL_ID_PATTERN)
  hotel_id!: string;

  @IsInt()
  @Min(1)
  site_id!: number;

  /** Required when the site has future internal reservations. */
  @IsOptional()
  @IsBoolean()
  confirm?: boolean;

  @IsOptional()
  @IsBoolean()
  force_pets_review?: boolean;
}

export const ADMIN_TARGET_STATUS = [
  PROVIDER_PROPERTY_STATUS.ACTIVE,
  PROVIDER_PROPERTY_STATUS.PAUSED,
  PROVIDER_PROPERTY_STATUS.DELISTED,
] as const;

/** POST /v1/admin/providers/nuitee/sites/:siteId/status */
export class UpdateProviderStatusDto {
  @IsIn(ADMIN_TARGET_STATUS)
  status!: (typeof ADMIN_TARGET_STATUS)[number];

  /**
   * «He revisado el texto»: publica aunque la descripción siga siendo el
   * original de Nuitee (queda registrado en content_snapshot.v4p_text_reviewed).
   */
  @IsOptional()
  @IsBoolean()
  text_reviewed?: boolean;
}

/**
 * POST sites/:siteId/photos-status: estado de la descarga de fotos en
 * segundo plano (admOps_api.php tras responder, o el cron de respaldo).
 */
export class PhotosStatusDto {
  @IsIn(Object.values(PHOTOS_STATE))
  status!: PhotosStateStatus;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  imported?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  failed?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  rooms_imported?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5000)
  room_photos?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1000)
  rooms_failed?: number;

  /** Código corto (site_not_found, download_failed…), nunca texto libre. */
  @IsOptional()
  @Matches(/^[a-z_]{1,60}$/)
  error?: string | null;
}

/** PUT /v1/admin/providers/nuitee/sites/:siteId/pets */
export class UpdateProviderPetsDto {
  @IsBoolean()
  allowed!: boolean;

  @IsOptional()
  @IsBoolean()
  fee?: boolean | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  fee_amount_cents?: number | null;

  @IsOptional()
  @Matches(/^[A-Za-z]{3}$/)
  fee_currency?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  fee_basis?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  weight_limit?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  terms?: string | null;

  /** Text shown to travelers (plain text). */
  @IsString()
  @Length(0, 2000)
  text!: string;

  @IsBoolean()
  reviewed!: boolean;
}

/** POST /v1/admin/providers/nuitee/sites/:siteId/unlink */
export class UnlinkProviderSiteDto {
  /** Required when the site has future provider reservations. */
  @IsOptional()
  @IsBoolean()
  confirm?: boolean;
}

/** POST /v1/admin/providers/nuitee/sites/:siteId/delete */
export class DeleteProviderSiteDto {
  /** Must be true (the admin confirmed an irreversible action). */
  @IsBoolean()
  confirm!: boolean;

  /** Case A: delete even when a hotel user claimed the profile. */
  @IsOptional()
  @IsBoolean()
  confirm_claimed?: boolean;
}

/** POST /v1/admin/providers/nuitee/sites/:siteId/images-imported */
export class ImagesImportedDto {
  @IsInt()
  @Min(0)
  @Max(35)
  count!: number;

  /**
   * Case B append mode: file names web appended to the jsites2 slots
   * (content_snapshot.v4p_appended_images, removed on unlink).
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(35)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  @Matches(/^[A-Za-z0-9._-]+$/, { each: true })
  files?: string[];
}

/**
 * POST sites/:siteId/rooms/:roomId/images-imported: file names web saved in
 * images/jrooms/ (max 5 -> image1..image5, in order; "" clears a slot).
 */
export class RoomImagesImportedDto {
  @IsArray()
  @ArrayMaxSize(5)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  @Matches(/^[A-Za-z0-9._-]*$/, { each: true })
  files!: string[];
}

/** GET /v1/admin/providers/nuitee/sites */
export class ListProviderSitesQueryDto {
  @IsOptional()
  @IsIn(Object.values(PROVIDER_PROPERTY_STATUS))
  status?: string;
}
