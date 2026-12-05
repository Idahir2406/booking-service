import type {
  AdminReservationListDto,
  AdminReservationListItemDto,
  AdminReservationListQueryDto,
} from "../dto/admin-reservation-list.dto";

import { Injectable } from "@nestjs/common";

import { envs } from "../../shared/configs/envs";
import { MysqlService } from "../../shared/services/mysql.service";
import {
  type PaymentStatusValue,
  type ProviderStatusValue,
  type SourceValue,
  status_values,
  type StatusValue,
} from "../entities/reservation.entity";
import {
  buildReservationAdminListQuery,
  RESERVATION_ADMIN_LIST_LIMITS,
} from "../utils/reservation-admin-list.util";

/** Business day of "upcoming" (stays are in Spain). */
const LIST_TIMEZONE = "Europe/Madrid";

type Num = number | string | null | undefined;

interface ReservationAdminListRow {
  id: number | string;
  client_reference: string | null;
  site_id: number | string;
  site_name: string | null;
  site_alias: string | null;
  room_id: number | string;
  source: SourceValue;
  user_id: number | string;
  guest_name: string | null;
  guest_email: string | null;
  profile_name: string | null;
  profile_email: string | null;
  checkin: Date | string;
  checkout: Date | string;
  guests: Num;
  pets: Num;
  status: StatusValue;
  payment_status: PaymentStatusValue;
  provider_status: ProviderStatusValue | null;
  total_cents: Num;
  total: Num;
  currency: string | null;
  created_at: Date | string | null;
}

interface CountRow {
  total: Num;
}

interface StatusCountRow {
  status: string;
  total: Num;
}

function toInt(value: Num): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

/** DATE columns come back as Date (local midnight) or 'YYYY-MM-DD'. */
function toIsoDate(value: Date | string): string {
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

function toIsoDateTime(value: Date | string | null): string | null {
  if (value === null) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function totalCents(row: ReservationAdminListRow): number | null {
  if (row.total_cents !== null && row.total_cents !== undefined) {
    return toInt(row.total_cents);
  }
  if (row.total === null || row.total === undefined) {
    return null;
  }
  const amount = Number(row.total);
  return Number.isFinite(amount) ? Math.round(amount * 100) : null;
}

export function todayInTimezone(now: Date, timeZone = LIST_TIMEZONE): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Read-only list of every reservation of the portal (admino). */
@Injectable()
export class ReservationsAdminListService {
  constructor(private readonly mysqlService: MysqlService) {}

  async list(
    query: AdminReservationListQueryDto,
    now: Date = new Date(),
  ): Promise<AdminReservationListDto> {
    const limit = query.limit ?? RESERVATION_ADMIN_LIST_LIMITS.DEFAULT_LIMIT;
    const offset = query.offset ?? 0;
    const built = buildReservationAdminListQuery(
      {
        status: query.status,
        payment_status: query.payment_status,
        source: query.source,
        site_id: query.site_id,
        from: query.from,
        to: query.to,
        q: query.q,
        upcoming: query.upcoming,
        today: query.upcoming ? todayInTimezone(now) : undefined,
        limit,
        offset,
      },
      envs.DB_PREFIX,
    );
    const [rows, countRows, statusRows] = await Promise.all([
      this.mysqlService.query<ReservationAdminListRow>(
        built.listSql,
        built.listParams,
      ),
      this.mysqlService.query<CountRow>(built.countSql, built.countParams),
      this.mysqlService.query<StatusCountRow>(
        built.statusCountSql,
        built.statusCountParams,
      ),
    ]);
    const statusCounts = Object.fromEntries(
      status_values.map(status => [status, 0]),
    ) as Record<StatusValue, number>;
    for (const row of statusRows) {
      if ((status_values as readonly string[]).includes(row.status)) {
        statusCounts[row.status as StatusValue] = toInt(row.total);
      }
    }
    return {
      items: rows.map(row => this.toItem(row)),
      total: toInt(countRows[0]?.total),
      limit,
      offset,
      status_counts: statusCounts,
    };
  }

  private toItem(row: ReservationAdminListRow): AdminReservationListItemDto {
    return {
      id: toInt(row.id),
      client_reference: row.client_reference ?? null,
      site_id: toInt(row.site_id),
      site_name: row.site_name ?? null,
      site_alias: row.site_alias ?? null,
      room_id: toInt(row.room_id),
      source: row.source,
      user_id: toInt(row.user_id),
      guest_name: row.guest_name ?? null,
      guest_email: row.guest_email ?? null,
      profile_name: row.profile_name ?? null,
      profile_email: row.profile_email ?? null,
      checkin: toIsoDate(row.checkin),
      checkout: toIsoDate(row.checkout),
      guests: toInt(row.guests),
      pets: toInt(row.pets),
      status: row.status,
      payment_status: row.payment_status,
      provider_status: row.provider_status ?? null,
      total_cents: totalCents(row),
      currency: row.currency ?? "EUR",
      created_at: toIsoDateTime(row.created_at),
    };
  }
}
