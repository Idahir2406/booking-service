import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { InjectRepository } from "@nestjs/typeorm";
import { Between, In, Repository } from "typeorm";

import { ReservationEntity } from "../../reservations/entities/reservation.entity";
import { envs } from "../../shared/configs/envs";
import {
  REVIEW_CRON_BATCH,
  REVIEWABLE_PAYMENT_STATUSES,
  REVIEWABLE_RESERVATION_STATUSES,
} from "../domain/review.constants";
import { ReviewRequestEntity } from "../entities/review-request.entity";
import { REVIEW_EMAIL } from "../utils/review-email.util";
import {
  inviteCheckoutRange,
  reminderCheckoutRange,
  type ReviewCronCandidate,
  reviewWindow,
  shouldInvite,
  shouldRemind,
} from "../utils/review-rules.util";
import { ReviewDirectoryService } from "./review-directory.service";
import { ReviewNotificationService } from "./review-notification.service";
import { ReviewsService } from "./reviews.service";

export interface ReviewCronSummary {
  invited: number;
  reminded: number;
  skipped: number;
  errors: number;
}

const STEP = {
  INVITE: "invite",
  REMIND: "remind",
} as const;

type Step = (typeof STEP)[keyof typeof STEP];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Daily review emails (10:00 server time). Invitation once (checkout today
 * or up to 2 days ago), reminder once (<= 3 days left in the 14-day window,
 * only after an invitation). review_requests records what was sent; a row
 * is marked only when the email was queued. In-process "running" flag
 * (provider crons pattern); REVIEW_CRONS_ENABLED=false turns it off.
 */
@Injectable()
export class ReviewCronsService {
  private readonly logger = new Logger(ReviewCronsService.name);
  private running = false;

  constructor(
    @InjectRepository(ReservationEntity)
    private readonly reservationRepository: Repository<ReservationEntity>,
    @InjectRepository(ReviewRequestEntity)
    private readonly requestRepository: Repository<ReviewRequestEntity>,
    private readonly reviews: ReviewsService,
    private readonly notifications: ReviewNotificationService,
    private readonly directory: ReviewDirectoryService,
  ) {}

  async guarded<T>(task: () => Promise<T>): Promise<T | null> {
    if (!envs.REVIEW_CRONS_ENABLED) {
      return null;
    }
    if (this.running) {
      this.logger.warn("Review cron still running; tick skipped");
      return null;
    }
    this.running = true;
    try {
      return await task();
    } catch (error) {
      this.logger.error(`Review cron failed: ${errorMessage(error)}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  @Cron("0 10 * * *")
  dailyCron(): Promise<ReviewCronSummary | null> {
    return this.guarded(() => this.run());
  }

  async run(now: Date = new Date()): Promise<ReviewCronSummary> {
    const summary: ReviewCronSummary = {
      invited: 0,
      reminded: 0,
      skipped: 0,
      errors: 0,
    };
    await this.step(STEP.INVITE, now, summary);
    await this.step(STEP.REMIND, now, summary);
    if (summary.invited + summary.reminded + summary.errors > 0) {
      this.logger.log(
        `Review emails: ${summary.invited} invited, ${summary.reminded} reminded, ${summary.errors} errors`,
      );
    }
    return summary;
  }

  /** Candidates of one step with their review / no-show / request state. */
  async candidates(step: Step, today: string): Promise<ReviewCronCandidate[]> {
    const range =
      step === STEP.INVITE
        ? inviteCheckoutRange(today)
        : reminderCheckoutRange(today);
    const reservations = await this.reservationRepository.find({
      where: {
        status: In([...REVIEWABLE_RESERVATION_STATUSES]),
        payment_status: In([...REVIEWABLE_PAYMENT_STATUSES]),
        checkout: Between(range.from, range.to),
      },
      order: { id: "ASC" },
      take: REVIEW_CRON_BATCH,
    });
    const ids = reservations.map(row => row.id);
    if (ids.length === 0) {
      return [];
    }
    const [reviewed, noShows, requests] = await Promise.all([
      this.reviews.reviewedReservations(ids),
      this.reviews.noShowConfirmed(ids),
      this.requestRepository.find({ where: { reservation_id: In(ids) } }),
    ]);
    const requestBy = new Map(
      requests.map(request => [Number(request.reservation_id), request]),
    );
    return reservations.map(reservation => ({
      reservation,
      hasReview: reviewed.has(reservation.id),
      noShowConfirmed: noShows.has(reservation.id),
      request: requestBy.get(reservation.id) ?? null,
    }));
  }

  private async step(
    step: Step,
    now: Date,
    summary: ReviewCronSummary,
  ): Promise<void> {
    const today = this.reviews.today(now);
    const all = await this.candidates(step, today);
    const due = all.filter(candidate =>
      step === STEP.INVITE
        ? shouldInvite(candidate, today)
        : shouldRemind(candidate, today),
    );
    summary.skipped += all.length - due.length;
    if (due.length === 0) {
      return;
    }
    const sites = await this.directory.sites(
      due.map(candidate => candidate.reservation.site_id),
    );
    for (const candidate of due) {
      const reservation = candidate.reservation as ReservationEntity;
      try {
        const window = reviewWindow(reservation.checkout, today);
        const email = await this.notifications.travelerEmail(
          reservation.user_id,
          reservation.guest_email,
        );
        const queued = await this.notifications.sendInvitation(
          step === STEP.INVITE
            ? REVIEW_EMAIL.INVITE_TRAVELER
            : REVIEW_EMAIL.REMINDER_TRAVELER,
          {
            reservation_id: reservation.id,
            site_id: reservation.site_id,
            user_id: reservation.user_id,
            deadline: window.deadline,
            days_left: window.days_left,
          },
          sites.get(reservation.site_id)?.name ?? "",
          email,
        );
        if (!queued) {
          summary.errors += 1;
          continue;
        }
        await this.markSent(step, candidate, now);
        if (step === STEP.INVITE) {
          summary.invited += 1;
        } else {
          summary.reminded += 1;
        }
      } catch (error) {
        summary.errors += 1;
        this.logger.error(
          `Review ${step} for #RES-${reservation.id} failed: ${errorMessage(error)}`,
        );
      }
    }
  }

  private async markSent(
    step: Step,
    candidate: ReviewCronCandidate,
    now: Date,
  ): Promise<void> {
    const { reservation } = candidate;
    const existing = await this.requestRepository.findOne({
      where: { reservation_id: reservation.id },
    });
    const row = this.requestRepository.create({
      ...existing,
      reservation_id: reservation.id,
      site_id: reservation.site_id,
      user_id: reservation.user_id,
      ...(step === STEP.INVITE ? { invited_at: now } : { reminded_at: now }),
    });
    await this.requestRepository.save(row);
  }
}
