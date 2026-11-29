import type { SnapshotDog } from "../../payments/domain/reservation-snapshot";

import { addDays, isIsoDay, toIsoDay } from "../../ical/domain/ical-dates";
import { computePlatformFee } from "../../payments/domain/commission";
import {
  calcNightsUtc,
  getNightDatesUtc,
  isReservationBlockingInventory,
} from "./reservation-policy.util";

/**
 * Host "Resumen" + "Estadísticas" tabs (2026-11-27), booking and provider
 * (claimed Nuitee hotel) sites. Pure: HostDashboardService loads the rows and
 * these builders shape them. Rules:
 * - Reservation nights are [checkin, checkout): checkout is exclusive.
 * - "Esta semana" = today + the next 6 days (7 days, local Europe/Madrid).
 * - Month: reservations = check-in inside the month; nights / occupancy =
 *   nights falling inside the month (a stay across months counts in both).
 * - Occupancy = nights sold / (active rooms × days of the month), capped at
 *   100 %. Provider sites: only v4p reservations (Nuitee sells elsewhere too),
 *   so the scope is labelled "v4p_only".
 * - Provider sites never get money / payout data (v4p is merchant of record,
 *   there is no host payout).
 */

export const DASHBOARD_HOST_KIND = {
  BOOKING: "booking",
  PROVIDER: "provider",
} as const;

export type DashboardHostKind =
  (typeof DASHBOARD_HOST_KIND)[keyof typeof DASHBOARD_HOST_KIND];

/** Host panel tabs (web/php/usprofile_body.php) + the wizard page. */
export const DASHBOARD_TARGET = {
  RESERVATIONS: "tab8",
  INCIDENTS: "tabinc",
  CALENDAR: "tabcal",
  LISTING: "tabf",
  /** Host "Reseñas" tab (2026-11-27). */
  REVIEWS: "tabresenas",
  WIZARD: "wizard",
} as const;

export type DashboardTarget =
  (typeof DASHBOARD_TARGET)[keyof typeof DASHBOARD_TARGET];

export const DASHBOARD_LEVEL = {
  WARNING: "warning",
  INFO: "info",
  OK: "ok",
} as const;

export type DashboardLevel =
  (typeof DASHBOARD_LEVEL)[keyof typeof DASHBOARD_LEVEL];

export const DASHBOARD_ALERT = {
  ICAL_FEED_ERROR: "ical_feed_error",
  ICAL_CONFLICT: "ical_conflict",
  STRIPE_MISSING: "stripe_missing",
  STRIPE_INCOMPLETE: "stripe_incomplete",
  STRIPE_UNKNOWN: "stripe_unknown",
  LISTING_INCOMPLETE: "listing_incomplete",
  LISTING_IN_REVIEW: "listing_in_review",
  LISTING_REJECTED: "listing_rejected",
  LISTING_PUBLISHED: "listing_published",
  DOG_POLICY_UNCONFIRMED: "dog_policy_unconfirmed",
  DOG_POLICY_REVIEW_PENDING: "dog_policy_review_pending",
} as const;

export type DashboardAlertCode =
  (typeof DASHBOARD_ALERT)[keyof typeof DASHBOARD_ALERT];

export const DASHBOARD_PENDING = {
  OPEN_INCIDENTS: "open_incidents",
  NO_SHOW_REPORTABLE: "no_show_reportable",
  PAYOUTS_BLOCKED: "payouts_blocked",
  CANNOT_HOST_IN_REVIEW: "cannot_host_in_review",
  /** Published reviews without a host reply (booking and provider). */
  REVIEWS_UNANSWERED: "reviews_unanswered",
} as const;

export type DashboardPendingCode =
  (typeof DASHBOARD_PENDING)[keyof typeof DASHBOARD_PENDING];

export const LISTING_STATUS = {
  INCOMPLETE: "incomplete",
  IN_REVIEW: "in_review",
  REJECTED: "rejected",
  PUBLISHED: "published",
} as const;

export type ListingStatus =
  (typeof LISTING_STATUS)[keyof typeof LISTING_STATUS];

export const OCCUPANCY_SCOPE = {
  ALL: "all",
  V4P_ONLY: "v4p_only",
} as const;

export type OccupancyScope =
  (typeof OCCUPANCY_SCOPE)[keyof typeof OCCUPANCY_SCOPE];

export const DASHBOARD_ERROR = {
  INVALID_MONTH: "dashboard_month_invalid",
  INVALID_MONTHS: "stats_months_invalid",
} as const;

/** Days of "Esta semana" (today included). */
export const DASHBOARD_WEEK_DAYS = 7;
/** Days back loaded for "No se presentó" (reportable from check-in on). */
export const DASHBOARD_RECENT_DAYS = 30;
/** Max rows per list of the week (totals are always exact). */
export const DASHBOARD_LIST_LIMIT = 20;
export const STATS_DEFAULT_MONTHS = 12;
export const STATS_MAX_MONTHS = 12;
export const DEFAULT_DASHBOARD_TIMEZONE = "Europe/Madrid";

const PROVIDER_SOURCE = "nuitee";
/** Sizes of a dog without a frozen size (old / typed-in dogs). */
export const DOG_SIZE_UNKNOWN = "Sin tamaño";

// ---------------------------------------------------------------- inputs

export interface DashboardReservationInput {
  id: number;
  room_id: number;
  room_name?: string | null;
  checkin: string | Date;
  checkout: string | Date;
  status: string;
  payment_status: string;
  source: string;
  guest_name?: string | null;
  guests?: number | null;
  pets?: number | null;
  payout_status?: string | null;
  total?: number | string | null;
  total_cents?: number | null;
  amount_refunded?: number | string | null;
  commission_rate?: number | string | null;
  commission_cents?: number | null;
  currency?: string | null;
  can_report_no_show?: boolean;
  cannot_host_pending?: boolean;
}

export interface DashboardRoomInput {
  id: number;
  is_active?: boolean | null;
}

export interface DashboardIcalInput {
  feeds_in_error: number;
  /** Reservations (not cancelled, checkout >= today) with an iCal overlap. */
  upcoming_conflicts: number;
}

export interface DashboardStripeInput {
  has_account: boolean;
  can_use_reservations: boolean;
}

export interface DashboardListingInput {
  /** Booking: site_settings.wizard_completed_at set. */
  wizard_completed: boolean;
  /** v4p_jsites1.active = 'S' (set by V4P). */
  site_active: boolean;
  /** site_settings.wizard_step (provider: >= 4 = dog policy confirmed). */
  wizard_step: number;
  /** Provider: latest provider_host_invitations.status. */
  claim_status: string | null;
  claim_reject_reason: string | null;
  /** Provider: provider_properties.status (active = published). */
  property_status: string | null;
  /** Provider: post-publish dog policy change waiting for V4P. */
  pets_changes_pending: boolean;
}

export interface DashboardIncidentCounts {
  open_count: number;
  cannot_host_open: number;
}

export interface HostDashboardBuildInput {
  site_id: number;
  host_kind: DashboardHostKind;
  /** Local day (YYYY-MM-DD) in the dashboard timezone. */
  today: string;
  /** YYYY-MM shown in "Este mes". */
  month: string;
  rooms: DashboardRoomInput[];
  /** Blocking reservations overlapping [today - RECENT_DAYS, today + WEEK_DAYS]. */
  window_reservations: DashboardReservationInput[];
  /** Blocking reservations overlapping the month. */
  month_reservations: DashboardReservationInput[];
  /** reservation_id -> frozen dogs of the latest snapshot (absent = unknown). */
  dogs_by_reservation: ReadonlyMap<number, readonly SnapshotDog[]>;
  incidents: DashboardIncidentCounts;
  /** Booking only (count of payout_status = blocked, not cancelled). */
  payouts_blocked: number;
  /** Booking only; null = could not be read. */
  ical: DashboardIcalInput | null;
  /** Booking only; null = could not be read (Stripe down / no host user). */
  stripe: DashboardStripeInput | null;
  listing: DashboardListingInput;
  /** envs.COMMISSION_PERCENTAGE for legacy rows without frozen commission. */
  fallback_commission_rate: number;
  /** site_review_stats + unanswered count; null/absent = unreadable. */
  reviews?: DashboardReviewsInput | null;
}

export interface DashboardReviewsInput {
  count: number;
  /** Average overall rating (1-5, 2 decimals); null without reviews. */
  average: number | null;
  /** Published reviews without a host reply. */
  unanswered: number;
}

// ---------------------------------------------------------------- outputs

export interface DashboardDogSize {
  name: string;
  count: number;
}

export interface DashboardDogs {
  count: number;
  sizes: DashboardDogSize[];
  /** true = from the frozen snapshot; false = only the declared `pets`. */
  detailed: boolean;
}

export interface DashboardStayItem {
  id: number;
  code: string;
  checkin: string;
  checkout: string;
  nights: number;
  room_name: string | null;
  guest_name: string | null;
  guests: number;
  source: string;
  dogs: DashboardDogs;
  is_today: boolean;
}

export interface DashboardStayList {
  total: number;
  items: DashboardStayItem[];
}

export interface DashboardWeek {
  from: string;
  to: string;
  arrivals: DashboardStayList;
  departures: DashboardStayList;
  in_house: DashboardStayList;
  /** Dogs of the arrivals of the week. */
  dogs_arriving: DashboardDogs;
}

export interface DashboardPayoutBucket {
  count: number;
  host_net_cents: number;
}

export interface DashboardPayouts {
  /** payout_status null: stay not finalized yet. */
  pending: DashboardPayoutBucket;
  held: DashboardPayoutBucket;
  released: DashboardPayoutBucket;
  blocked: DashboardPayoutBucket;
}

export interface DashboardMoney {
  currency: string;
  /** Charged to travelers minus refunds (reservations with check-in in the month). */
  gross_cents: number;
  /** gross - V4P commission (frozen at booking). */
  host_net_cents: number;
  payouts: DashboardPayouts;
}

export interface DashboardMonth {
  month: string;
  from: string;
  to: string;
  days: number;
  /** Reservations with check-in inside the month. */
  reservations: number;
  /** Nights inside the month (any reservation overlapping it). */
  nights_sold: number;
  active_rooms: number;
  /** null when the site has no active room. */
  occupancy_pct: number | null;
  occupancy_scope: OccupancyScope;
  /** Provider sites: always null. */
  money: DashboardMoney | null;
}

export interface DashboardPendingItem {
  code: DashboardPendingCode;
  count: number;
  target: DashboardTarget;
}

export interface DashboardAlert {
  code: DashboardAlertCode;
  level: DashboardLevel;
  count: number | null;
  target: DashboardTarget;
  /** listing_rejected: V4P reason. */
  detail: string | null;
}

export interface DashboardListing {
  status: ListingStatus;
  reject_reason: string | null;
}

export interface HostDashboard {
  site_id: number;
  host_kind: DashboardHostKind;
  today: string;
  week: DashboardWeek;
  month: DashboardMonth;
  pending: DashboardPendingItem[];
  alerts: DashboardAlert[];
  listing: DashboardListing;
  /** Reviews block of the Resumen (null = unreadable / before migration). */
  reviews: DashboardReviewsInput | null;
}

// ---------------------------------------------------------------- dates

export interface MonthRange {
  month: string;
  from: string;
  to: string;
  days: number;
}

export type MonthParseResult =
  | { ok: true; range: MonthRange }
  | { ok: false; error: string };

const MONTH_RE = /^(\d{4})-(\d{2})$/;

/** Local day (YYYY-MM-DD) of `now` in `timeZone` (falls back to UTC). */
export function localIsoDay(
  now: Date,
  timeZone: string = DEFAULT_DASHBOARD_TIMEZONE,
): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const pick = (type: string): string =>
      parts.find(part => part.type === type)?.value ?? "";
    const day = `${pick("year")}-${pick("month")}-${pick("day")}`;
    if (isIsoDay(day)) {
      return day;
    }
  } catch {
    // Unknown timezone: UTC below.
  }
  return now.toISOString().slice(0, 10);
}

export function monthOf(day: string): string {
  return day.slice(0, 7);
}

/** First / last day of a YYYY-MM month (UTC math). */
export function monthRange(month: string): MonthRange {
  const from = `${month}-01`;
  const next = new Date(`${from}T00:00:00Z`);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const to = addDays(next.toISOString().slice(0, 10), -1);
  return { month, from, to, days: Number(to.slice(8, 10)) };
}

/** `month` query: absent → current month; otherwise YYYY-MM, 2000..2100. */
export function parseDashboardMonth(
  value: unknown,
  today: string,
): MonthParseResult {
  if (value === undefined || value === null || value === "") {
    return { ok: true, range: monthRange(monthOf(today)) };
  }
  const match = typeof value === "string" ? MONTH_RE.exec(value) : null;
  if (!match) {
    return { ok: false, error: DASHBOARD_ERROR.INVALID_MONTH };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12) {
    return { ok: false, error: DASHBOARD_ERROR.INVALID_MONTH };
  }
  return { ok: true, range: monthRange(value as string) };
}

/** Last `count` months ending with `lastMonth`, oldest first. */
export function lastMonths(lastMonth: string, count: number): string[] {
  const months: string[] = [];
  const cursor = new Date(`${lastMonth}-01T00:00:00Z`);
  for (let i = 0; i < count; i += 1) {
    months.unshift(cursor.toISOString().slice(0, 7));
    cursor.setUTCMonth(cursor.getUTCMonth() - 1);
  }
  return months;
}

/** `months` query of the stats endpoint: 1..STATS_MAX_MONTHS, default 12. */
export function parseStatsMonths(
  value: unknown,
): { ok: true; months: number } | { ok: false; error: string } {
  if (value === undefined || value === null || value === "") {
    return { ok: true, months: STATS_DEFAULT_MONTHS };
  }
  const text = typeof value === "number" ? String(value) : value;
  if (typeof text !== "string" || !/^\d{1,2}$/.test(text)) {
    return { ok: false, error: DASHBOARD_ERROR.INVALID_MONTHS };
  }
  const months = Number(text);
  if (months < 1 || months > STATS_MAX_MONTHS) {
    return { ok: false, error: DASHBOARD_ERROR.INVALID_MONTHS };
  }
  return { ok: true, months };
}

// ---------------------------------------------------------------- helpers

function toNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function toCents(value: unknown): number {
  return Math.round(toNumber(value) * 100);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function nonEmpty(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = String(value).trim();
  return trimmed === "" ? null : trimmed;
}

function dedupeById<T extends { id: number }>(rows: readonly T[]): T[] {
  const seen = new Map<number, T>();
  for (const row of rows) {
    if (!seen.has(row.id)) {
      seen.set(row.id, row);
    }
  }
  return [...seen.values()];
}

/** Dogs of one reservation: snapshot sizes when frozen, else declared `pets`. */
export function summarizeDogs(
  pets: number | null | undefined,
  dogs: readonly SnapshotDog[] | undefined,
): DashboardDogs {
  if (dogs && dogs.length > 0) {
    const sizes = new Map<string, DashboardDogSize & { rank: number }>();
    for (const dog of dogs) {
      const name = nonEmpty(dog.size?.name ?? null) ?? DOG_SIZE_UNKNOWN;
      const rank = dog.size?.rank ?? Number.MAX_SAFE_INTEGER;
      const bucket = sizes.get(name);
      if (bucket) {
        bucket.count += 1;
      } else {
        sizes.set(name, { name, count: 1, rank });
      }
    }
    return {
      count: dogs.length,
      sizes: [...sizes.values()]
        .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))
        .map(({ name, count }) => ({ name, count })),
      detailed: true,
    };
  }
  return {
    count: Math.max(0, Math.trunc(toNumber(pets))),
    sizes: [],
    detailed: false,
  };
}

function mergeDogs(list: readonly DashboardDogs[]): DashboardDogs {
  const sizes = new Map<string, number>();
  const order: string[] = [];
  let count = 0;
  let detailed = list.length > 0;
  for (const dogs of list) {
    count += dogs.count;
    if (!dogs.detailed && dogs.count > 0) {
      detailed = false;
    }
    for (const size of dogs.sizes) {
      if (!sizes.has(size.name)) {
        order.push(size.name);
      }
      sizes.set(size.name, (sizes.get(size.name) ?? 0) + size.count);
    }
  }
  return {
    count,
    sizes: order.map(name => ({ name, count: sizes.get(name) ?? 0 })),
    detailed,
  };
}

function stayItem(
  row: DashboardReservationInput,
  today: string,
  dayOf: "checkin" | "checkout" | null,
  dogsByReservation: ReadonlyMap<number, readonly SnapshotDog[]>,
): DashboardStayItem {
  const checkin = toIsoDay(row.checkin);
  const checkout = toIsoDay(row.checkout);
  return {
    id: row.id,
    code: `RES-${row.id}`,
    checkin,
    checkout,
    nights: Math.max(0, calcNightsUtc(checkin, checkout)),
    room_name: nonEmpty(row.room_name),
    guest_name: nonEmpty(row.guest_name),
    guests: Math.max(0, Math.trunc(toNumber(row.guests))),
    source: row.source,
    dogs: summarizeDogs(row.pets, dogsByReservation.get(row.id)),
    is_today:
      dayOf === "checkin"
        ? checkin === today
        : dayOf === "checkout"
          ? checkout === today
          : false,
  };
}

function stayList(items: DashboardStayItem[]): DashboardStayList {
  return {
    total: items.length,
    items: items.slice(0, DASHBOARD_LIST_LIMIT),
  };
}

function activeRows(
  rows: readonly DashboardReservationInput[],
): DashboardReservationInput[] {
  return dedupeById(rows).filter(row => isReservationBlockingInventory(row));
}

// ---------------------------------------------------------------- week

export function buildWeek(
  rows: readonly DashboardReservationInput[],
  today: string,
  dogsByReservation: ReadonlyMap<number, readonly SnapshotDog[]>,
): DashboardWeek {
  const last = addDays(today, DASHBOARD_WEEK_DAYS - 1);
  const active = activeRows(rows);
  const inWeek = (day: string): boolean => day >= today && day <= last;

  const arrivals = active
    .filter(row => inWeek(toIsoDay(row.checkin)))
    .map(row => stayItem(row, today, "checkin", dogsByReservation))
    .sort((a, b) => a.checkin.localeCompare(b.checkin) || a.id - b.id);
  const departures = active
    .filter(row => inWeek(toIsoDay(row.checkout)))
    .map(row => stayItem(row, today, "checkout", dogsByReservation))
    .sort((a, b) => a.checkout.localeCompare(b.checkout) || a.id - b.id);
  // Checkout is exclusive: a guest leaving today no longer sleeps here.
  const inHouse = active
    .filter(
      row => toIsoDay(row.checkin) <= today && toIsoDay(row.checkout) > today,
    )
    .map(row => stayItem(row, today, null, dogsByReservation))
    .sort((a, b) => a.checkout.localeCompare(b.checkout) || a.id - b.id);

  return {
    from: today,
    to: last,
    arrivals: stayList(arrivals),
    departures: stayList(departures),
    in_house: stayList(inHouse),
    dogs_arriving: mergeDogs(arrivals.map(item => item.dogs)),
  };
}

// ---------------------------------------------------------------- month

function emptyBucket(): DashboardPayoutBucket {
  return { count: 0, host_net_cents: 0 };
}

/** Gross retained and host net of one reservation (frozen commission). */
export function reservationHostAmounts(
  row: DashboardReservationInput,
  fallbackRate: number,
): { gross_cents: number; host_net_cents: number } {
  const totalCents =
    row.total_cents !== null && row.total_cents !== undefined
      ? Math.trunc(toNumber(row.total_cents))
      : toCents(row.total);
  const refundedCents = toCents(row.amount_refunded);
  const fee = computePlatformFee({
    commissionRate:
      row.commission_rate === null || row.commission_rate === undefined
        ? null
        : toNumber(row.commission_rate),
    commissionCents:
      row.commission_cents === null || row.commission_cents === undefined
        ? null
        : Math.trunc(toNumber(row.commission_cents)),
    totalCents,
    refundedCents,
    fallbackRate,
  });
  return {
    gross_cents: Math.max(0, totalCents - refundedCents),
    host_net_cents: fee.hostAmountCents,
  };
}

export function buildMonth(
  rows: readonly DashboardReservationInput[],
  range: MonthRange,
  rooms: readonly DashboardRoomInput[],
  hostKind: DashboardHostKind,
  fallbackRate: number,
): DashboardMonth {
  const active = activeRows(rows);
  const monthEndExclusive = addDays(range.to, 1);
  let nightsSold = 0;
  for (const row of active) {
    const checkin = toIsoDay(row.checkin);
    const checkout = toIsoDay(row.checkout);
    const start = checkin > range.from ? checkin : range.from;
    const end = checkout < monthEndExclusive ? checkout : monthEndExclusive;
    if (start < end) {
      nightsSold += getNightDatesUtc(start, end).length;
    }
  }
  const arrivals = active.filter(row => {
    const checkin = toIsoDay(row.checkin);
    return checkin >= range.from && checkin <= range.to;
  });
  const activeRooms = rooms.filter(room => room.is_active !== false).length;
  const capacity = activeRooms * range.days;
  const occupancy =
    capacity > 0 ? round1(Math.min(100, (nightsSold / capacity) * 100)) : null;

  let money: DashboardMoney | null = null;
  if (hostKind === DASHBOARD_HOST_KIND.BOOKING) {
    const payouts: DashboardPayouts = {
      pending: emptyBucket(),
      held: emptyBucket(),
      released: emptyBucket(),
      blocked: emptyBucket(),
    };
    let gross = 0;
    let net = 0;
    for (const row of arrivals) {
      if (row.source === PROVIDER_SOURCE) {
        continue;
      }
      const amounts = reservationHostAmounts(row, fallbackRate);
      gross += amounts.gross_cents;
      net += amounts.host_net_cents;
      const key =
        row.payout_status === "held" ||
        row.payout_status === "released" ||
        row.payout_status === "blocked"
          ? row.payout_status
          : "pending";
      payouts[key].count += 1;
      payouts[key].host_net_cents += amounts.host_net_cents;
    }
    const currency =
      nonEmpty(arrivals.find(row => nonEmpty(row.currency))?.currency) ??
      "EUR";
    money = {
      currency: currency.toUpperCase(),
      gross_cents: gross,
      host_net_cents: net,
      payouts,
    };
  }

  return {
    month: range.month,
    from: range.from,
    to: range.to,
    days: range.days,
    reservations: arrivals.length,
    nights_sold: nightsSold,
    active_rooms: activeRooms,
    occupancy_pct: occupancy,
    occupancy_scope:
      hostKind === DASHBOARD_HOST_KIND.PROVIDER
        ? OCCUPANCY_SCOPE.V4P_ONLY
        : OCCUPANCY_SCOPE.ALL,
    money,
  };
}

// ---------------------------------------------------------------- listing / alerts

export function listingStatus(
  hostKind: DashboardHostKind,
  listing: DashboardListingInput,
): DashboardListing {
  if (hostKind === DASHBOARD_HOST_KIND.PROVIDER) {
    if (listing.property_status === "active") {
      return { status: LISTING_STATUS.PUBLISHED, reject_reason: null };
    }
    if (listing.claim_status === "submitted") {
      return { status: LISTING_STATUS.IN_REVIEW, reject_reason: null };
    }
    const reason = nonEmpty(listing.claim_reject_reason);
    if (listing.claim_status === "claimed" && reason !== null) {
      return { status: LISTING_STATUS.REJECTED, reject_reason: reason };
    }
    return { status: LISTING_STATUS.INCOMPLETE, reject_reason: null };
  }
  if (listing.site_active) {
    return { status: LISTING_STATUS.PUBLISHED, reject_reason: null };
  }
  if (listing.wizard_completed) {
    return { status: LISTING_STATUS.IN_REVIEW, reject_reason: null };
  }
  return { status: LISTING_STATUS.INCOMPLETE, reject_reason: null };
}

const LISTING_ALERT: Record<ListingStatus, DashboardAlertCode> = {
  [LISTING_STATUS.INCOMPLETE]: DASHBOARD_ALERT.LISTING_INCOMPLETE,
  [LISTING_STATUS.IN_REVIEW]: DASHBOARD_ALERT.LISTING_IN_REVIEW,
  [LISTING_STATUS.REJECTED]: DASHBOARD_ALERT.LISTING_REJECTED,
  [LISTING_STATUS.PUBLISHED]: DASHBOARD_ALERT.LISTING_PUBLISHED,
};

const LISTING_LEVEL: Record<ListingStatus, DashboardLevel> = {
  [LISTING_STATUS.INCOMPLETE]: DASHBOARD_LEVEL.WARNING,
  [LISTING_STATUS.IN_REVIEW]: DASHBOARD_LEVEL.INFO,
  [LISTING_STATUS.REJECTED]: DASHBOARD_LEVEL.WARNING,
  [LISTING_STATUS.PUBLISHED]: DASHBOARD_LEVEL.OK,
};

function alert(
  code: DashboardAlertCode,
  level: DashboardLevel,
  target: DashboardTarget,
  count: number | null = null,
  detail: string | null = null,
): DashboardAlert {
  return { code, level, count, target, detail };
}

/** Warnings first, then info, then the "published" OK line. */
export function buildAlerts(input: {
  host_kind: DashboardHostKind;
  ical: DashboardIcalInput | null;
  stripe: DashboardStripeInput | null;
  listing: DashboardListingInput;
}): DashboardAlert[] {
  const alerts: DashboardAlert[] = [];
  const booking = input.host_kind === DASHBOARD_HOST_KIND.BOOKING;

  if (booking) {
    if (input.ical && input.ical.feeds_in_error > 0) {
      alerts.push(
        alert(
          DASHBOARD_ALERT.ICAL_FEED_ERROR,
          DASHBOARD_LEVEL.WARNING,
          DASHBOARD_TARGET.CALENDAR,
          input.ical.feeds_in_error,
        ),
      );
    }
    if (input.ical && input.ical.upcoming_conflicts > 0) {
      alerts.push(
        alert(
          DASHBOARD_ALERT.ICAL_CONFLICT,
          DASHBOARD_LEVEL.WARNING,
          DASHBOARD_TARGET.CALENDAR,
          input.ical.upcoming_conflicts,
        ),
      );
    }
    if (input.stripe === null) {
      alerts.push(
        alert(
          DASHBOARD_ALERT.STRIPE_UNKNOWN,
          DASHBOARD_LEVEL.INFO,
          DASHBOARD_TARGET.RESERVATIONS,
        ),
      );
    } else if (!input.stripe.has_account) {
      alerts.push(
        alert(
          DASHBOARD_ALERT.STRIPE_MISSING,
          DASHBOARD_LEVEL.WARNING,
          DASHBOARD_TARGET.RESERVATIONS,
        ),
      );
    } else if (!input.stripe.can_use_reservations) {
      alerts.push(
        alert(
          DASHBOARD_ALERT.STRIPE_INCOMPLETE,
          DASHBOARD_LEVEL.WARNING,
          DASHBOARD_TARGET.RESERVATIONS,
        ),
      );
    }
  } else {
    // Provider: wizard step 3 (per-room dog policy) confirmed = wizard_step >= 4.
    if (input.listing.wizard_step < 4) {
      alerts.push(
        alert(
          DASHBOARD_ALERT.DOG_POLICY_UNCONFIRMED,
          DASHBOARD_LEVEL.WARNING,
          DASHBOARD_TARGET.LISTING,
        ),
      );
    } else if (input.listing.pets_changes_pending) {
      alerts.push(
        alert(
          DASHBOARD_ALERT.DOG_POLICY_REVIEW_PENDING,
          DASHBOARD_LEVEL.INFO,
          DASHBOARD_TARGET.LISTING,
        ),
      );
    }
  }

  const listing = listingStatus(input.host_kind, input.listing);
  alerts.push(
    alert(
      LISTING_ALERT[listing.status],
      LISTING_LEVEL[listing.status],
      booking ? DASHBOARD_TARGET.WIZARD : DASHBOARD_TARGET.LISTING,
      null,
      listing.reject_reason,
    ),
  );

  const weight: Record<DashboardLevel, number> = {
    [DASHBOARD_LEVEL.WARNING]: 0,
    [DASHBOARD_LEVEL.INFO]: 1,
    [DASHBOARD_LEVEL.OK]: 2,
  };
  return alerts
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        weight[a.item.level] - weight[b.item.level] || a.index - b.index,
    )
    .map(entry => entry.item);
}

export function buildPending(input: {
  host_kind: DashboardHostKind;
  window_reservations: readonly DashboardReservationInput[];
  incidents: DashboardIncidentCounts;
  payouts_blocked: number;
  reviews?: DashboardReviewsInput | null;
}): DashboardPendingItem[] {
  const noShows = activeRows(input.window_reservations).filter(
    row => row.can_report_no_show === true,
  ).length;
  const items: DashboardPendingItem[] = [
    {
      code: DASHBOARD_PENDING.OPEN_INCIDENTS,
      count: Math.max(0, input.incidents.open_count),
      target: DASHBOARD_TARGET.INCIDENTS,
    },
    {
      code: DASHBOARD_PENDING.NO_SHOW_REPORTABLE,
      count: noShows,
      target: DASHBOARD_TARGET.RESERVATIONS,
    },
  ];
  if (input.host_kind === DASHBOARD_HOST_KIND.BOOKING) {
    items.push(
      {
        code: DASHBOARD_PENDING.PAYOUTS_BLOCKED,
        count: Math.max(0, input.payouts_blocked),
        target: DASHBOARD_TARGET.RESERVATIONS,
      },
      {
        code: DASHBOARD_PENDING.CANNOT_HOST_IN_REVIEW,
        count: Math.max(0, input.incidents.cannot_host_open),
        target: DASHBOARD_TARGET.INCIDENTS,
      },
    );
  }
  if (input.reviews) {
    items.push({
      code: DASHBOARD_PENDING.REVIEWS_UNANSWERED,
      count: Math.max(0, toNumber(input.reviews.unanswered)),
      target: DASHBOARD_TARGET.REVIEWS,
    });
  }
  return items;
}

export function buildHostDashboard(
  input: HostDashboardBuildInput,
): HostDashboard {
  const range = monthRange(input.month);
  return {
    site_id: input.site_id,
    host_kind: input.host_kind,
    today: input.today,
    week: buildWeek(
      input.window_reservations,
      input.today,
      input.dogs_by_reservation,
    ),
    month: buildMonth(
      input.month_reservations,
      range,
      input.rooms,
      input.host_kind,
      input.fallback_commission_rate,
    ),
    pending: buildPending(input),
    alerts: buildAlerts(input),
    listing: listingStatus(input.host_kind, input.listing),
    reviews: input.reviews ?? null,
  };
}

// ---------------------------------------------------------------- stats

export interface StatsMonthCount {
  /** YYYY-MM */
  month: string;
  count: number;
}

export interface HostStatsBuildInput {
  site_id: number;
  /** Months shown, oldest first (lastMonths). */
  months: readonly string[];
  views: readonly StatsMonthCount[];
  /** null = leads table unreadable. */
  leads: readonly StatsMonthCount[] | null;
  reservations: readonly StatsMonthCount[];
  /** First day with a site_daily_views row (null = none yet / no table). */
  tracking_since: string | null;
}

export interface HostStatsRow {
  month: string;
  views: number;
  leads: number;
  reservations: number;
  /** leads / views %, null without views. */
  lead_rate: number | null;
  /** reservations / views %, null without views. */
  booking_rate: number | null;
  /** Month fully before tracking started (views unknown, not zero). */
  before_tracking: boolean;
}

export interface HostStatsTotals {
  views: number;
  leads: number;
  reservations: number;
  lead_rate: number | null;
  booking_rate: number | null;
}

export interface HostStats {
  site_id: number;
  from_month: string;
  to_month: string;
  tracking_since: string | null;
  leads_available: boolean;
  rows: HostStatsRow[];
  totals: HostStatsTotals;
}

function rate(part: number, views: number): number | null {
  return views > 0 ? round1((part / views) * 100) : null;
}

function countsByMonth(
  rows: readonly StatsMonthCount[] | null,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const row of rows ?? []) {
    const key = String(row.month).slice(0, 7);
    map.set(key, (map.get(key) ?? 0) + Math.max(0, toNumber(row.count)));
  }
  return map;
}

export function buildHostStats(input: HostStatsBuildInput): HostStats {
  const views = countsByMonth(input.views);
  const leads = countsByMonth(input.leads);
  const reservations = countsByMonth(input.reservations);
  const trackingMonth = input.tracking_since
    ? monthOf(input.tracking_since)
    : null;
  const shown = new Set(input.months);
  const total = (map: Map<string, number>): number =>
    [...map.entries()]
      .filter(([month]) => shown.has(month))
      .reduce((sum, [, count]) => sum + count, 0);

  const rows: HostStatsRow[] = input.months.map(month => {
    const v = views.get(month) ?? 0;
    const l = leads.get(month) ?? 0;
    const r = reservations.get(month) ?? 0;
    return {
      month,
      views: v,
      leads: l,
      reservations: r,
      lead_rate: rate(l, v),
      booking_rate: rate(r, v),
      before_tracking: trackingMonth === null || month < trackingMonth,
    };
  });
  const totals: HostStatsTotals = {
    views: total(views),
    leads: total(leads),
    reservations: total(reservations),
    lead_rate: null,
    booking_rate: null,
  };
  // Rates only over tracked months: leads / reservations from before the
  // visit counter existed would inflate them.
  const tracked = rows.filter(row => !row.before_tracking);
  const trackedLeads = tracked.reduce((sum, row) => sum + row.leads, 0);
  const trackedReservations = tracked.reduce(
    (sum, row) => sum + row.reservations,
    0,
  );
  totals.lead_rate = rate(trackedLeads, totals.views);
  totals.booking_rate = rate(trackedReservations, totals.views);

  return {
    site_id: input.site_id,
    from_month: input.months[0] ?? "",
    to_month: input.months[input.months.length - 1] ?? "",
    tracking_since: input.tracking_since,
    leads_available: input.leads !== null,
    rows,
    totals,
  };
}
