import { Transform, Type } from "class-transformer";
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from "class-validator";

import {
  payment_status_values,
  type PaymentStatusValue,
  type ProviderStatusValue,
  source_values,
  type SourceValue,
  status_values,
  type StatusValue,
} from "../entities/reservation.entity";
import { RESERVATION_ADMIN_LIST_LIMITS } from "../utils/reservation-admin-list.util";

const ISO_DATE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

interface RawTransformParams {
  value: unknown;
  key: string;
  obj: Record<string, unknown>;
}

/**
 * The global ValidationPipe uses enableImplicitConversion, which runs BEFORE
 * @Transform ("" → 0, "false" → true): read the raw query value.
 */
const raw = ({ value, key, obj }: RawTransformParams): unknown =>
  Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : value;

const emptyToUndefined = (params: RawTransformParams): unknown =>
  raw(params) === "" ? undefined : params.value;

const trimString = ({ value }: { value: unknown }): unknown =>
  typeof value === "string" ? value.trim() : value;

const toBoolean = (params: RawTransformParams): unknown => {
  const value = raw(params);
  if (value === "" || value === undefined || value === null) {
    return undefined;
  }
  if (value === true || value === "true" || value === "1") {
    return true;
  }
  if (value === false || value === "false" || value === "0") {
    return false;
  }
  return value;
};

/** Query of `GET /v1/admin/reservations` (admino "Reservas del portal"). */
export class AdminReservationListQueryDto {
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsIn([...status_values])
  status?: StatusValue;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsIn([...payment_status_values])
  payment_status?: PaymentStatusValue;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsIn([...source_values])
  source?: SourceValue;

  @IsOptional()
  @Transform(emptyToUndefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  site_id?: number;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @Matches(ISO_DATE)
  from?: string;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @Matches(ISO_DATE)
  to?: string;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(RESERVATION_ADMIN_LIST_LIMITS.Q_MAX)
  q?: string;

  @IsOptional()
  @Transform(toBoolean)
  @IsBoolean()
  upcoming?: boolean;

  @IsOptional()
  @Transform(emptyToUndefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(RESERVATION_ADMIN_LIST_LIMITS.MAX_LIMIT)
  limit?: number;

  @IsOptional()
  @Transform(emptyToUndefined)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(RESERVATION_ADMIN_LIST_LIMITS.MAX_OFFSET)
  offset?: number;
}

export interface AdminReservationListItemDto {
  id: number;
  client_reference: string | null;
  site_id: number;
  site_name: string | null;
  site_alias: string | null;
  room_id: number;
  source: SourceValue;
  user_id: number;
  guest_name: string | null;
  guest_email: string | null;
  profile_name: string | null;
  profile_email: string | null;
  checkin: string;
  checkout: string;
  guests: number;
  pets: number;
  status: StatusValue;
  payment_status: PaymentStatusValue;
  provider_status: ProviderStatusValue | null;
  /** Integer cents (falls back to the decimal `total` of old rows). */
  total_cents: number | null;
  currency: string;
  created_at: string | null;
}

export interface AdminReservationListDto {
  items: AdminReservationListItemDto[];
  total: number;
  limit: number;
  offset: number;
  /** Per status, with every other filter applied. */
  status_counts: Record<StatusValue, number>;
}
