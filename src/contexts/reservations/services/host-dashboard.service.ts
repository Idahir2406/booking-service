import type { SnapshotDog } from "../../payments/domain/reservation-snapshot";
import type { StripeService } from "../../stripe/services/stripe.service";

import {
  BadRequestException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Not, Repository } from "typeorm";

import { addDays, toIsoDay } from "../../ical/domain/ical-dates";
import { ReservationSnapshotEntity } from "../../payments/entities/reservation-snapshot.entity";
import { LEGACY_PROFILE_MODE } from "../../providers/admin/domain/provider-import";
import { envs } from "../../shared/configs/envs";
import { MysqlService } from "../../shared/services/mysql.service";
import { ReservationEntity } from "../entities/reservation.entity";
import {
  buildHostDashboard,
  buildHostStats,
  DASHBOARD_HOST_KIND,
  DASHBOARD_RECENT_DAYS,
  DASHBOARD_WEEK_DAYS,
  type DashboardHostKind,
  type DashboardIcalInput,
  type DashboardListingInput,
  type DashboardReviewsInput,
  type DashboardStripeInput,
  type HostDashboard,
  type HostStats,
  lastMonths,
  localIsoDay,
  monthOf,
  parseDashboardMonth,
  parseStatsMonths,
  type StatsMonthCount,
} from "../utils/host-dashboard.util";
import { HostIncidentInboxService } from "./host-incident-inbox.service";
import { ReservationService } from "./reservation.service";

interface SiteRow {
  id: number;
  user_id: number | null;
  active: string | null;
  profile_mode: string | null;
}

interface SiteSettingsRow {
  wizard_completed_at: Date | string | null;
  wizard_step: number | null;
}

interface ProviderPropertyRow {
  status: string | null;
  pets_changes_pending: number | boolean | null;
}

interface InvitationRow {
  status: string | null;
  reject_reason: string | null;
}

interface CountRow {
  n: number | string | null;
}

interface ReviewStatsRow {
  review_count: number | string | null;
  avg_overall: number | string | null;
}

interface MonthCountRow {
  ym: string | null;
  n: number | string | null;
}

interface FirstDayRow {
  first_day: Date | string | null;
}

interface RoomRow {
  id: number;
  is_active: number | boolean | null;
}

/** Stripe is called live (same as the tab8 status check): never wait long. */
const STRIPE_TIMEOUT_MS = 4000;

function isSnapshotDog(value: unknown): value is SnapshotDog {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { index?: unknown }).index === "number"
  );
}

function toCount(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Host "Resumen" (GET hosts/sites/:site_id/dashboard) and "Estadísticas"
 * (GET hosts/sites/:site_id/stats) tabs, booking and provider sites; legacy
 * → 403 booking_mode_required. site_id always comes from the PHP session
 * (web/php/booking_host_api.php). Bounded reads: [today - 30, today + 7]
 * for the week / no-shows, the selected month, last ≤ 12 months for stats.
 * Each optional source (iCal, Stripe, claims, leads, views) degrades to
 * "unknown" instead of failing the whole tab.
 */
@Injectable()
export class HostDashboardService {
  private readonly logger = new Logger(HostDashboardService.name);

  constructor(
    @InjectRepository(ReservationEntity)
    private readonly reservationRepository: Repository<ReservationEntity>,
    @InjectRepository(ReservationSnapshotEntity)
    private readonly snapshotRepository: Repository<ReservationSnapshotEntity>,
    private readonly reservationService: ReservationService,
    private readonly hostInbox: HostIncidentInboxService,
    private readonly mysqlService: MysqlService,
    @Inject(
      forwardRef(
        // Circular StripeModule <-> ReservationModule (pre-existing pattern).
        // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-unsafe-return, node/no-missing-require
        () => require("../../stripe/services/stripe.service").StripeService,
      ),
    )
    private readonly stripeService: StripeService,
  ) {}

  async getDashboard(
    siteId: number,
    month: unknown,
    now: Date = new Date(),
  ): Promise<HostDashboard> {
    const site = await this.loadSite(siteId);
    const hostKind = this.hostKind(site);
    const today = localIsoDay(now);
    const parsed = parseDashboardMonth(month, today);
    if (!parsed.ok) {
      throw new BadRequestException(parsed.error);
    }
    const range = parsed.range;
    const booking = hostKind === DASHBOARD_HOST_KIND.BOOKING;

    const [
      windowReservations,
      monthReservations,
      rooms,
      incidents,
      payoutsBlocked,
      ical,
      stripe,
      listing,
      reviews,
    ] = await Promise.all([
      this.reservationService.find_active_by_site_and_range(
        siteId,
        addDays(today, -DASHBOARD_RECENT_DAYS),
        addDays(today, DASHBOARD_WEEK_DAYS),
      ),
      this.reservationService.find_active_by_site_and_range(
        siteId,
        range.from,
        range.to,
      ),
      this.loadRooms(siteId),
      this.hostInbox.countOpenForHost(siteId),
      booking ? this.countPayoutsBlocked(siteId) : Promise.resolve(0),
      booking ? this.loadIcal(siteId, today) : Promise.resolve(null),
      booking ? this.loadStripe(site) : Promise.resolve(null),
      this.loadListing(site, hostKind),
      this.loadReviews(siteId),
    ]);

    // Dogs only for the stays still relevant this week (bounded).
    const dogIds = windowReservations
      .filter(row => toIsoDay(row.checkout) >= today)
      .map(row => row.id);
    const dogs = await this.loadSnapshotDogs(dogIds);

    return buildHostDashboard({
      site_id: siteId,
      host_kind: hostKind,
      today,
      month: range.month,
      rooms,
      window_reservations: windowReservations,
      month_reservations: monthReservations,
      dogs_by_reservation: dogs,
      incidents,
      payouts_blocked: payoutsBlocked,
      ical,
      stripe,
      listing,
      fallback_commission_rate: envs.COMMISSION_PERCENTAGE,
      reviews,
    });
  }

  async getStats(
    siteId: number,
    monthsParam: unknown,
    now: Date = new Date(),
  ): Promise<HostStats> {
    const site = await this.loadSite(siteId);
    this.hostKind(site);
    const parsed = parseStatsMonths(monthsParam);
    if (!parsed.ok) {
      throw new BadRequestException(parsed.error);
    }
    const months = lastMonths(monthOf(localIsoDay(now)), parsed.months);
    const fromDay = `${months[0]}-01`;

    const [views, trackingSince, leads, reservations] = await Promise.all([
      this.monthCounts(
        `SELECT DATE_FORMAT(day, '%Y-%m') AS ym, SUM(views) AS n
         FROM site_daily_views WHERE site_id = ? AND day >= ? GROUP BY ym`,
        [siteId, fromDay],
        "site_daily_views",
      ),
      this.trackingSince(siteId),
      this.monthCounts(
        `SELECT DATE_FORMAT(dia, '%Y-%m') AS ym, COUNT(*) AS n
         FROM ${envs.DB_PREFIX}emails0 WHERE id_site = ? AND dia >= ? GROUP BY ym`,
        [siteId, fromDay],
        "emails0",
      ),
      // Conversions: reservations made (created_at) in the month that were
      // paid / confirmed and not cancelled (expired holds never count).
      this.monthCounts(
        `SELECT DATE_FORMAT(created_at, '%Y-%m') AS ym, COUNT(*) AS n
         FROM reservations
         WHERE site_id = ? AND created_at >= ? AND status <> 'cancelled'
           AND (payment_status = 'paid' OR status IN ('confirmed', 'finalized'))
         GROUP BY ym`,
        [siteId, fromDay],
        "reservations",
      ),
    ]);

    return buildHostStats({
      site_id: siteId,
      months,
      views: views ?? [],
      leads,
      reservations: reservations ?? [],
      tracking_since: trackingSince,
    });
  }

  // ------------------------------------------------------------ loaders

  private async loadSite(siteId: number): Promise<SiteRow> {
    if (!Number.isInteger(siteId) || siteId < 1) {
      throw new BadRequestException("site_id must be a positive integer");
    }
    const row = await this.mysqlService.queryOne<SiteRow>(
      `SELECT id, user_id, active, profile_mode FROM ${envs.DB_PREFIX}sites1 WHERE id = ?`,
      [siteId],
    );
    if (!row) {
      throw new NotFoundException("site_not_found");
    }
    return row;
  }

  /** booking | provider; legacy sites have no reservation system. */
  private hostKind(site: SiteRow): DashboardHostKind {
    if (site.profile_mode === LEGACY_PROFILE_MODE.PROVIDER) {
      return DASHBOARD_HOST_KIND.PROVIDER;
    }
    if (site.profile_mode === LEGACY_PROFILE_MODE.BOOKING) {
      return DASHBOARD_HOST_KIND.BOOKING;
    }
    throw new ForbiddenException("booking_mode_required");
  }

  private async loadRooms(
    siteId: number,
  ): Promise<{ id: number; is_active: boolean }[]> {
    const rows = await this.mysqlService.query<RoomRow>(
      "SELECT id, is_active FROM rooms WHERE site_id = ?",
      [siteId],
    );
    return rows.map(row => ({
      id: Number(row.id),
      is_active: row.is_active === true || Number(row.is_active) === 1,
    }));
  }

  private async countPayoutsBlocked(siteId: number): Promise<number> {
    return this.reservationRepository.count({
      where: {
        site_id: siteId,
        payout_status: "blocked",
        status: Not("cancelled"),
      },
    });
  }

  private async loadIcal(
    siteId: number,
    today: string,
  ): Promise<DashboardIcalInput | null> {
    try {
      const [errors, conflicts] = await Promise.all([
        this.mysqlService.queryOne<CountRow>(
          "SELECT COUNT(*) AS n FROM ical_feeds WHERE site_id = ? AND status = 'error'",
          [siteId],
        ),
        this.mysqlService.queryOne<CountRow>(
          `SELECT COUNT(DISTINCT c.reservation_id) AS n
           FROM ical_conflicts c
           INNER JOIN ical_feeds f ON f.id = c.feed_id
           INNER JOIN reservations r ON r.id = c.reservation_id
           WHERE f.site_id = ? AND r.site_id = ? AND r.status <> 'cancelled'
             AND r.checkout >= ?`,
          [siteId, siteId, today],
        ),
      ]);
      return {
        feeds_in_error: toCount(errors?.n),
        upcoming_conflicts: toCount(conflicts?.n),
      };
    } catch (error) {
      this.logger.warn(
        `dashboard ical site ${siteId}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  private async loadStripe(
    site: SiteRow,
  ): Promise<DashboardStripeInput | null> {
    const userId = Number(site.user_id ?? 0);
    if (!Number.isInteger(userId) || userId < 1) {
      return null;
    }
    try {
      const status = await withTimeout(
        this.stripeService.getConnectStatus(userId),
        STRIPE_TIMEOUT_MS,
      );
      return {
        has_account: status.has_account === true,
        can_use_reservations: status.can_use_reservations === true,
      };
    } catch (error) {
      this.logger.warn(
        `dashboard stripe site ${site.id}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  private async loadListing(
    site: SiteRow,
    hostKind: DashboardHostKind,
  ): Promise<DashboardListingInput> {
    const settings = await this.mysqlService
      .queryOne<SiteSettingsRow>(
        "SELECT wizard_completed_at, wizard_step FROM site_settings WHERE site_id = ? LIMIT 1",
        [site.id],
      )
      .catch(() => undefined);
    const listing: DashboardListingInput = {
      wizard_completed: Boolean(settings?.wizard_completed_at),
      site_active: String(site.active ?? "").toUpperCase() === "S",
      wizard_step: Number(settings?.wizard_step ?? 0) || 0,
      claim_status: null,
      claim_reject_reason: null,
      property_status: null,
      pets_changes_pending: false,
    };
    if (hostKind !== DASHBOARD_HOST_KIND.PROVIDER) {
      return listing;
    }
    try {
      const [property, invitation] = await Promise.all([
        this.mysqlService.queryOne<ProviderPropertyRow>(
          "SELECT status, pets_changes_pending FROM provider_properties WHERE site_id = ? LIMIT 1",
          [site.id],
        ),
        this.mysqlService.queryOne<InvitationRow>(
          "SELECT status, reject_reason FROM provider_host_invitations WHERE site_id = ? ORDER BY id DESC LIMIT 1",
          [site.id],
        ),
      ]);
      listing.property_status = property?.status ?? null;
      listing.pets_changes_pending =
        property?.pets_changes_pending === true ||
        Number(property?.pets_changes_pending ?? 0) === 1;
      listing.claim_status = invitation?.status ?? null;
      listing.claim_reject_reason = invitation?.reject_reason ?? null;
    } catch (error) {
      this.logger.warn(
        `dashboard claim site ${site.id}: ${(error as Error).message}`,
      );
    }
    return listing;
  }

  /** Latest snapshot dogs per reservation (absent when not frozen). */
  private async loadSnapshotDogs(
    reservationIds: number[],
  ): Promise<Map<number, SnapshotDog[]>> {
    const dogs = new Map<number, SnapshotDog[]>();
    const ids = [...new Set(reservationIds)];
    if (ids.length === 0) {
      return dogs;
    }
    const snapshots = await this.snapshotRepository.find({
      where: { reservation_id: In(ids) },
      select: { reservation_id: true, version: true, payload: true },
    });
    const latest = new Map<number, ReservationSnapshotEntity>();
    for (const row of snapshots) {
      const current = latest.get(row.reservation_id);
      if (!current || row.version > current.version) {
        latest.set(row.reservation_id, row);
      }
    }
    for (const [reservationId, row] of latest) {
      const list = (row.payload as { dogs?: unknown } | null)?.dogs;
      if (Array.isArray(list)) {
        dogs.set(reservationId, list.filter(isSnapshotDog));
      }
    }
    return dogs;
  }

  /** null when the source cannot be read (table missing before migration). */
  private async monthCounts(
    sql: string,
    params: unknown[],
    label: string,
  ): Promise<StatsMonthCount[] | null> {
    try {
      const rows = await this.mysqlService.query<MonthCountRow>(sql, params);
      return rows
        .filter(row => typeof row.ym === "string" && row.ym !== "")
        .map(row => ({ month: String(row.ym), count: toCount(row.n) }));
    } catch (error) {
      this.logger.warn(`stats ${label}: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Reviews block (2026-11-27): one primary-key read of site_review_stats +
   * one indexed count (site_id, status) of published reviews without a host
   * reply. null when the tables are missing (before the migration).
   */
  private async loadReviews(
    siteId: number,
  ): Promise<DashboardReviewsInput | null> {
    try {
      const [stats, unanswered] = await Promise.all([
        this.mysqlService.queryOne<ReviewStatsRow>(
          "SELECT review_count, avg_overall FROM site_review_stats WHERE site_id = ? LIMIT 1",
          [siteId],
        ),
        this.mysqlService.queryOne<CountRow>(
          "SELECT COUNT(*) AS n FROM site_reviews WHERE site_id = ? AND status = 'published' AND host_reply IS NULL",
          [siteId],
        ),
      ]);
      const count = toCount(stats?.review_count);
      const average =
        count > 0 && stats?.avg_overall !== null && stats?.avg_overall !== undefined
          ? Number(stats.avg_overall)
          : null;
      return {
        count,
        average: average !== null && Number.isFinite(average) ? average : null,
        unanswered: toCount(unanswered?.n),
      };
    } catch (error) {
      this.logger.warn(`dashboard reviews: ${(error as Error).message}`);
      return null;
    }
  }

  private async trackingSince(siteId: number): Promise<string | null> {
    try {
      const row = await this.mysqlService.queryOne<FirstDayRow>(
        // DATE_FORMAT: mysql2 would turn a DATE into a local-midnight Date.
        "SELECT DATE_FORMAT(MIN(day), '%Y-%m-%d') AS first_day FROM site_daily_views WHERE site_id = ?",
        [siteId],
      );
      return row?.first_day ? toIsoDay(row.first_day) : null;
    } catch {
      return null;
    }
  }
}
