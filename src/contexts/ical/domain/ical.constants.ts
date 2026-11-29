/**
 * iCal availability sync (plan "sincronización de disponibilidad por iCal").
 * Import: one external calendar URL per room -> `external` blocks.
 * Export: public .ics per room with v4p reservations / blocks / closed nights.
 */

export const ICAL_FEED_SOURCE = {
  AIRBNB: "airbnb",
  BOOKING: "booking",
  VRBO: "vrbo",
  CHANNEL_MANAGER: "channel_manager",
  OTHER: "other",
} as const;

export type IcalFeedSource =
  (typeof ICAL_FEED_SOURCE)[keyof typeof ICAL_FEED_SOURCE];

export const ICAL_FEED_SOURCES: readonly IcalFeedSource[] =
  Object.values(ICAL_FEED_SOURCE);

export const ICAL_FEED_SOURCE_LABEL: Readonly<Record<IcalFeedSource, string>> =
  {
    airbnb: "Airbnb",
    booking: "Booking.com",
    vrbo: "VRBO",
    channel_manager: "Channel manager",
    other: "Otro calendario",
  };

export const ICAL_FEED_STATUS = {
  ACTIVE: "active",
  ERROR: "error",
  DISABLED: "disabled",
} as const;

export type IcalFeedStatus =
  (typeof ICAL_FEED_STATUS)[keyof typeof ICAL_FEED_STATUS];

export const ICAL_FEED_STATUSES: readonly IcalFeedStatus[] =
  Object.values(ICAL_FEED_STATUS);

/** Statuses the host may set through PATCH (error is set by the sync). */
export const ICAL_FEED_EDITABLE_STATUSES: readonly IcalFeedStatus[] = [
  ICAL_FEED_STATUS.ACTIVE,
  ICAL_FEED_STATUS.DISABLED,
];

export const ICAL_LIMITS = {
  MAX_FEEDS_PER_ROOM: 5,
  MAX_URL_LENGTH: 2048,
  MAX_LABEL_LENGTH: 100,
  MAX_REDIRECTS: 3,
  /** Consecutive failures that move a feed to `error` (+ host email). */
  FAILURES_TO_ERROR: 5,
  /** Imported / exported window: today .. today + HORIZON_MONTHS. */
  HORIZON_MONTHS: 18,
  /** Events kept per feed (a bigger calendar is cut, oldest first). */
  MAX_EVENTS_PER_FEED: 2000,
  MAX_UID_LENGTH: 255,
  MAX_SUMMARY_LENGTH: 255,
  MAX_ERROR_LENGTH: 500,
  /** "Sincronizar ahora": at most once per minute per feed. */
  MANUAL_SYNC_MIN_INTERVAL_MS: 60_000,
  /** Pre-checkout sync: only when the last sync is older than this. */
  PRE_CHECKOUT_STALE_MS: 10 * 60_000,
  PRE_CHECKOUT_TIMEOUT_MS: 5000,
  /** Cron: active feeds due after this; feeds in error retried hourly. */
  CRON_ACTIVE_INTERVAL_MS: 14 * 60_000,
  CRON_ERROR_INTERVAL_MS: 60 * 60_000,
  CRON_BATCH: 200,
  CRON_CONCURRENCY: 3,
} as const;

/** Timezone used to turn DATE-TIME events into calendar days. */
export const ICAL_PROPERTY_TIMEZONE = "Europe/Madrid";

/** Fixed export summaries: never guest data. */
export const ICAL_EXPORT_SUMMARY = {
  RESERVED: "Reservado – viajes4patas",
  UNAVAILABLE: "No disponible",
} as const;

export const ICAL_EXPORT_UID_DOMAIN = "viajes4patas.com";

export const ICAL_ERROR_CODE = {
  INVALID_URL: "ical_invalid_url",
  UNREADABLE: "ical_unreadable",
  FEED_LIMIT: "ical_feed_limit",
  FEED_DUPLICATE: "ical_feed_duplicate",
  SYNC_TOO_SOON: "ical_sync_too_soon",
  PROVIDER_ROOM: "ical_provider_room",
} as const;
