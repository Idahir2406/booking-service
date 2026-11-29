/**
 * Reviews (reseñas, 2026-11-27). Only travelers with a paid v4p reservation
 * whose checkout has passed can review it (booking and provider sites; legacy
 * sites have no v4p reservations). Published immediately; V4P can hide /
 * unhide from admino. One review per reservation, one public host reply.
 */

/** Days after checkout the traveler can still write the review (inclusive). */
export const REVIEW_WINDOW_DAYS = 14;
/** Reminder email when this many days (or fewer) remain in the window. */
export const REVIEW_REMINDER_DAYS_BEFORE = 3;
/**
 * Invitation email: stays whose checkout was today or up to this many days
 * ago (daily cron; a missed tick still invites, a deploy never backfills the
 * whole window).
 */
export const REVIEW_INVITE_LOOKBACK_DAYS = 2;
/** Max reservations per cron step (invite / reminder). */
export const REVIEW_CRON_BATCH = 200;
export const REVIEW_TIMEZONE = "Europe/Madrid";

export const REVIEW_LIMITS = {
  BODY_MIN: 30,
  BODY_MAX: 2000,
  TITLE_MAX: 120,
  REPLY_MIN: 2,
  REPLY_MAX: 1500,
  REPORT_DETAIL_MAX: 1000,
  /** "other" needs a short explanation. */
  REPORT_OTHER_DETAIL_MIN: 10,
  MODERATION_NOTE_MAX: 1000,
  RATING_MIN: 1,
  RATING_MAX: 5,
  PUBLIC_PAGE_MAX: 20,
  PUBLIC_PAGE_DEFAULT: 5,
  LIST_PAGE_MAX: 50,
  SUMMARIES_MAX_SITES: 60,
  /** Pages load offset + limit + 1 rows: keep offsets small. */
  MAX_OFFSET: 500,
} as const;

/** Rating columns of site_reviews (overall + per criterion). */
export const REVIEW_CRITERIA = {
  OVERALL: "rating_overall",
  DOG_TREATMENT: "rating_dog_treatment",
  DOG_FACILITIES: "rating_dog_facilities",
  CLEANLINESS: "rating_cleanliness",
  LOCATION: "rating_location",
  VALUE: "rating_value",
} as const;

export type ReviewCriterion =
  (typeof REVIEW_CRITERIA)[keyof typeof REVIEW_CRITERIA];

export const REVIEW_CRITERIA_LIST: readonly ReviewCriterion[] =
  Object.values(REVIEW_CRITERIA);

export const REVIEW_STATUS = {
  PUBLISHED: "published",
  HIDDEN: "hidden",
} as const;

export type ReviewStatus = (typeof REVIEW_STATUS)[keyof typeof REVIEW_STATUS];

export const REVIEW_STATUSES: readonly ReviewStatus[] =
  Object.values(REVIEW_STATUS);

export const REVIEW_REPORT_REASON = {
  OFFENSIVE: "offensive",
  FALSE_INFORMATION: "false_information",
  PERSONAL_DATA: "personal_data",
  NOT_A_REAL_STAY: "not_a_real_stay",
  SPAM: "spam",
  OTHER: "other",
} as const;

export type ReviewReportReason =
  (typeof REVIEW_REPORT_REASON)[keyof typeof REVIEW_REPORT_REASON];

export const REVIEW_REPORT_REASONS: readonly ReviewReportReason[] =
  Object.values(REVIEW_REPORT_REASON);

export const REVIEW_REPORTER = {
  HOST: "host",
  USER: "user",
} as const;

export type ReviewReporter =
  (typeof REVIEW_REPORTER)[keyof typeof REVIEW_REPORTER];

export const REVIEW_REPORT_STATUS = {
  OPEN: "open",
  /** V4P hid the review. */
  ACTIONED: "actioned",
  /** V4P kept the review published. */
  DISMISSED: "dismissed",
} as const;

export type ReviewReportStatus =
  (typeof REVIEW_REPORT_STATUS)[keyof typeof REVIEW_REPORT_STATUS];

export const REVIEW_MODERATION_ACTION = {
  HIDE: "hide",
  UNHIDE: "unhide",
  DISMISS_REPORTS: "dismiss_reports",
  HIDE_REPLY: "hide_reply",
  SHOW_REPLY: "show_reply",
} as const;

export type ReviewModerationAction =
  (typeof REVIEW_MODERATION_ACTION)[keyof typeof REVIEW_MODERATION_ACTION];

/** Why a reservation cannot be reviewed (stable codes for the panel). */
export const REVIEW_INELIGIBLE = {
  NOT_OWNER: "review_not_owner",
  CANCELLED: "review_reservation_cancelled",
  NOT_PAID: "review_reservation_not_paid",
  NO_SHOW: "review_reservation_no_show",
  CHECKOUT_NOT_PASSED: "review_checkout_not_passed",
  WINDOW_CLOSED: "review_window_closed",
  ALREADY_REVIEWED: "review_already_exists",
} as const;

export type ReviewIneligibleReason =
  (typeof REVIEW_INELIGIBLE)[keyof typeof REVIEW_INELIGIBLE];

export const REVIEW_ERROR = {
  NOT_FOUND: "review_not_found",
  INVALID_RATING: "review_rating_invalid",
  INVALID_BODY: "review_body_invalid",
  INVALID_TITLE: "review_title_invalid",
  HIDDEN: "review_hidden",
  ALREADY_REPLIED: "review_already_replied",
  INVALID_REPLY: "review_reply_invalid",
  ALREADY_REPORTED: "review_already_reported",
  INVALID_REPORT: "review_report_invalid",
  OWN_REVIEW: "review_cannot_report_own",
  NOT_HIDDEN: "review_not_hidden",
  ALREADY_HIDDEN: "review_already_hidden",
  NO_REPLY: "review_no_reply",
  NO_OPEN_REPORTS: "review_no_open_reports",
  FORBIDDEN: "review_forbidden",
  INVALID_SITE_IDS: "review_site_ids_invalid",
} as const;

/** Statuses / payment statuses of a reservation that was a real, paid stay. */
export const REVIEWABLE_RESERVATION_STATUSES = [
  "confirmed",
  "finalized",
] as const;
export const REVIEWABLE_PAYMENT_STATUSES = [
  "paid",
  "partially_refunded",
] as const;

/** reservation_events.event_type written when V4P confirms a no-show. */
export const NO_SHOW_CONFIRMED_EVENT = "no_show_confirmed";

export const REVIEW_ADMIN_FILTER = {
  ALL: "all",
  REPORTED: "reported",
  HIDDEN: "hidden",
  PUBLISHED: "published",
} as const;

export type ReviewAdminFilter =
  (typeof REVIEW_ADMIN_FILTER)[keyof typeof REVIEW_ADMIN_FILTER];

export const REVIEW_HOST_FILTER = {
  ALL: "all",
  UNANSWERED: "unanswered",
} as const;

export type ReviewHostFilter =
  (typeof REVIEW_HOST_FILTER)[keyof typeof REVIEW_HOST_FILTER];
