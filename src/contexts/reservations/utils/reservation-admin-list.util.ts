import type {
  PaymentStatusValue,
  SourceValue,
  StatusValue,
} from "../entities/reservation.entity";

export const RESERVATION_ADMIN_LIST_LIMITS = {
  DEFAULT_LIMIT: 25,
  MAX_LIMIT: 50,
  MAX_OFFSET: 100_000,
  Q_MAX: 100,
} as const;

/** Filters of `GET /v1/admin/reservations` (admino "Reservas del portal"). */
export interface ReservationAdminListFilters {
  status?: StatusValue;
  payment_status?: PaymentStatusValue;
  source?: SourceValue;
  site_id?: number;
  /** Check-in from (YYYY-MM-DD, inclusive). */
  from?: string;
  /** Check-in to (YYYY-MM-DD, inclusive). */
  to?: string;
  /** Reservation id (#12 / res-12), client_reference, guest/email or site name. */
  q?: string;
  /** Only stays that have not ended yet (checkout >= today). */
  upcoming?: boolean;
  /** Today (YYYY-MM-DD), required when `upcoming` is set. */
  today?: string;
  limit: number;
  offset: number;
}

export interface BuiltReservationAdminListQuery {
  listSql: string;
  listParams: unknown[];
  countSql: string;
  countParams: unknown[];
  statusCountSql: string;
  statusCountParams: unknown[];
}

const RESERVATION_REF = /^#?(?:res-?)?(\d{1,10})$/i;

function escapeLike(value: string): string {
  return value.replaceAll(/[\\%_]/g, match => `\\${match}`);
}

function buildWhere(
  filters: ReservationAdminListFilters,
  includeStatus: boolean,
): { sql: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  if (includeStatus && filters.status) {
    parts.push("r.status = ?");
    params.push(filters.status);
  }
  if (filters.payment_status) {
    parts.push("r.payment_status = ?");
    params.push(filters.payment_status);
  }
  if (filters.source) {
    parts.push("r.source = ?");
    params.push(filters.source);
  }
  if (filters.site_id !== undefined) {
    parts.push("r.site_id = ?");
    params.push(filters.site_id);
  }
  if (filters.from) {
    parts.push("r.checkin >= ?");
    params.push(filters.from);
  }
  if (filters.to) {
    parts.push("r.checkin <= ?");
    params.push(filters.to);
  }
  if (filters.upcoming && filters.today) {
    parts.push("r.checkout >= ?");
    params.push(filters.today);
  }
  const q = filters.q?.trim() ?? "";
  if (q !== "") {
    const ref = RESERVATION_REF.exec(q);
    const like = `%${escapeLike(q)}%`;
    if (ref) {
      parts.push("(r.id = ? OR r.client_reference = ?)");
      params.push(Number(ref[1]), q);
    } else if (q.includes("@")) {
      parts.push("(r.guest_email LIKE ? OR p.email LIKE ?)");
      params.push(like, like);
    } else {
      parts.push(
        "(r.client_reference = ? OR r.guest_name LIKE ? OR p.name LIKE ? OR s.name LIKE ?)",
      );
      params.push(q, like, like, like);
    }
  }
  return {
    sql: parts.length > 0 ? `WHERE ${parts.join(" AND ")}` : "",
    params,
  };
}

/**
 * Reservations list for V4P admins. `legacyPrefix` is envs.DB_PREFIX (config,
 * never user input): sites1 for the accommodation name, user_profiles for the
 * traveler account. Newest first.
 */
export function buildReservationAdminListQuery(
  filters: ReservationAdminListFilters,
  legacyPrefix: string,
): BuiltReservationAdminListQuery {
  const from = `FROM reservations r
    LEFT JOIN \`${legacyPrefix}sites1\` s ON s.id = r.site_id
    LEFT JOIN \`${legacyPrefix}user_profiles\` p ON p.id = r.user_id`;
  const where = buildWhere(filters, true);
  const whereNoStatus = buildWhere(filters, false);
  const listSql = `SELECT r.id, r.client_reference, r.site_id, s.name AS site_name,
      s.alias_l1 AS site_alias, r.room_id, r.source, r.user_id,
      r.guest_name, r.guest_email, p.name AS profile_name, p.email AS profile_email,
      r.checkin, r.checkout, r.guests, r.pets, r.status, r.payment_status,
      r.provider_status, r.total_cents, r.total, r.currency, r.created_at
    ${from}
    ${where.sql}
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT ? OFFSET ?`;
  return {
    listSql,
    listParams: [...where.params, filters.limit, filters.offset],
    countSql: `SELECT COUNT(*) AS total ${from} ${where.sql}`,
    countParams: [...where.params],
    statusCountSql: `SELECT r.status AS status, COUNT(*) AS total ${from} ${whereNoStatus.sql} GROUP BY r.status`,
    statusCountParams: [...whereNoStatus.params],
  };
}
