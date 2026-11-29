import { addDays, toIsoDay } from "../../ical/domain/ical-dates";
import {
  REVIEW_CRITERIA_LIST,
  REVIEW_ERROR,
  REVIEW_INELIGIBLE,
  REVIEW_INVITE_LOOKBACK_DAYS,
  REVIEW_LIMITS,
  REVIEW_REMINDER_DAYS_BEFORE,
  REVIEW_REPORT_REASON,
  REVIEW_REPORT_REASONS,
  REVIEW_WINDOW_DAYS,
  REVIEWABLE_PAYMENT_STATUSES,
  REVIEWABLE_RESERVATION_STATUSES,
  type ReviewCriterion,
  type ReviewIneligibleReason,
  type ReviewReportReason,
} from "../domain/review.constants";

/**
 * Pure review rules (2026-11-27). Days are local Europe/Madrid YYYY-MM-DD:
 * - Reviewable: reservation.user_id is the traveler, status confirmed or
 *   finalized (never cancelled / pending), payment paid or partially
 *   refunded, no confirmed no-show, today >= checkout and
 *   today <= checkout + REVIEW_WINDOW_DAYS, no review yet.
 * - Same rules for booking and provider (source = nuitee) reservations.
 */

export interface ReviewableReservation {
  id: number;
  user_id: number;
  site_id: number;
  status: string;
  payment_status: string;
  checkin: string | Date;
  checkout: string | Date;
}

export interface ReviewEligibilityInput {
  reservation: ReviewableReservation;
  userId: number;
  today: string;
  hasReview: boolean;
  noShowConfirmed: boolean;
}

export interface ReviewWindow {
  /** Checkout day (first reviewable day). */
  opens_on: string;
  /** Last day the review can be written (inclusive). */
  deadline: string;
  /** Days left including today (0 = closed or not open yet). */
  days_left: number;
}

export interface ReviewEligibility extends ReviewWindow {
  eligible: boolean;
  reason: ReviewIneligibleReason | null;
}

/** Whole days from `from` to `to` (YYYY-MM-DD, UTC arithmetic). */
export function daysBetween(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86_400_000);
}

export function reviewWindow(
  checkout: string | Date,
  today: string,
): ReviewWindow {
  const opensOn = toIsoDay(checkout);
  const deadline = addDays(opensOn, REVIEW_WINDOW_DAYS);
  const open = today >= opensOn && today <= deadline;
  return {
    opens_on: opensOn,
    deadline,
    days_left: open ? daysBetween(today, deadline) + 1 : 0,
  };
}

export function evaluateReviewEligibility(
  input: ReviewEligibilityInput,
): ReviewEligibility {
  const { reservation, today } = input;
  const window = reviewWindow(reservation.checkout, today);
  const fail = (reason: ReviewIneligibleReason): ReviewEligibility => ({
    ...window,
    eligible: false,
    reason,
  });
  if (Number(reservation.user_id) !== input.userId || input.userId < 1) {
    return fail(REVIEW_INELIGIBLE.NOT_OWNER);
  }
  if (reservation.status === "cancelled") {
    return fail(REVIEW_INELIGIBLE.CANCELLED);
  }
  if (
    !(REVIEWABLE_RESERVATION_STATUSES as readonly string[]).includes(
      reservation.status,
    ) ||
    !(REVIEWABLE_PAYMENT_STATUSES as readonly string[]).includes(
      reservation.payment_status,
    )
  ) {
    return fail(REVIEW_INELIGIBLE.NOT_PAID);
  }
  if (input.noShowConfirmed) {
    return fail(REVIEW_INELIGIBLE.NO_SHOW);
  }
  if (input.hasReview) {
    return fail(REVIEW_INELIGIBLE.ALREADY_REVIEWED);
  }
  if (today < window.opens_on) {
    return fail(REVIEW_INELIGIBLE.CHECKOUT_NOT_PASSED);
  }
  if (today > window.deadline) {
    return fail(REVIEW_INELIGIBLE.WINDOW_CLOSED);
  }
  return { ...window, eligible: true, reason: null };
}

/** Checkout range [from, to] of the stays still inside the window today. */
export function openWindowCheckoutRange(today: string): {
  from: string;
  to: string;
} {
  return { from: addDays(today, -REVIEW_WINDOW_DAYS), to: today };
}

// ---------------------------------------------------------------- input

export type ReviewRatings = Record<ReviewCriterion, number>;

export interface ReviewInput {
  ratings: Partial<Record<ReviewCriterion, unknown>>;
  title?: unknown;
  body: unknown;
}

export interface NormalizedReviewInput {
  ratings: ReviewRatings;
  title: string | null;
  body: string;
}

export type ReviewInputResult =
  | { ok: true; value: NormalizedReviewInput }
  | { ok: false; error: string };

function textLength(value: string): number {
  return [...value].length;
}

/** Collapses whitespace runs inside lines and trims (keeps line breaks). */
export function cleanText(value: string): string {
  return value
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map(line => line.replaceAll(/[ \t]+/g, " ").trim())
    .join("\n")
    .replaceAll(/\n{3,}/g, "\n\n")
    .trim();
}

export function isValidRating(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= REVIEW_LIMITS.RATING_MIN &&
    value <= REVIEW_LIMITS.RATING_MAX
  );
}

/** Defense in depth behind the DTO: every criterion 1-5, body 30-2000. */
export function validateReviewInput(input: ReviewInput): ReviewInputResult {
  const ratings = {} as ReviewRatings;
  for (const criterion of REVIEW_CRITERIA_LIST) {
    const value = input.ratings[criterion];
    if (!isValidRating(value)) {
      return { ok: false, error: REVIEW_ERROR.INVALID_RATING };
    }
    ratings[criterion] = value;
  }
  if (typeof input.body !== "string") {
    return { ok: false, error: REVIEW_ERROR.INVALID_BODY };
  }
  const body = cleanText(input.body);
  const bodyLength = textLength(body);
  if (
    bodyLength < REVIEW_LIMITS.BODY_MIN ||
    bodyLength > REVIEW_LIMITS.BODY_MAX
  ) {
    return { ok: false, error: REVIEW_ERROR.INVALID_BODY };
  }
  let title: string | null = null;
  if (input.title !== undefined && input.title !== null) {
    if (typeof input.title !== "string") {
      return { ok: false, error: REVIEW_ERROR.INVALID_TITLE };
    }
    const cleaned = cleanText(input.title).replaceAll("\n", " ");
    if (textLength(cleaned) > REVIEW_LIMITS.TITLE_MAX) {
      return { ok: false, error: REVIEW_ERROR.INVALID_TITLE };
    }
    title = cleaned === "" ? null : cleaned;
  }
  return { ok: true, value: { ratings, title, body } };
}

export function validateReplyBody(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const body = cleanText(value);
  const length = textLength(body);
  return length >= REVIEW_LIMITS.REPLY_MIN && length <= REVIEW_LIMITS.REPLY_MAX
    ? body
    : null;
}

export interface NormalizedReport {
  reason: ReviewReportReason;
  detail: string | null;
}

export function validateReport(
  reason: unknown,
  detail: unknown,
): NormalizedReport | null {
  if (
    typeof reason !== "string" ||
    !(REVIEW_REPORT_REASONS as readonly string[]).includes(reason)
  ) {
    return null;
  }
  let text: string | null = null;
  if (detail !== undefined && detail !== null) {
    if (typeof detail !== "string") {
      return null;
    }
    const cleaned = cleanText(detail);
    if (textLength(cleaned) > REVIEW_LIMITS.REPORT_DETAIL_MAX) {
      return null;
    }
    text = cleaned === "" ? null : cleaned;
  }
  if (
    reason === REVIEW_REPORT_REASON.OTHER &&
    textLength(text ?? "") < REVIEW_LIMITS.REPORT_OTHER_DETAIL_MIN
  ) {
    return null;
  }
  return { reason: reason as ReviewReportReason, detail: text };
}

// ---------------------------------------------------------------- display

function capitalize(word: string): string {
  const lower = word.toLocaleLowerCase("es-ES");
  return lower.charAt(0).toLocaleUpperCase("es-ES") + lower.slice(1);
}

/** "maría garcía lópez" → "María G."; one word → "María"; empty → "Viajero". */
export function reviewAuthorDisplay(name: string | null | undefined): string {
  const words = (name ?? "")
    .replaceAll(/[^\p{L}\p{M}' -]/gu, " ")
    .split(/\s+/)
    .filter(word => word !== "" && word !== "-" && word !== "'");
  if (words.length === 0) {
    return "Viajero";
  }
  const first = capitalize(words[0]).slice(0, 40);
  if (words.length === 1) {
    return first;
  }
  const initial = [...words[1]][0]?.toLocaleUpperCase("es-ES") ?? "";
  return initial === "" ? first : `${first} ${initial}.`;
}

export interface ReviewDogInput {
  size?: { name?: unknown } | null;
}

/** "Viajó con 1 perro mediano" / "Viajó con 2 perros (mediano, grande)". */
export function reviewDogSummary(
  dogs: readonly ReviewDogInput[] | null,
  pets: number | null | undefined,
): string | null {
  const list = dogs ?? [];
  const count = list.length > 0 ? list.length : Math.max(0, Number(pets ?? 0));
  if (!Number.isFinite(count) || count < 1) {
    return null;
  }
  const sizes = list
    .map(dog =>
      dog.size && typeof dog.size.name === "string"
        ? dog.size.name.trim().toLocaleLowerCase("es-ES")
        : "",
    )
    .filter(size => size !== "");
  if (count === 1) {
    return sizes.length === 1
      ? `Viajó con 1 perro ${sizes[0]}`.slice(0, 160)
      : "Viajó con 1 perro";
  }
  const base = `Viajó con ${count} perros`;
  return sizes.length === count
    ? `${base} (${sizes.join(", ")})`.slice(0, 160)
    : base;
}

// ---------------------------------------------------------------- stats

export type ReviewRatingsRow = Record<ReviewCriterion, number | string>;

export interface ReviewStatsValues {
  review_count: number;
  avg_overall: number | null;
  avg_dog_treatment: number | null;
  avg_dog_facilities: number | null;
  avg_cleanliness: number | null;
  avg_location: number | null;
  avg_value: number | null;
}

const AVG_KEY: Record<ReviewCriterion, keyof ReviewStatsValues> = {
  rating_overall: "avg_overall",
  rating_dog_treatment: "avg_dog_treatment",
  rating_dog_facilities: "avg_dog_facilities",
  rating_cleanliness: "avg_cleanliness",
  rating_location: "avg_location",
  rating_value: "avg_value",
};

/** Averages (2 decimals) of the published reviews; null when none. */
export function computeReviewStats(
  rows: readonly ReviewRatingsRow[],
): ReviewStatsValues {
  const stats: ReviewStatsValues = {
    review_count: rows.length,
    avg_overall: null,
    avg_dog_treatment: null,
    avg_dog_facilities: null,
    avg_cleanliness: null,
    avg_location: null,
    avg_value: null,
  };
  if (rows.length === 0) {
    return stats;
  }
  for (const criterion of REVIEW_CRITERIA_LIST) {
    const sum = rows.reduce((acc, row) => acc + Number(row[criterion]), 0);
    (stats[AVG_KEY[criterion]] as number | null) =
      Math.round((sum / rows.length) * 100) / 100;
  }
  return stats;
}

// ---------------------------------------------------------------- cron

export interface ReviewRequestState {
  invited_at?: Date | null;
  reminded_at?: Date | null;
}

export interface ReviewCronCandidate {
  reservation: ReviewableReservation;
  hasReview: boolean;
  noShowConfirmed: boolean;
  request: ReviewRequestState | null;
}

/** Paid, past checkout, not reviewed, no confirmed no-show, window open. */
function stillReviewable(candidate: ReviewCronCandidate, today: string) {
  return evaluateReviewEligibility({
    reservation: candidate.reservation,
    userId: Number(candidate.reservation.user_id),
    today,
    hasReview: candidate.hasReview,
    noShowConfirmed: candidate.noShowConfirmed,
  });
}

/** Invite once: checkout in [today - LOOKBACK, today], never invited. */
export function shouldInvite(
  candidate: ReviewCronCandidate,
  today: string,
): boolean {
  if (candidate.request?.invited_at) {
    return false;
  }
  const checkout = toIsoDay(candidate.reservation.checkout);
  if (checkout < addDays(today, -REVIEW_INVITE_LOOKBACK_DAYS)) {
    return false;
  }
  return stillReviewable(candidate, today).eligible;
}

/**
 * Remind once: invited before, not reminded, still open with
 * <= REMINDER_DAYS_BEFORE days left after today.
 */
export function shouldRemind(
  candidate: ReviewCronCandidate,
  today: string,
): boolean {
  if (!candidate.request?.invited_at || candidate.request.reminded_at) {
    return false;
  }
  const eligibility = stillReviewable(candidate, today);
  if (!eligibility.eligible) {
    return false;
  }
  return daysBetween(today, eligibility.deadline) <= REVIEW_REMINDER_DAYS_BEFORE;
}

/** Checkout range the reminder step loads (window closing soon). */
export function reminderCheckoutRange(today: string): {
  from: string;
  to: string;
} {
  return {
    from: addDays(today, -REVIEW_WINDOW_DAYS),
    to: addDays(today, -(REVIEW_WINDOW_DAYS - REVIEW_REMINDER_DAYS_BEFORE)),
  };
}

/** Checkout range the invitation step loads. */
export function inviteCheckoutRange(today: string): {
  from: string;
  to: string;
} {
  return { from: addDays(today, -REVIEW_INVITE_LOOKBACK_DAYS), to: today };
}

/** Stay month shown on the public card ("2026-11"). */
export function stayMonth(checkout: string | Date): string {
  return toIsoDay(checkout).slice(0, 7);
}
