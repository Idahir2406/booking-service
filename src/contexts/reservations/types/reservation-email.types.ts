export type ReservationEmailType =
  | "payment_confirmed_guest"
  | "payment_confirmed_host"
  // V4P admins (BOOKING_ADMIN_EMAILS): every confirmed reservation (internal + provider)
  | "reservation_confirmed_admin"
  | "cancelled_guest_refund"
  | "cancelled_guest_no_refund"
  | "cancelled_host"
  | "finalized_guest_feedback"
  | "finalized_host"
  | "feedback_review_guest"
  | "feedback_review_host"
  | "feedback_report_guest"
  | "feedback_report_host"
  | "feedback_report_admin"
  | "payout_released_host"
  | "payout_released_guest"
  | "payout_failed_host"
  | "payout_failed_admin"
  | "refund_processed_guest"
  | "refund_processed_host"
  | "refund_failed_guest"
  | "refund_failed_host"
  | "refund_failed_admin"
  | "force_majeure_review_admin"
  | "exceptional_refund_review_admin"
  | "incident_opened_admin"
  | "incident_message_admin"
  | "incident_message_traveler"
  // Host "Incidencias" tab (2026-11-27)
  | "incident_opened_host"
  | "incident_message_host"
  | "payment_after_expiry_refund_guest"
  | "payment_after_expiry_refund_admin"
  | "no_show_reported_guest"
  | "no_show_reported_admin"
  | "no_show_confirmed_guest"
  | "no_show_confirmed_host"
  | "no_show_rejected_guest"
  | "no_show_rejected_host"
  // Imposibilidad de alojar (host -> V4P review)
  | "host_cannot_host_admin"
  | "host_cannot_host_host"
  | "host_cannot_host_cancelled_guest"
  | "host_cannot_host_cancelled_host"
  | "host_cannot_host_rejected_host"
  // Fase 4 · deferred charge (flexible reservations)
  | "deferred_charge_succeeded_traveler"
  | "deferred_charge_failed_traveler"
  | "deferred_charge_failed_host"
  | "regularization_expired_traveler"
  | "regularization_expired_host"
  | "deferred_penalty_failed_admin"
  // Provider reservations (source = nuitee): voucher, failed book, admin alert
  | "provider_reservation_confirmed"
  | "provider_reservation_hotel"
  | "provider_reservation_failed"
  | "provider_reservation_admin_alert";

/**
 * Punto 9: host-level notices (not tied to one reservation): Stripe could not
 * pay the host's bank, or new reservations are paused after
 * payout_failure_days of unresolved payout failures.
 */
export type HostNoticeEmailType =
  | "payout_bank_failed_host"
  | "payout_bank_failed_admin"
  | "payout_blocked_host"
  | "payout_blocked_admin";

export interface HostNoticeEmailPayload {
  host_user_id: number;
  host_email: string;
  site_names: string[];
  admin_email?: string;
  /** "transfer_failed" | "bank_payout_failed". */
  reason?: string | null;
  amount_cents?: number | null;
  currency?: string | null;
  failure_message?: string | null;
  days?: number | null;
  reservation_ids?: number[];
}

/** F2: price line shown in confirmation emails (from the snapshot). */
export interface ReservationEmailPriceLine {
  description: string;
  detail: string | null;
  amount_cents: number;
  is_optional: boolean;
  /** Paid at the hotel, not charged by V4P (provider sites). */
  pay_at_property?: boolean;
}

/** F2: informative deposit (A26: not charged by V4P). */
export interface ReservationEmailDeposit {
  required: boolean | null;
  amount_cents: number | null;
  message: string | null;
}

export interface ReservationEmailDog {
  name: string | null;
  weight_kg: number;
  size: string | null;
  is_ppp: boolean;
}

export interface ReservationEmailPayload {
  reservation_id: number;
  guest_name?: string;
  guest_email?: string;
  guest_phone?: string;
  checkin?: string;
  checkout?: string;
  guests?: number;
  /** Ages of the children counted in guests (null/absent = all adults). */
  children_ages?: number[] | null;
  pets?: number;
  total?: number;
  site_id?: number;
  site_name?: string;
  host_email?: string;
  admin_email?: string;
  cancel_reason?: string;
  feedback_url?: string;
  feedback_deadline_at?: string;
  report_reason?: string;
  comment?: string;
  error_message?: string;
  /** No-show: host note, resolution note and refunded amount. */
  note?: string;
  refund_cents?: number;
  rating?: number;
  refund?: boolean;
  /** Fase 4: traveler panel link to pay a failed deferred charge. */
  pay_url?: string;
  /** Fase 4: regularization deadline (ISO instant). */
  deadline_at?: string;
  /** Fase 4: timezone used to show deadline_at (site timezone). */
  timezone?: string;
  /** Fase 4: amount charged / to charge, in cents. */
  amount_cents?: number;
  /**
   * Fase 5: generated cancellation-policy text frozen in the snapshot.
   * Only for structured policies; legacy reservations leave it undefined.
   */
  policy_text?: string;
  /** Check-in / check-out schedule (+ estimated arrival) of the stay. */
  schedule_text?: string;
  /** Cribs requested for the stay (paid ones are also a price line). */
  cribs_count?: number;
  /** Fase 5: deferred charge still pending (flexible, nothing charged yet). */
  charge_pending?: boolean;
  /** Fase 5: ISO instant of the deferred charge (flexible). */
  charge_at?: string;
  /** F2 confirmation breakdown (only when the reservation has a snapshot). */
  price_lines?: ReservationEmailPriceLine[];
  /** Charged online (excludes pay-at-property lines). */
  total_cents?: number;
  /** Provider hotel (site.email) for provider_reservation_hotel. */
  provider_hotel_email?: string;
  deposit?: ReservationEmailDeposit | null;
  dogs?: ReservationEmailDog[];
  /** Provider reservations (source = nuitee). */
  provider?: ReservationEmailProviderDetails;
}

/** Alternative provider site suggested after a failed book. */
export interface ReservationEmailAlternative {
  name: string;
  url: string;
}

/** Voucher / failure details of a provider reservation. */
export interface ReservationEmailProviderDetails {
  booking_id?: string | null;
  hotel_confirmation_code?: string | null;
  room_name?: string | null;
  board_name?: string | null;
  /** Human lines "City tax: 12,00 EUR" paid at the property. */
  taxes_at_property?: string[];
  cancellation_text?: string | null;
  pet_policy_text?: string | null;
  dog_remarks?: string | null;
  alternatives?: ReservationEmailAlternative[];
  /** Admin alert: what happened. */
  alert?: string | null;
}

export interface BuiltReservationEmail {
  to: string;
  subject: string;
  html: string;
  roleLabel: string;
  /** Plain-text alternative (incident chat emails). */
  text?: string;
}

/** Recipient-specific templates of the incident chat. */
export const INCIDENT_MESSAGE_EMAIL = {
  ADMIN: "incident_message_admin",
  TRAVELER: "incident_message_traveler",
  /** Host of the site: a message it can read (traveler or V4P). */
  HOST: "incident_message_host",
  /** Host of the site: the traveler opened an incident on its reservation. */
  HOST_OPENED: "incident_opened_host",
} as const;

export type IncidentMessageEmailType =
  (typeof INCIDENT_MESSAGE_EMAIL)[keyof typeof INCIDENT_MESSAGE_EMAIL];

/**
 * What produced the email: a chat message (traveler or V4P), the incident
 * creation (traveler copy), a V4P status note (needs_info / in_review) or the
 * resolution note.
 */
export const INCIDENT_MESSAGE_EVENT = {
  OPENED: "opened",
  MESSAGE: "message",
  STATUS_NOTE: "status_note",
  RESOLVED: "resolved",
} as const;

export type IncidentMessageEvent =
  (typeof INCIDENT_MESSAGE_EVENT)[keyof typeof INCIDENT_MESSAGE_EVENT];

/** Payload of the incident chat emails (all user text is escaped by the template). */
export interface IncidentMessageEmailPayload {
  incident_id: number;
  reservation_id: number;
  incident_type: string;
  incident_status: string;
  event: IncidentMessageEvent;
  /** "traveler" | "admin" | "host" (who wrote the message). */
  author: string;
  body: string;
  site_name: string | null;
  site_town: string | null;
  checkin: string | null;
  checkout: string | null;
  traveler_name: string | null;
  traveler_email: string;
  admin_email: string;
  /** Backoffice actor that wrote the V4P message (admin copy only). */
  actor_name: string | null;
  panel_url: string;
  admin_url: string;
  /**
   * Host of the site (jsites1.email; booking sites, or provider sites claimed
   * by the hotel). "" = no host email (legacy/unclaimed): host emails skipped.
   */
  host_email: string;
  /** Host panel link: "Incidencias" tab with the thread open. */
  host_panel_url: string;
  /** Audience of the message (admin copy wording). Missing = both sides. */
  visible_to_traveler?: boolean;
  visible_to_host?: boolean;
}
