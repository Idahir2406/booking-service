/**
 * Pure helpers of the unified admin review queue (admino > REVISIÓN DE
 * ALOJAMIENTOS, 2026-12-05). Two sources end up in the same queue:
 * - booking: own-host listings submitted from the wizard (step 7) ->
 *   site_settings.review_status.
 * - provider: claimed Nuitee hotels (provider_host_invitations + the
 *   post-publish dog policy change flag of provider_properties).
 * No I/O here.
 */

export const SITE_REVIEW_STATUS = {
  SUBMITTED: "submitted",
  APPROVED: "approved",
  REJECTED: "rejected",
} as const;

export type SiteReviewStatus =
  (typeof SITE_REVIEW_STATUS)[keyof typeof SITE_REVIEW_STATUS];

export const SITE_REVIEW_SOURCE = {
  BOOKING: "booking",
  PROVIDER: "provider",
} as const;

export type SiteReviewSource =
  (typeof SITE_REVIEW_SOURCE)[keyof typeof SITE_REVIEW_SOURCE];

/** initial = first publication; pets_change = provider dog policy edit. */
export const SITE_REVIEW_KIND = {
  INITIAL: "initial",
  PETS_CHANGE: "pets_change",
} as const;

export type SiteReviewKind =
  (typeof SITE_REVIEW_KIND)[keyof typeof SITE_REVIEW_KIND];

export const SITE_REVIEW_FILTER = {
  PENDING: "pending",
  REJECTED: "rejected",
  APPROVED: "approved",
  ALL: "all",
} as const;

export type SiteReviewFilter =
  (typeof SITE_REVIEW_FILTER)[keyof typeof SITE_REVIEW_FILTER];

export const SITE_REVIEW_ERROR = {
  SITE_NOT_FOUND: "site_not_found",
  NOT_BOOKING_SITE: "not_booking_site",
  NOT_SUBMITTED: "not_submitted",
  INCOMPLETE: "incomplete",
  INVALID_REASON: "invalid_reason",
  INVALID_FILTER: "invalid_filter",
} as const;

export const SITE_REVIEW_RULES = {
  REJECT_REASON_MIN: 5,
  REJECT_REASON_MAX: 2000,
  QUEUE_LIMIT: 200,
} as const;

export interface SiteReviewItem {
  site_id: number;
  site_name: string;
  site_alias: string | null;
  host_email: string | null;
  source: SiteReviewSource;
  kind: SiteReviewKind;
  status: SiteReviewStatus;
  submitted_at: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
  reject_reason: string | null;
  /** v4p_jsites1.active = 'S' (visible to the public). */
  active: boolean;
}

export function isSiteReviewStatus(value: unknown): value is SiteReviewStatus {
  return (
    value === SITE_REVIEW_STATUS.SUBMITTED ||
    value === SITE_REVIEW_STATUS.APPROVED ||
    value === SITE_REVIEW_STATUS.REJECTED
  );
}

/** ?status= of the queue; absent -> pending; unknown -> null (400). */
export function parseReviewFilter(raw?: unknown): SiteReviewFilter | null {
  if (raw === undefined || raw === null || raw === "") {
    return SITE_REVIEW_FILTER.PENDING;
  }
  const value = typeof raw === "string" ? raw.trim() : "";
  return (Object.values(SITE_REVIEW_FILTER) as string[]).includes(value)
    ? (value as SiteReviewFilter)
    : null;
}

/** ?site_id= of the queue: positive int or null. */
export function parseOptionalSiteId(raw?: unknown): number | null {
  let value = Number.NaN;
  if (typeof raw === "number") {
    value = raw;
  } else if (typeof raw === "string" && /^\d{1,10}$/.test(raw.trim())) {
    value = Number(raw.trim());
  }
  return Number.isInteger(value) && value >= 1 && value <= 2_147_483_647
    ? value
    : null;
}

export function normalizeReviewRejectReason(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const reason = value.trim();
  return reason.length >= SITE_REVIEW_RULES.REJECT_REASON_MIN &&
    reason.length <= SITE_REVIEW_RULES.REJECT_REASON_MAX
    ? reason
    : null;
}

/**
 * Provider claim -> queue status. Latest invitation status + the
 * post-publish dog policy flag:
 * - pets_changes_pending -> submitted (pets_change), whatever the invitation.
 * - submitted -> submitted (initial).
 * - claimed + reject_reason -> rejected (the hotel has to fix and resubmit).
 * - approved -> approved.
 * - anything else (invited, revoked, expired, claimed without a rejection)
 *   is not part of the review queue -> null.
 */
export function providerReviewState(input: {
  invitationStatus: string | null;
  rejectReason: string | null;
  petsChangesPending: boolean;
}): { status: SiteReviewStatus; kind: SiteReviewKind } | null {
  if (input.petsChangesPending) {
    return {
      status: SITE_REVIEW_STATUS.SUBMITTED,
      kind: SITE_REVIEW_KIND.PETS_CHANGE,
    };
  }
  switch (input.invitationStatus) {
    case "submitted": {
      return {
        status: SITE_REVIEW_STATUS.SUBMITTED,
        kind: SITE_REVIEW_KIND.INITIAL,
      };
    }
    case "claimed": {
      return (input.rejectReason ?? "").trim() === ""
        ? null
        : {
            status: SITE_REVIEW_STATUS.REJECTED,
            kind: SITE_REVIEW_KIND.INITIAL,
          };
    }
    case "approved": {
      return {
        status: SITE_REVIEW_STATUS.APPROVED,
        kind: SITE_REVIEW_KIND.INITIAL,
      };
    }
    default: {
      return null;
    }
  }
}

export function matchesReviewFilter(
  status: SiteReviewStatus,
  filter: SiteReviewFilter,
): boolean {
  switch (filter) {
    case SITE_REVIEW_FILTER.PENDING: {
      return status === SITE_REVIEW_STATUS.SUBMITTED;
    }
    case SITE_REVIEW_FILTER.REJECTED: {
      return status === SITE_REVIEW_STATUS.REJECTED;
    }
    case SITE_REVIEW_FILTER.APPROVED: {
      return status === SITE_REVIEW_STATUS.APPROVED;
    }
    default: {
      return true;
    }
  }
}

function time(value: string | null): number {
  const ms = value ? Date.parse(value) : Number.NaN;
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Queue order: pending first, oldest submission first (FIFO); then the rest
 * by the most recent decision (or submission) first.
 */
export function sortReviewQueue(
  items: readonly SiteReviewItem[],
): SiteReviewItem[] {
  return [...items].sort((a, b) => {
    const aPending = a.status === SITE_REVIEW_STATUS.SUBMITTED ? 0 : 1;
    const bPending = b.status === SITE_REVIEW_STATUS.SUBMITTED ? 0 : 1;
    if (aPending !== bPending) {
      return aPending - bPending;
    }
    if (aPending === 0) {
      return (
        time(a.submitted_at) - time(b.submitted_at) || a.site_id - b.site_id
      );
    }
    return (
      time(b.reviewed_at ?? b.submitted_at) -
        time(a.reviewed_at ?? a.submitted_at) || b.site_id - a.site_id
    );
  });
}

/** Counters of the queue tabs (always over every item, before filtering). */
export function reviewCounters(items: readonly SiteReviewItem[]): {
  pending: number;
  rejected: number;
  approved: number;
} {
  const counters = { pending: 0, rejected: 0, approved: 0 };
  for (const item of items) {
    if (item.status === SITE_REVIEW_STATUS.SUBMITTED) counters.pending += 1;
    else if (item.status === SITE_REVIEW_STATUS.REJECTED)
      counters.rejected += 1;
    else counters.approved += 1;
  }
  return counters;
}

/**
 * Booking re-submission from the wizard: a listing goes (back) into review
 * only when it was never submitted or was rejected. A pending submission is
 * not re-notified; an approved (published) listing stays approved (edits in
 * edit mode apply directly, like before).
 */
export function entersReviewOnPublish(current: string | null): boolean {
  return current === null || current === SITE_REVIEW_STATUS.REJECTED;
}
