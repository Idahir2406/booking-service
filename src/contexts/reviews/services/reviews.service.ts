import type { SiteReviewStatsEntity } from "../entities/site-review-stats.entity";

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Between, In, IsNull, Repository } from "typeorm";

import { dayInTimeZone, toIsoDay } from "../../ical/domain/ical-dates";
import { ReservationSnapshotEntity } from "../../payments/entities/reservation-snapshot.entity";
import { ReservationEntity } from "../../reservations/entities/reservation.entity";
import { ReservationEventEntity } from "../../reservations/entities/reservation-event.entity";
import {
  NO_SHOW_CONFIRMED_EVENT,
  REVIEW_ERROR,
  REVIEW_HOST_FILTER,
  REVIEW_INELIGIBLE,
  REVIEW_REPORT_STATUS,
  REVIEW_REPORTER,
  REVIEW_STATUS,
  REVIEW_TIMEZONE,
  REVIEWABLE_PAYMENT_STATUSES,
  REVIEWABLE_RESERVATION_STATUSES,
  type ReviewHostFilter,
  type ReviewReporter,
} from "../domain/review.constants";
import { SiteReviewEntity } from "../entities/site-review.entity";
import { SiteReviewReportEntity } from "../entities/site-review-report.entity";
import {
  evaluateReviewEligibility,
  openWindowCheckoutRange,
  reviewAuthorDisplay,
  type ReviewDogInput,
  reviewDogSummary,
  validateReplyBody,
  validateReport,
  validateReviewInput,
} from "../utils/review-rules.util";
import {
  type HostReviewView,
  pageOf,
  type PublicReviewView,
  toHostReview,
  toPublicReview,
  toSummary,
  toTravelerReview,
  type ReviewSummaryView,
  type TravelerReviewView,
} from "../utils/review-view.util";
import { ReviewDirectoryService } from "./review-directory.service";
import { ReviewNotificationService } from "./review-notification.service";
import { ReviewStatsService } from "./review-stats.service";

export interface ReviewCreateInput {
  rating_overall: number;
  rating_dog_treatment: number;
  rating_dog_facilities: number;
  rating_cleanliness: number;
  rating_location: number;
  rating_value: number;
  title?: string | null;
  body: string;
}

export interface PendingReviewItem {
  reservation_id: number;
  site_id: number;
  site_name: string | null;
  checkin: string;
  checkout: string;
  deadline: string;
  days_left: number;
}

export interface ReviewPage<T> {
  items: T[];
  has_more: boolean;
  limit: number;
  offset: number;
}

export interface PublicReviewPage extends ReviewPage<PublicReviewView> {
  summary: ReviewSummaryView;
}

export interface HostReviewPage extends ReviewPage<HostReviewView> {
  summary: ReviewSummaryView;
  unanswered: number;
}

export interface ReportInput {
  reporterType: ReviewReporter;
  siteId?: number;
  userId?: number;
  reason: unknown;
  detail?: unknown;
}

function isDuplicateEntry(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ER_DUP_ENTRY";
}

/**
 * Traveler, host and public sides of the reviews (2026-11-27). Internal
 * only; the PHP proxies put user_id / site_id from the session.
 * - Traveler ownership: reservation.user_id (404 otherwise, like the panel).
 * - Host ownership: review.site_id === site_id (403).
 * - Public: published only; host reply only when not hidden by V4P.
 */
@Injectable()
export class ReviewsService {
  private readonly logger = new Logger(ReviewsService.name);

  constructor(
    @InjectRepository(SiteReviewEntity)
    private readonly reviewRepository: Repository<SiteReviewEntity>,
    @InjectRepository(SiteReviewReportEntity)
    private readonly reportRepository: Repository<SiteReviewReportEntity>,
    @InjectRepository(ReservationEntity)
    private readonly reservationRepository: Repository<ReservationEntity>,
    @InjectRepository(ReservationEventEntity)
    private readonly eventRepository: Repository<ReservationEventEntity>,
    @InjectRepository(ReservationSnapshotEntity)
    private readonly snapshotRepository: Repository<ReservationSnapshotEntity>,
    private readonly stats: ReviewStatsService,
    private readonly directory: ReviewDirectoryService,
    private readonly notifications: ReviewNotificationService,
  ) {}

  today(now: Date = new Date()): string {
    return dayInTimeZone(now, REVIEW_TIMEZONE);
  }

  /** reservation ids (of `ids`) with a V4P-confirmed no-show. */
  async noShowConfirmed(ids: readonly number[]): Promise<Set<number>> {
    if (ids.length === 0) {
      return new Set();
    }
    const events = await this.eventRepository.find({
      where: {
        reservation_id: In([...ids]),
        event_type: NO_SHOW_CONFIRMED_EVENT,
      },
    });
    return new Set(events.map(event => Number(event.reservation_id)));
  }

  async reviewedReservations(ids: readonly number[]): Promise<Set<number>> {
    if (ids.length === 0) {
      return new Set();
    }
    const rows = await this.reviewRepository.find({
      where: { reservation_id: In([...ids]) },
      select: { id: true, reservation_id: true },
    });
    return new Set(rows.map(row => Number(row.reservation_id)));
  }

  // -------------------------------------------------------------- traveler

  /** Stays the traveler can review today (window open, no review yet). */
  async listPendingForTraveler(
    userId: number,
    now: Date = new Date(),
  ): Promise<{ items: PendingReviewItem[] }> {
    const today = this.today(now);
    const range = openWindowCheckoutRange(today);
    const reservations = await this.reservationRepository.find({
      where: {
        user_id: userId,
        status: In([...REVIEWABLE_RESERVATION_STATUSES]),
        payment_status: In([...REVIEWABLE_PAYMENT_STATUSES]),
        checkout: Between(range.from, range.to),
      },
      order: { checkout: "DESC" },
    });
    const ids = reservations.map(row => row.id);
    const [reviewed, noShows] = await Promise.all([
      this.reviewedReservations(ids),
      this.noShowConfirmed(ids),
    ]);
    const eligible = reservations
      .map(reservation => ({
        reservation,
        eligibility: evaluateReviewEligibility({
          reservation,
          userId,
          today,
          hasReview: reviewed.has(reservation.id),
          noShowConfirmed: noShows.has(reservation.id),
        }),
      }))
      .filter(entry => entry.eligibility.eligible);
    const sites = await this.directory.sites(
      eligible.map(entry => entry.reservation.site_id),
    );
    return {
      items: eligible.map(({ reservation, eligibility }) => ({
        reservation_id: reservation.id,
        site_id: reservation.site_id,
        site_name: sites.get(reservation.site_id)?.name ?? null,
        checkin: toIsoDay(reservation.checkin),
        checkout: toIsoDay(reservation.checkout),
        deadline: eligibility.deadline,
        days_left: eligibility.days_left,
      })),
    };
  }

  async listForTraveler(
    userId: number,
  ): Promise<{ items: TravelerReviewView[] }> {
    const reviews = await this.reviewRepository.find({
      where: { user_id: userId },
      order: { id: "DESC" },
      take: 100,
    });
    const sites = await this.directory.sites(reviews.map(r => r.site_id));
    return {
      items: reviews.map(review =>
        toTravelerReview(review, sites.get(review.site_id)?.name ?? null),
      ),
    };
  }

  async createForTraveler(
    userId: number,
    reservationId: number,
    input: ReviewCreateInput,
    now: Date = new Date(),
  ): Promise<TravelerReviewView> {
    const reservation = await this.reservationRepository.findOne({
      where: { id: reservationId },
    });
    if (!reservation || Number(reservation.user_id) !== userId) {
      throw new NotFoundException(`Reservation ${reservationId} not found`);
    }
    const normalized = validateReviewInput({
      ratings: {
        rating_overall: input.rating_overall,
        rating_dog_treatment: input.rating_dog_treatment,
        rating_dog_facilities: input.rating_dog_facilities,
        rating_cleanliness: input.rating_cleanliness,
        rating_location: input.rating_location,
        rating_value: input.rating_value,
      },
      title: input.title,
      body: input.body,
    });
    if (!normalized.ok) {
      throw new BadRequestException(normalized.error);
    }
    const [reviewed, noShows] = await Promise.all([
      this.reviewedReservations([reservation.id]),
      this.noShowConfirmed([reservation.id]),
    ]);
    const eligibility = evaluateReviewEligibility({
      reservation,
      userId,
      today: this.today(now),
      hasReview: reviewed.has(reservation.id),
      noShowConfirmed: noShows.has(reservation.id),
    });
    if (!eligibility.eligible) {
      if (eligibility.reason === REVIEW_INELIGIBLE.ALREADY_REVIEWED) {
        throw new ConflictException(eligibility.reason);
      }
      throw new BadRequestException(eligibility.reason);
    }

    const [profile, dogs] = await Promise.all([
      this.directory.profile(userId),
      this.snapshotDogs(reservation.id),
    ]);
    const entity = this.reviewRepository.create({
      reservation_id: reservation.id,
      site_id: reservation.site_id,
      user_id: userId,
      source: reservation.source,
      checkin: toIsoDay(reservation.checkin),
      checkout: toIsoDay(reservation.checkout),
      ...normalized.value.ratings,
      title: normalized.value.title,
      body: normalized.value.body,
      author_display: reviewAuthorDisplay(
        profile?.name ?? reservation.guest_name ?? null,
      ),
      dog_summary: reviewDogSummary(dogs, reservation.pets),
      status: REVIEW_STATUS.PUBLISHED,
      host_reply: null,
      host_replied_at: null,
      host_reply_hidden: 0,
      reports_open: 0,
      moderation_log: [],
    });
    let saved: SiteReviewEntity;
    try {
      saved = await this.reviewRepository.save(entity);
    } catch (error) {
      if (isDuplicateEntry(error)) {
        throw new ConflictException(REVIEW_INELIGIBLE.ALREADY_REVIEWED);
      }
      throw error;
    }
    await this.stats.recompute(saved.site_id);
    await this.notifications.notifyNewReview(saved);
    const site = await this.directory.site(saved.site_id);
    return toTravelerReview(saved, site?.name ?? null);
  }

  /** Frozen dogs of the latest snapshot; null when unknown. */
  private async snapshotDogs(
    reservationId: number,
  ): Promise<ReviewDogInput[] | null> {
    try {
      const snapshot = await this.snapshotRepository.findOne({
        where: { reservation_id: reservationId },
        order: { version: "DESC" },
      });
      const dogs = snapshot?.payload?.dogs;
      return Array.isArray(dogs) ? (dogs as ReviewDogInput[]) : null;
    } catch (error) {
      this.logger.warn(
        `Review dog summary: snapshot of ${reservationId} unreadable (${(error as Error).message})`,
      );
      return null;
    }
  }

  // -------------------------------------------------------------- public

  async summary(siteId: number): Promise<ReviewSummaryView> {
    return toSummary(siteId, await this.stats.get(siteId));
  }

  async summaries(
    siteIds: readonly number[],
  ): Promise<{ items: ReviewSummaryView[] }> {
    const rows = await this.stats.many(siteIds);
    const bySite = new Map<number, SiteReviewStatsEntity>(
      rows.map(row => [Number(row.site_id), row]),
    );
    return {
      items: siteIds
        .map(id => toSummary(id, bySite.get(id) ?? null))
        .filter(item => item.count > 0),
    };
  }

  /** Published reviews, newest first: limit + 1 rows (no COUNT). */
  async listPublic(
    siteId: number,
    limit: number,
    offset: number,
  ): Promise<PublicReviewPage> {
    const [rows, summary] = await Promise.all([
      this.reviewRepository.find({
        where: { site_id: siteId, status: REVIEW_STATUS.PUBLISHED },
        order: { id: "DESC" },
        take: offset + limit + 1,
      }),
      this.summary(siteId),
    ]);
    const page = pageOf(rows, limit, offset);
    return {
      items: page.rows.map(review => toPublicReview(review)),
      has_more: page.has_more,
      limit,
      offset,
      summary,
    };
  }

  // -------------------------------------------------------------- host

  async listForHost(
    siteId: number,
    filter: ReviewHostFilter,
    limit: number,
    offset: number,
  ): Promise<HostReviewPage> {
    const where =
      filter === REVIEW_HOST_FILTER.UNANSWERED
        ? {
            site_id: siteId,
            status: REVIEW_STATUS.PUBLISHED,
            host_reply: IsNull(),
          }
        : { site_id: siteId };
    const [rows, summary, unanswered] = await Promise.all([
      this.reviewRepository.find({
        where,
        order: { id: "DESC" },
        take: offset + limit + 1,
      }),
      this.summary(siteId),
      this.countUnanswered(siteId),
    ]);
    const page = pageOf(rows, limit, offset);
    const reported = await this.reportedByHost(
      siteId,
      page.rows.map(row => row.id),
    );
    return {
      items: page.rows.map(review =>
        toHostReview(review, reported.has(review.id)),
      ),
      has_more: page.has_more,
      limit,
      offset,
      summary,
      unanswered,
    };
  }

  countUnanswered(siteId: number): Promise<number> {
    return this.reviewRepository.count({
      where: {
        site_id: siteId,
        status: REVIEW_STATUS.PUBLISHED,
        host_reply: IsNull(),
      },
    });
  }

  private async reportedByHost(
    siteId: number,
    reviewIds: readonly number[],
  ): Promise<Set<number>> {
    if (reviewIds.length === 0) {
      return new Set();
    }
    const reports = await this.reportRepository.find({
      where: {
        review_id: In([...reviewIds]),
        reporter_type: REVIEW_REPORTER.HOST,
        reporter_site_id: siteId,
      },
    });
    return new Set(reports.map(report => Number(report.review_id)));
  }

  private async loadForHost(
    siteId: number,
    reviewId: number,
  ): Promise<SiteReviewEntity> {
    const review = await this.reviewRepository.findOne({
      where: { id: reviewId },
    });
    if (!review) {
      throw new NotFoundException(REVIEW_ERROR.NOT_FOUND);
    }
    if (Number(review.site_id) !== siteId) {
      throw new ForbiddenException(REVIEW_ERROR.FORBIDDEN);
    }
    return review;
  }

  /**
   * One public reply, not editable: the traveler is emailed the text, so a
   * later edit would silently diverge from what they read. V4P can hide an
   * abusive reply (the host cannot reply again).
   */
  async replyAsHost(
    siteId: number,
    reviewId: number,
    body: unknown,
    now: Date = new Date(),
  ): Promise<HostReviewView> {
    const review = await this.loadForHost(siteId, reviewId);
    const text = validateReplyBody(body);
    if (text === null) {
      throw new BadRequestException(REVIEW_ERROR.INVALID_REPLY);
    }
    if (review.status !== REVIEW_STATUS.PUBLISHED) {
      throw new ConflictException(REVIEW_ERROR.HIDDEN);
    }
    if (review.host_reply) {
      throw new ConflictException(REVIEW_ERROR.ALREADY_REPLIED);
    }
    // Conditional write: a concurrent second reply affects 0 rows.
    const result = await this.reviewRepository.update(
      { id: review.id, host_reply: IsNull() },
      { host_reply: text, host_replied_at: now },
    );
    if (!result.affected) {
      throw new ConflictException(REVIEW_ERROR.ALREADY_REPLIED);
    }
    review.host_reply = text;
    review.host_replied_at = now;
    const reservation = await this.reservationRepository.findOne({
      where: { id: review.reservation_id },
    });
    await this.notifications.notifyReply(review, reservation?.guest_email);
    const reported = await this.reportedByHost(siteId, [review.id]);
    return toHostReview(review, reported.has(review.id));
  }

  async reportAsHost(
    siteId: number,
    reviewId: number,
    reason: unknown,
    detail: unknown,
    now: Date = new Date(),
  ): Promise<{ reported: true }> {
    await this.loadForHost(siteId, reviewId);
    return this.report(
      reviewId,
      { reporterType: REVIEW_REPORTER.HOST, siteId, reason, detail },
      now,
    );
  }

  async reportAsUser(
    userId: number,
    reviewId: number,
    reason: unknown,
    detail: unknown,
    now: Date = new Date(),
  ): Promise<{ reported: true }> {
    return this.report(
      reviewId,
      { reporterType: REVIEW_REPORTER.USER, userId, reason, detail },
      now,
    );
  }

  /** Flags a review for V4P (one open report per reporter and review). */
  async report(
    reviewId: number,
    input: ReportInput,
    now: Date = new Date(),
  ): Promise<{ reported: true }> {
    const review = await this.reviewRepository.findOne({
      where: { id: reviewId },
    });
    if (
      !review ||
      (input.reporterType === REVIEW_REPORTER.USER &&
        review.status !== REVIEW_STATUS.PUBLISHED)
    ) {
      throw new NotFoundException(REVIEW_ERROR.NOT_FOUND);
    }
    const normalized = validateReport(input.reason, input.detail);
    if (!normalized) {
      throw new BadRequestException(REVIEW_ERROR.INVALID_REPORT);
    }
    if (
      input.reporterType === REVIEW_REPORTER.USER &&
      Number(review.user_id) === input.userId
    ) {
      throw new BadRequestException(REVIEW_ERROR.OWN_REVIEW);
    }
    const reporterWhere =
      input.reporterType === REVIEW_REPORTER.HOST
        ? { reporter_site_id: input.siteId }
        : { reporter_user_id: input.userId };
    const duplicate = await this.reportRepository.count({
      where: {
        review_id: review.id,
        reporter_type: input.reporterType,
        status: REVIEW_REPORT_STATUS.OPEN,
        ...reporterWhere,
      },
    });
    if (duplicate > 0) {
      throw new ConflictException(REVIEW_ERROR.ALREADY_REPORTED);
    }
    const report = await this.reportRepository.save(
      this.reportRepository.create({
        review_id: review.id,
        reporter_type: input.reporterType,
        reporter_site_id:
          input.reporterType === REVIEW_REPORTER.HOST ? input.siteId : null,
        reporter_user_id:
          input.reporterType === REVIEW_REPORTER.USER ? input.userId : null,
        reason: normalized.reason,
        detail: normalized.detail,
        status: REVIEW_REPORT_STATUS.OPEN,
      }),
    );
    const open = await this.reportRepository.count({
      where: { review_id: review.id, status: REVIEW_REPORT_STATUS.OPEN },
    });
    await this.reviewRepository.update(
      { id: review.id },
      { reports_open: open, last_reported_at: now },
    );
    await this.notifications.notifyReport(review, report);
    return { reported: true };
  }
}
