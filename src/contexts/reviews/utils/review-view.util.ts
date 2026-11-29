import type { SiteReviewEntity } from "../entities/site-review.entity";
import type { SiteReviewReportEntity } from "../entities/site-review-report.entity";
import type { SiteReviewStatsEntity } from "../entities/site-review-stats.entity";

import { toIsoDay } from "../../ical/domain/ical-dates";
import { REVIEW_STATUS, type ReviewStatus } from "../domain/review.constants";
import { stayMonth } from "./review-rules.util";

/** Response shapes (flat; nested objects get their own interface). */

export interface ReviewRatingsView {
  overall: number;
  dog_treatment: number;
  dog_facilities: number;
  cleanliness: number;
  location: number;
  value: number;
}

export interface ReviewReplyView {
  body: string;
  replied_at: string | null;
}

export interface PublicReviewView {
  id: number;
  author: string;
  dog_summary: string | null;
  stay_month: string;
  ratings: ReviewRatingsView;
  title: string | null;
  body: string;
  created_at: string;
  reply: ReviewReplyView | null;
}

export interface HostReviewView extends PublicReviewView {
  status: ReviewStatus;
  reservation_id: number;
  checkin: string;
  checkout: string;
  can_reply: boolean;
  reply_hidden: boolean;
  /** The host already reported it (a "Denunciada" label, no second report). */
  reported_by_host: boolean;
}

export interface TravelerReviewView extends PublicReviewView {
  status: ReviewStatus;
  reservation_id: number;
  site_id: number;
  site_name: string | null;
}

export interface AdminReviewView extends HostReviewView {
  site_id: number;
  site_name: string | null;
  user_id: number;
  source: string;
  reports_open: number;
  last_reported_at: string | null;
  hidden_at: string | null;
  hidden_by: string | null;
  hidden_note: string | null;
}

export interface ReviewReportView {
  id: number;
  reporter_type: string;
  reporter_site_id: number | null;
  reporter_user_id: number | null;
  reason: string;
  detail: string | null;
  status: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
}

export interface ReviewCriteriaAverages {
  dog_treatment: number | null;
  dog_facilities: number | null;
  cleanliness: number | null;
  location: number | null;
  value: number | null;
}

export interface ReviewSummaryView {
  site_id: number;
  count: number;
  average: number | null;
  criteria: ReviewCriteriaAverages;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function ratings(review: SiteReviewEntity): ReviewRatingsView {
  return {
    overall: Number(review.rating_overall),
    dog_treatment: Number(review.rating_dog_treatment),
    dog_facilities: Number(review.rating_dog_facilities),
    cleanliness: Number(review.rating_cleanliness),
    location: Number(review.rating_location),
    value: Number(review.rating_value),
  };
}

/** Public reply: only when present and not hidden by V4P. */
function publicReply(review: SiteReviewEntity): ReviewReplyView | null {
  if (!review.host_reply || Number(review.host_reply_hidden) === 1) {
    return null;
  }
  return { body: review.host_reply, replied_at: iso(review.host_replied_at) };
}

export function toPublicReview(review: SiteReviewEntity): PublicReviewView {
  return {
    id: review.id,
    author: review.author_display,
    dog_summary: review.dog_summary ?? null,
    stay_month: stayMonth(review.checkout),
    ratings: ratings(review),
    title: review.title ?? null,
    body: review.body,
    created_at: iso(review.created_at) ?? "",
    reply: publicReply(review),
  };
}

export function toHostReview(
  review: SiteReviewEntity,
  reportedByHost: boolean,
): HostReviewView {
  const hasReply = Boolean(review.host_reply);
  return {
    ...toPublicReview(review),
    // The host sees its own reply even when V4P hid it (flagged).
    reply: hasReply
      ? {
          body: review.host_reply ?? "",
          replied_at: iso(review.host_replied_at),
        }
      : null,
    status: review.status,
    reservation_id: review.reservation_id,
    checkin: toIsoDay(review.checkin),
    checkout: toIsoDay(review.checkout),
    can_reply: !hasReply && review.status === REVIEW_STATUS.PUBLISHED,
    reply_hidden: Number(review.host_reply_hidden) === 1,
    reported_by_host: reportedByHost,
  };
}

export function toTravelerReview(
  review: SiteReviewEntity,
  siteName: string | null,
): TravelerReviewView {
  return {
    ...toPublicReview(review),
    status: review.status,
    reservation_id: review.reservation_id,
    site_id: review.site_id,
    site_name: siteName,
  };
}

export function toAdminReview(
  review: SiteReviewEntity,
  siteName: string | null,
): AdminReviewView {
  return {
    ...toHostReview(review, false),
    site_id: review.site_id,
    site_name: siteName,
    user_id: review.user_id,
    source: review.source,
    reports_open: Number(review.reports_open ?? 0),
    last_reported_at: iso(review.last_reported_at),
    hidden_at: iso(review.hidden_at),
    hidden_by: review.hidden_by ?? null,
    hidden_note: review.hidden_note ?? null,
  };
}

export function toReportView(report: SiteReviewReportEntity): ReviewReportView {
  return {
    id: report.id,
    reporter_type: report.reporter_type,
    reporter_site_id: report.reporter_site_id ?? null,
    reporter_user_id: report.reporter_user_id ?? null,
    reason: report.reason,
    detail: report.detail ?? null,
    status: report.status,
    created_at: iso(report.created_at) ?? "",
    resolved_at: iso(report.resolved_at),
    resolved_by: report.resolved_by ?? null,
  };
}

function num(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function toSummary(
  siteId: number,
  stats: SiteReviewStatsEntity | null,
): ReviewSummaryView {
  const count = Number(stats?.review_count ?? 0);
  return {
    site_id: siteId,
    count,
    average: count > 0 ? num(stats?.avg_overall) : null,
    criteria: {
      dog_treatment: count > 0 ? num(stats?.avg_dog_treatment) : null,
      dog_facilities: count > 0 ? num(stats?.avg_dog_facilities) : null,
      cleanliness: count > 0 ? num(stats?.avg_cleanliness) : null,
      location: count > 0 ? num(stats?.avg_location) : null,
      value: count > 0 ? num(stats?.avg_value) : null,
    },
  };
}

/**
 * Page of rows loaded with take = offset + limit + 1 (no skip, no COUNT):
 * offsets stay small (REVIEW_LIMITS.MAX_OFFSET) and has_more is exact.
 */
export function pageOf<T>(
  rows: readonly T[],
  limit: number,
  offset: number,
): { rows: T[]; has_more: boolean } {
  const rest = rows.slice(offset);
  return { rows: rest.slice(0, limit), has_more: rest.length > limit };
}

