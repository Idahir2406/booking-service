import type { ReviewModerationLogEntry } from "../entities/site-review.entity";

import {
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { type FindOptionsWhere, Not, Repository } from "typeorm";

import {
  REVIEW_ADMIN_FILTER,
  REVIEW_ERROR,
  REVIEW_MODERATION_ACTION,
  REVIEW_REPORT_STATUS,
  REVIEW_STATUS,
  type ReviewAdminFilter,
  type ReviewModerationAction,
  type ReviewReportStatus,
} from "../domain/review.constants";
import { SiteReviewEntity } from "../entities/site-review.entity";
import { SiteReviewReportEntity } from "../entities/site-review-report.entity";
import {
  type AdminReviewView,
  pageOf,
  type ReviewReportView,
  toAdminReview,
  toReportView,
} from "../utils/review-view.util";
import { ReviewDirectoryService } from "./review-directory.service";
import { ReviewStatsService } from "./review-stats.service";

export interface AdminReviewListInput {
  filter: ReviewAdminFilter;
  site_id?: number;
  limit: number;
  offset: number;
}

export interface AdminReviewCounters {
  reported: number;
  hidden: number;
}

export interface AdminReviewList {
  items: AdminReviewView[];
  has_more: boolean;
  limit: number;
  offset: number;
  counters: AdminReviewCounters;
}

export interface AdminReviewDetail {
  review: AdminReviewView;
  reports: ReviewReportView[];
  moderation_log: ReviewModerationLogEntry[];
}

export interface ModerationActor {
  name: string | null;
}

function trimNote(note: string | undefined | null): string | null {
  const value = (note ?? "").trim();
  return value === "" ? null : value;
}

/**
 * admino side (2026-11-27): list (reported first), detail with reports,
 * hide / unhide (stats recomputed), dismiss reports, hide / show the host
 * reply. Every step is appended to site_reviews.moderation_log.
 */
@Injectable()
export class ReviewsAdminService {
  constructor(
    @InjectRepository(SiteReviewEntity)
    private readonly reviewRepository: Repository<SiteReviewEntity>,
    @InjectRepository(SiteReviewReportEntity)
    private readonly reportRepository: Repository<SiteReviewReportEntity>,
    private readonly stats: ReviewStatsService,
    private readonly directory: ReviewDirectoryService,
  ) {}

  async list(input: AdminReviewListInput): Promise<AdminReviewList> {
    const base: FindOptionsWhere<SiteReviewEntity> = input.site_id
      ? { site_id: input.site_id }
      : {};
    let where: FindOptionsWhere<SiteReviewEntity> = base;
    let order: Record<string, "ASC" | "DESC"> = {
      reports_open: "DESC",
      id: "DESC",
    };
    if (input.filter === REVIEW_ADMIN_FILTER.REPORTED) {
      where = { ...base, reports_open: Not(0) };
      order = { last_reported_at: "DESC", id: "DESC" };
    } else if (input.filter === REVIEW_ADMIN_FILTER.HIDDEN) {
      where = { ...base, status: REVIEW_STATUS.HIDDEN };
      order = { id: "DESC" };
    } else if (input.filter === REVIEW_ADMIN_FILTER.PUBLISHED) {
      where = { ...base, status: REVIEW_STATUS.PUBLISHED };
    }
    const [rows, reported, hidden] = await Promise.all([
      this.reviewRepository.find({
        where,
        order,
        take: input.offset + input.limit + 1,
      }),
      this.reviewRepository.count({ where: { ...base, reports_open: Not(0) } }),
      this.reviewRepository.count({
        where: { ...base, status: REVIEW_STATUS.HIDDEN },
      }),
    ]);
    const page = pageOf(rows, input.limit, input.offset);
    const sites = await this.directory.sites(page.rows.map(r => r.site_id));
    return {
      items: page.rows.map(review =>
        toAdminReview(review, sites.get(review.site_id)?.name ?? null),
      ),
      has_more: page.has_more,
      limit: input.limit,
      offset: input.offset,
      counters: { reported, hidden },
    };
  }

  async detail(reviewId: number): Promise<AdminReviewDetail> {
    const review = await this.load(reviewId);
    const [reports, site] = await Promise.all([
      this.reportRepository.find({
        where: { review_id: review.id },
        order: { id: "DESC" },
      }),
      this.directory.site(review.site_id),
    ]);
    return {
      review: toAdminReview(review, site?.name ?? null),
      reports: reports.map(report => toReportView(report)),
      moderation_log: review.moderation_log ?? [],
    };
  }

  async hide(
    reviewId: number,
    note: string | undefined,
    actor: ModerationActor | null,
    now: Date = new Date(),
  ): Promise<AdminReviewDetail> {
    const review = await this.load(reviewId);
    if (review.status === REVIEW_STATUS.HIDDEN) {
      throw new ConflictException(REVIEW_ERROR.ALREADY_HIDDEN);
    }
    const text = trimNote(note);
    await this.resolveOpenReports(
      review.id,
      REVIEW_REPORT_STATUS.ACTIONED,
      actor,
      now,
    );
    await this.reviewRepository.update(
      { id: review.id },
      {
        status: REVIEW_STATUS.HIDDEN,
        hidden_at: now,
        hidden_by: actor?.name ?? null,
        hidden_note: text,
        reports_open: 0,
        moderation_log: this.appendLog(
          review,
          REVIEW_MODERATION_ACTION.HIDE,
          actor,
          text,
          now,
        ),
      },
    );
    await this.stats.recompute(review.site_id);
    return this.detail(review.id);
  }

  async unhide(
    reviewId: number,
    note: string | undefined,
    actor: ModerationActor | null,
    now: Date = new Date(),
  ): Promise<AdminReviewDetail> {
    const review = await this.load(reviewId);
    if (review.status !== REVIEW_STATUS.HIDDEN) {
      throw new ConflictException(REVIEW_ERROR.NOT_HIDDEN);
    }
    await this.reviewRepository.update(
      { id: review.id },
      {
        status: REVIEW_STATUS.PUBLISHED,
        hidden_at: null,
        hidden_by: null,
        hidden_note: null,
        moderation_log: this.appendLog(
          review,
          REVIEW_MODERATION_ACTION.UNHIDE,
          actor,
          trimNote(note),
          now,
        ),
      },
    );
    await this.stats.recompute(review.site_id);
    return this.detail(review.id);
  }

  /** Keeps the review published and closes its open reports. */
  async dismissReports(
    reviewId: number,
    note: string | undefined,
    actor: ModerationActor | null,
    now: Date = new Date(),
  ): Promise<AdminReviewDetail> {
    const review = await this.load(reviewId);
    const closed = await this.resolveOpenReports(
      review.id,
      REVIEW_REPORT_STATUS.DISMISSED,
      actor,
      now,
    );
    if (closed === 0) {
      throw new ConflictException(REVIEW_ERROR.NO_OPEN_REPORTS);
    }
    await this.reviewRepository.update(
      { id: review.id },
      {
        reports_open: 0,
        moderation_log: this.appendLog(
          review,
          REVIEW_MODERATION_ACTION.DISMISS_REPORTS,
          actor,
          trimNote(note),
          now,
        ),
      },
    );
    return this.detail(review.id);
  }

  async setReplyVisibility(
    reviewId: number,
    visibility: "hidden" | "visible",
    note: string | undefined,
    actor: ModerationActor | null,
    now: Date = new Date(),
  ): Promise<AdminReviewDetail> {
    const review = await this.load(reviewId);
    if (!review.host_reply) {
      throw new ConflictException(REVIEW_ERROR.NO_REPLY);
    }
    const hidden = visibility === "hidden";
    await this.reviewRepository.update(
      { id: review.id },
      {
        host_reply_hidden: hidden ? 1 : 0,
        moderation_log: this.appendLog(
          review,
          hidden
            ? REVIEW_MODERATION_ACTION.HIDE_REPLY
            : REVIEW_MODERATION_ACTION.SHOW_REPLY,
          actor,
          trimNote(note),
          now,
        ),
      },
    );
    return this.detail(review.id);
  }

  private async load(reviewId: number): Promise<SiteReviewEntity> {
    const review = await this.reviewRepository.findOne({
      where: { id: reviewId },
    });
    if (!review) {
      throw new NotFoundException(REVIEW_ERROR.NOT_FOUND);
    }
    return review;
  }

  private async resolveOpenReports(
    reviewId: number,
    status: ReviewReportStatus,
    actor: ModerationActor | null,
    now: Date,
  ): Promise<number> {
    const result = await this.reportRepository.update(
      { review_id: reviewId, status: REVIEW_REPORT_STATUS.OPEN },
      { status, resolved_at: now, resolved_by: actor?.name ?? null },
    );
    return Number(result.affected ?? 0);
  }

  private appendLog(
    review: SiteReviewEntity,
    action: ReviewModerationAction,
    actor: ModerationActor | null,
    note: string | null,
    now: Date,
  ): ReviewModerationLogEntry[] {
    return [
      ...(review.moderation_log ?? []),
      { action, at: now.toISOString(), by: actor?.name ?? null, note },
    ];
  }
}
