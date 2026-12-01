import type { SiteReviewEntity } from "../entities/site-review.entity";
import type { SiteReviewReportEntity } from "../entities/site-review-report.entity";

import { Injectable, Logger } from "@nestjs/common";

import { MailQueueService } from "../../mail/mail-queue.service";
import { resolveIncidentHostEmail } from "../../reservations/services/reservation-incident-notification.service";
import { bookingAdminRecipients } from "../../shared/configs/envs";
import {
  buildReviewEmail,
  REVIEW_EMAIL,
  type ReviewEmailPayload,
  type ReviewEmailType,
  resolveReviewRecipient,
  reviewAdminUrl,
  reviewHostUrl,
  reviewTravelerUrl,
} from "../utils/review-email.util";
import { ReviewDirectoryService } from "./review-directory.service";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonEmpty(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === ""
    ? null
    : value.trim();
}

export interface ReviewInvitationTarget {
  reservation_id: number;
  site_id: number;
  user_id: number;
  guest_email?: string | null;
  deadline: string;
  days_left: number;
}

/**
 * Review emails through the mail queue. Best effort: never throws; returns
 * whether something was queued (the cron only marks a request sent when
 * the email was queued).
 */
@Injectable()
export class ReviewNotificationService {
  private readonly logger = new Logger(ReviewNotificationService.name);

  constructor(
    private readonly mailQueue: MailQueueService,
    private readonly directory: ReviewDirectoryService,
  ) {}

  async send(type: ReviewEmailType, payload: ReviewEmailPayload): Promise<boolean> {
    try {
      const built = buildReviewEmail(type, payload);
      if (!built) {
        this.logger.warn(
          `Review email ${type} skipped for #RES-${payload.reservation_id}: missing recipient`,
        );
        return false;
      }
      const result = await this.mailQueue.enqueue(resolveReviewRecipient(built));
      return result.queued;
    } catch (error) {
      this.logger.error(
        `Review email ${type} failed for #RES-${payload.reservation_id}: ${errorMessage(error)}`,
      );
      return false;
    }
  }

  /** Traveler email: legacy profile email, else reservation.guest_email. */
  async travelerEmail(
    userId: number,
    guestEmail?: string | null,
  ): Promise<string> {
    const profile = await this.directory.profile(userId);
    return nonEmpty(profile?.email) ?? nonEmpty(guestEmail) ?? "";
  }

  async sendInvitation(
    type:
      | typeof REVIEW_EMAIL.INVITE_TRAVELER
      | typeof REVIEW_EMAIL.REMINDER_TRAVELER,
    target: ReviewInvitationTarget,
    siteName: string,
    email: string,
  ): Promise<boolean> {
    return this.send(type, {
      to: email,
      site_name: siteName,
      reservation_id: target.reservation_id,
      deadline: target.deadline,
      days_left: target.days_left,
      link: reviewTravelerUrl(target.reservation_id),
    });
  }

  /** New review → host (booking site, or claimed provider site). */
  async notifyNewReview(review: SiteReviewEntity): Promise<void> {
    try {
      const site = await this.directory.site(review.site_id);
      const hostEmail = resolveIncidentHostEmail(site);
      if (hostEmail === "") {
        return;
      }
      await this.send(REVIEW_EMAIL.NEW_REVIEW_HOST, {
        to: hostEmail,
        site_name: nonEmpty(site?.name) ?? "",
        reservation_id: review.reservation_id,
        review_id: review.id,
        traveler_name: review.author_display,
        rating_overall: review.rating_overall,
        title: review.title ?? null,
        body: review.body,
        link: reviewHostUrl(review.id),
      });
    } catch (error) {
      this.logger.error(
        `Review ${review.id}: host email failed: ${errorMessage(error)}`,
      );
    }
  }

  /** Host replied → traveler. */
  async notifyReply(
    review: SiteReviewEntity,
    guestEmail?: string | null,
  ): Promise<void> {
    try {
      const [site, email] = await Promise.all([
        this.directory.site(review.site_id),
        this.travelerEmail(review.user_id, guestEmail),
      ]);
      await this.send(REVIEW_EMAIL.REPLY_TRAVELER, {
        to: email,
        site_name: nonEmpty(site?.name) ?? "",
        reservation_id: review.reservation_id,
        review_id: review.id,
        reply: review.host_reply ?? null,
        link: reviewTravelerUrl(review.reservation_id),
      });
    } catch (error) {
      this.logger.error(
        `Review ${review.id}: reply email failed: ${errorMessage(error)}`,
      );
    }
  }

  /** Report → V4P (BOOKING_ADMIN_EMAILS). */
  async notifyReport(
    review: SiteReviewEntity,
    report: SiteReviewReportEntity,
  ): Promise<void> {
    try {
      const site = await this.directory.site(review.site_id);
      await this.send(REVIEW_EMAIL.REPORTED_ADMIN, {
        to: bookingAdminRecipients(),
        site_name: nonEmpty(site?.name) ?? `Alojamiento #${review.site_id}`,
        reservation_id: review.reservation_id,
        review_id: review.id,
        title: review.title ?? null,
        body: review.body,
        report_reason: report.reason,
        report_detail: report.detail ?? null,
        reporter_label:
          report.reporter_type === "host"
            ? "El alojamiento"
            : `Usuario #${report.reporter_user_id ?? ""}`,
        link: reviewAdminUrl(review.id),
      });
    } catch (error) {
      this.logger.error(
        `Review ${review.id}: report email failed: ${errorMessage(error)}`,
      );
    }
  }
}
