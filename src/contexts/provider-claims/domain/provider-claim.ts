import type { PetsSnapshot } from "../../providers/admin/domain/provider-import";
import type { ProviderPetPolicy } from "../../providers/domain/provider.types";
import type { WizardDogPolicy } from "../../site-wizard/types/site-wizard.types";

import { createHash, randomBytes } from "node:crypto";

/**
 * Hotel claims its imported provider profile (plan provider-host-claim).
 * Pure rules: activation tokens, invitation lifecycle, reminders and the
 * mapping of the hotel's wizard dog policy to provider_properties
 * .pets_snapshot. No I/O here.
 */

export const INVITATION_STATUS = {
  INVITED: "invited",
  CLAIMED: "claimed",
  SUBMITTED: "submitted",
  APPROVED: "approved",
  REVOKED: "revoked",
  EXPIRED: "expired",
} as const;

export type InvitationStatus =
  (typeof INVITATION_STATUS)[keyof typeof INVITATION_STATUS];

/** At most one of these per site (enforced under the jsites1 row lock). */
export const NON_TERMINAL_INVITATION_STATUSES: readonly InvitationStatus[] = [
  INVITATION_STATUS.INVITED,
  INVITATION_STATUS.CLAIMED,
  INVITATION_STATUS.SUBMITTED,
];

/** Error codes returned to PHP (body `code`). */
export const CLAIM_ERROR = {
  SITE_NOT_FOUND: "site_not_found",
  PROPERTY_NOT_FOUND: "provider_property_not_found",
  INVALID_EMAIL: "invalid_email",
  EMAIL_IN_USE_BY_SITE: "email_in_use_by_site",
  INVITATION_ACTIVE: "invitation_active",
  INVITATION_NOT_FOUND: "invitation_not_found",
  SITE_ALREADY_CLAIMED: "site_already_claimed",
  NOT_SUBMITTED: "not_submitted",
  INVALID_REASON: "invalid_reason",
  DOG_POLICY_MISSING: "dog_policy_missing",
  INVALID_TOKEN: "invalid_token",
  EXPIRED_TOKEN: "expired_token",
  USED_TOKEN: "used_token",
  REVOKED_TOKEN: "revoked_token",
  WEAK_PASSWORD: "weak_password",
  INVALID_NAME: "invalid_name",
  EXISTING_PASSWORD_REQUIRED: "existing_password_required",
  EMAIL_IN_USE_BY_TRAVELER: "email_in_use_by_traveler",
  ACCOUNT_HAS_SITE: "account_has_site",
  FORBIDDEN: "forbidden",
  NOT_PROVIDER: "not_provider",
  INVALID_STATE: "invalid_state",
  INVALID_WHAT: "invalid_what",
} as const;

export type ClaimError = (typeof CLAIM_ERROR)[keyof typeof CLAIM_ERROR];

export const TOKEN_ERRORS: readonly ClaimError[] = [
  CLAIM_ERROR.INVALID_TOKEN,
  CLAIM_ERROR.EXPIRED_TOKEN,
  CLAIM_ERROR.USED_TOKEN,
  CLAIM_ERROR.REVOKED_TOKEN,
];

const DAY_MS = 24 * 60 * 60 * 1000;

export const INVITATION_RULES = {
  TTL_MS: 7 * DAY_MS,
  REMINDER_INTERVAL_MS: 3 * DAY_MS,
  MAX_REMINDERS: 2,
  TOKEN_BYTES: 32,
  REJECT_REASON_MIN: 5,
  REJECT_REASON_MAX: 2000,
  CONTACT_NAME_MIN: 2,
  CONTACT_NAME_MAX: 120,
} as const;

export const CONTENT_CHANGE = {
  DESCRIPTION: "description",
  PHOTOS: "photos",
  /** Post-publish per-room dog policy edit (applied live, admin FYI). */
  DOG_POLICY: "dog_policy",
} as const;

export type ContentChange =
  (typeof CONTENT_CHANGE)[keyof typeof CONTENT_CHANGE];

export const HOST_ROLE = "host";
export const TRAVELER_ROLE = "customer";

// ------------------------------------------------------------------ tokens

export interface IssuedToken {
  /** Raw token: only ever goes into the email link. Never log it. */
  token: string;
  hash: string;
}

/** sha256 hex of the raw token (what provider_host_invitations stores). */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 32 random bytes, base64url (43 chars). */
export function issueToken(): IssuedToken {
  const token = randomBytes(INVITATION_RULES.TOKEN_BYTES).toString("base64url");
  return { token, hash: hashToken(token) };
}

const TOKEN_PATTERN = /^[\w-]{43}$/;

/** Cheap shape check before touching the database. */
export function isTokenShape(value: unknown): value is string {
  return typeof value === "string" && TOKEN_PATTERN.test(value);
}

export function invitationExpiry(from: Date): Date {
  return new Date(from.getTime() + INVITATION_RULES.TTL_MS);
}

export interface TokenState {
  status: InvitationStatus;
  expires_at: Date;
  used_at: Date | null;
}

/** Why a looked-up token cannot be used now (null = usable). */
export function tokenProblem(
  invitation: TokenState | null,
  now: Date,
): ClaimError | null {
  if (!invitation) {
    return CLAIM_ERROR.INVALID_TOKEN;
  }
  if (invitation.status === INVITATION_STATUS.REVOKED) {
    return CLAIM_ERROR.REVOKED_TOKEN;
  }
  if (invitation.used_at !== null) {
    return CLAIM_ERROR.USED_TOKEN;
  }
  if (invitation.status === INVITATION_STATUS.EXPIRED) {
    return CLAIM_ERROR.EXPIRED_TOKEN;
  }
  if (invitation.status !== INVITATION_STATUS.INVITED) {
    return CLAIM_ERROR.USED_TOKEN;
  }
  if (new Date(invitation.expires_at).getTime() <= now.getTime()) {
    return CLAIM_ERROR.EXPIRED_TOKEN;
  }
  return null;
}

// ------------------------------------------------------------------ inputs

const BCRYPT_PATTERN = /^\$2y\$\d\d\$[./A-Za-z0-9]{53}$/;

/** PHP password_hash(PASSWORD_BCRYPT); booking never sees the plaintext. */
export function isBcryptHash(value: unknown): value is string {
  return typeof value === "string" && BCRYPT_PATTERN.test(value);
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const email = value.trim().toLowerCase();
  return email.length <= 255 && EMAIL_PATTERN.test(email) ? email : null;
}

export function normalizeContactName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const name = value.replaceAll(/\s+/g, " ").trim();
  return name.length >= INVITATION_RULES.CONTACT_NAME_MIN &&
    name.length <= INVITATION_RULES.CONTACT_NAME_MAX
    ? name
    : null;
}

export function normalizeRejectReason(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const reason = value.trim();
  return reason.length >= INVITATION_RULES.REJECT_REASON_MIN &&
    reason.length <= INVITATION_RULES.REJECT_REASON_MAX
    ? reason
    : null;
}

export function isContentChange(value: unknown): value is ContentChange {
  return (
    value === CONTENT_CHANGE.DESCRIPTION ||
    value === CONTENT_CHANGE.PHOTOS ||
    value === CONTENT_CHANGE.DOG_POLICY
  );
}

/** Positive integer from a JSON body (number or numeric string). */
export function toUserId(value: unknown): number | null {
  const id =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/.test(value)
        ? Number(value)
        : Number.NaN;
  return Number.isInteger(id) && id > 0 ? id : null;
}

// ------------------------------------------------------------------ lifecycle

export const SUBMIT_DECISION = {
  /** First submission (claimed -> submitted). */
  SUBMIT: "submit",
  /** Post-publish dog policy change (approved, pets_changes_pending). */
  PETS_CHANGE: "pets_change",
  /** Already waiting for V4P: nothing to do. */
  ALREADY_PENDING: "already_pending",
  INVALID: "invalid",
} as const;

export type SubmitDecision =
  (typeof SUBMIT_DECISION)[keyof typeof SUBMIT_DECISION];

export function submitDecision(
  status: InvitationStatus | null,
  petsChangesPending: boolean,
): SubmitDecision {
  if (status === INVITATION_STATUS.CLAIMED) {
    return SUBMIT_DECISION.SUBMIT;
  }
  if (status === INVITATION_STATUS.SUBMITTED) {
    return SUBMIT_DECISION.ALREADY_PENDING;
  }
  if (status === INVITATION_STATUS.APPROVED) {
    // Dog policy edits after publishing apply live (per-room
    // unit_pet_policies + notify-content-change): nothing to review.
    // A legacy pending change (pets_changes_pending) is still reviewable.
    void petsChangesPending;
    return SUBMIT_DECISION.ALREADY_PENDING;
  }
  return SUBMIT_DECISION.INVALID;
}

export const REVIEW_KIND = {
  /** First review: approve publishes the profile. */
  INITIAL: "initial",
  /** Post-publish dog policy change. */
  PETS_CHANGE: "pets_change",
} as const;

export type ReviewKind = (typeof REVIEW_KIND)[keyof typeof REVIEW_KIND];

/** What is waiting for V4P (null = nothing to approve/reject). */
export function pendingReview(
  status: InvitationStatus | null,
  petsChangesPending: boolean,
): ReviewKind | null {
  if (status === INVITATION_STATUS.SUBMITTED) {
    return REVIEW_KIND.INITIAL;
  }
  if (status === INVITATION_STATUS.APPROVED && petsChangesPending) {
    return REVIEW_KIND.PETS_CHANGE;
  }
  return null;
}

export interface ReminderState {
  status: InvitationStatus;
  used_at: Date | null;
  expires_at: Date;
  reminders_sent: number;
  last_sent_at: Date | null;
  created_at: Date;
}

export const REMINDER_ACTION = {
  NONE: "none",
  REMIND: "remind",
  EXPIRE: "expire",
} as const;

export type ReminderAction =
  (typeof REMINDER_ACTION)[keyof typeof REMINDER_ACTION];

/**
 * Daily cron: an unused invitation is reminded every 3 days (at most 2
 * times) and expires at expires_at (created + 7 days, never extended).
 */
export function reminderAction(
  invitation: ReminderState,
  now: Date,
): ReminderAction {
  if (
    invitation.status !== INVITATION_STATUS.INVITED ||
    invitation.used_at !== null
  ) {
    return REMINDER_ACTION.NONE;
  }
  if (new Date(invitation.expires_at).getTime() <= now.getTime()) {
    return REMINDER_ACTION.EXPIRE;
  }
  if (invitation.reminders_sent >= INVITATION_RULES.MAX_REMINDERS) {
    return REMINDER_ACTION.NONE;
  }
  const last = new Date(
    invitation.last_sent_at ?? invitation.created_at,
  ).getTime();
  return now.getTime() - last >= INVITATION_RULES.REMINDER_INTERVAL_MS
    ? REMINDER_ACTION.REMIND
    : REMINDER_ACTION.NONE;
}

// ------------------------------------------------------------------ views

export interface InvitationRow {
  id: number;
  site_id: number;
  email: string;
  status: InvitationStatus;
  expires_at: Date;
  used_at: Date | null;
  claimed_user_id: number | null;
  reminders_sent: number;
  last_sent_at: Date | null;
  submitted_at: Date | null;
  reviewed_at: Date | null;
  reject_reason: string | null;
  invited_by: string | null;
  created_at: Date;
}

/** `invitation` block of the admin site views. */
export interface InvitationSummary {
  status: InvitationStatus;
  email: string;
  expires_at: string | null;
  last_sent_at: string | null;
  reminders_sent: number;
  used_at: string | null;
  submitted_at: string | null;
  reviewed_at: string | null;
  reject_reason: string | null;
}

/** Response of the admin invitation routes. */
export interface InvitationView extends InvitationSummary {
  id: number;
  site_id: number;
  invited_by: string | null;
  created_at: string | null;
}

export function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function toInvitationSummary(
  row: InvitationRow | null,
): InvitationSummary | null {
  if (!row) {
    return null;
  }
  return {
    status: row.status,
    email: row.email,
    expires_at: toIso(row.expires_at),
    last_sent_at: toIso(row.last_sent_at),
    reminders_sent: Number(row.reminders_sent ?? 0),
    used_at: toIso(row.used_at),
    submitted_at: toIso(row.submitted_at),
    reviewed_at: toIso(row.reviewed_at),
    reject_reason: row.reject_reason,
  };
}

export function toInvitationView(row: InvitationRow): InvitationView {
  return {
    ...(toInvitationSummary(row) as InvitationSummary),
    id: Number(row.id),
    site_id: Number(row.site_id),
    invited_by: row.invited_by,
    created_at: toIso(row.created_at),
  };
}

/** Latest invitation (highest id) per site. */
export function latestBySite<T extends { id: number; site_id: number }>(
  rows: readonly T[],
): Map<number, T> {
  const map = new Map<number, T>();
  for (const row of rows) {
    const siteId = Number(row.site_id);
    const current = map.get(siteId);
    if (!current || Number(row.id) > Number(current.id)) {
      map.set(siteId, row);
    }
  }
  return map;
}

// ------------------------------------------------------------------ pets

/** provider_properties.pets_draft (site-level wizard dog policy). */
export interface HotelPetsDraft {
  version: 1;
  policy: WizardDogPolicy;
  updated_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPetsDraft(value: unknown): HotelPetsDraft | null {
  if (!isRecord(value) || !isRecord(value.policy)) {
    return null;
  }
  return {
    version: 1,
    policy: value.policy as unknown as WizardDogPolicy,
    updated_at: typeof value.updated_at === "string" ? value.updated_at : "",
  };
}

export function buildPetsDraft(
  policy: WizardDogPolicy,
  now: Date,
): HotelPetsDraft {
  return { version: 1, policy, updated_at: now.toISOString() };
}

export interface DogSizeLabel {
  id: number;
  name: string;
  rank: number;
  max_kg: number | null;
}

export interface DogZoneLabel {
  id: number;
  name: string;
}

export interface PetsLabels {
  sizes: readonly DogSizeLabel[];
  zones: readonly DogZoneLabel[];
  max_pets: number | null;
  max_pets_unlimited: boolean;
}

const SUPPLEMENT_LABEL: Readonly<Record<string, string>> = {
  per_pet_night: "por perro y noche",
  per_pet_stay: "por perro y estancia",
  fixed_stay: "por estancia",
};

function euros(amount: number): string {
  return `${amount.toFixed(2).replace(".", ",").replace(",00", "")} €`;
}

function sentence(value: string | null | undefined): string | null {
  const text = (value ?? "").trim();
  if (text === "") {
    return null;
  }
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

function weightLimitText(
  policy: WizardDogPolicy,
  sizes: readonly DogSizeLabel[],
): string | null {
  if (policy.max_size_id === null) {
    return null;
  }
  const size = sizes.find(item => item.id === policy.max_size_id);
  if (!size) {
    return null;
  }
  const topRank = Math.max(...sizes.map(item => item.rank));
  if (size.rank >= topRank) {
    return "Sin límite de tamaño";
  }
  return size.max_kg === null
    ? `Hasta tamaño ${size.name.toLowerCase()}`
    : `Hasta tamaño ${size.name.toLowerCase()} (${Number(size.max_kg)} kg)`;
}

function depositText(policy: WizardDogPolicy): string | null {
  if (policy.deposit_required !== true) {
    return policy.deposit_required === false ? "No se pide fianza." : null;
  }
  const amount =
    policy.deposit_amount === null ? "" : ` de ${euros(policy.deposit_amount)}`;
  const back =
    policy.deposit_return === "days" && policy.deposit_return_days !== null
      ? `, se devuelve en un máximo de ${policy.deposit_return_days} días`
      : policy.deposit_return === "end_of_stay"
        ? ", se devuelve al final de la estancia"
        : "";
  return `Fianza por el perro${amount}${back}.`;
}

/** Human-readable policy (what travelers read in the booking flow). */
export function petsPolicyText(
  policy: WizardDogPolicy,
  labels: PetsLabels,
): string {
  const zoneName = new Map(labels.zones.map(zone => [zone.id, zone.name]));
  const parts: (string | null)[] = [];

  if (labels.max_pets_unlimited) {
    parts.push("Se admiten perros, sin límite de número.");
  } else if (labels.max_pets !== null) {
    parts.push(
      labels.max_pets === 1
        ? "Se admite 1 perro por reserva."
        : `Se admiten hasta ${labels.max_pets} perros por reserva.`,
    );
  } else {
    parts.push("Se admiten perros.");
  }
  parts.push(sentence(weightLimitText(policy, labels.sizes)));

  if (policy.ppp_allowed === true) {
    parts.push("Se admiten perros de razas potencialmente peligrosas (PPP).");
  } else if (policy.ppp_allowed === false) {
    parts.push("No se admiten perros de razas potencialmente peligrosas (PPP).");
  }

  if (policy.supplement_mode === "none") {
    parts.push("Los perros no pagan suplemento.");
  } else if (policy.supplement_mode !== null) {
    const amount =
      policy.supplement_amount === null
        ? ""
        : ` de ${euros(policy.supplement_amount)}`;
    parts.push(
      `Suplemento${amount} ${SUPPLEMENT_LABEL[policy.supplement_mode] ?? ""}.`.replace(
        " .",
        ".",
      ),
    );
  }

  if (policy.left_alone === "yes") {
    parts.push("El perro puede quedarse solo en la habitación.");
  } else if (policy.left_alone === "no") {
    parts.push("El perro no puede quedarse solo en la habitación.");
  } else if (policy.left_alone === "conditional") {
    parts.push(
      sentence(
        `El perro puede quedarse solo con condiciones${
          policy.left_alone_conditions ? `: ${policy.left_alone_conditions}` : ""
        }`,
      ),
    );
  }

  const zones = policy.zones
    .map(zone => {
      const name = zoneName.get(zone.zone_id) ?? null;
      if (name === null) {
        return null;
      }
      return zone.other_text ? `${name} (${zone.other_text})` : name;
    })
    .filter((name): name is string => name !== null);
  if (zones.length > 0) {
    parts.push(`Zonas comunes a las que puede acceder: ${zones.join(", ")}.`);
  } else if (policy.common_zones_answered === true) {
    parts.push("El perro no puede acceder a las zonas comunes.");
  }
  const dining = policy.dining_zone_ids
    .map(id => zoneName.get(id) ?? null)
    .filter((name): name is string => name !== null);
  if (dining.length > 0) {
    parts.push(`Puede acompañarte durante las comidas en: ${dining.join(", ")}.`);
  }

  parts.push(depositText(policy), sentence(policy.notes));
  return parts.filter((part): part is string => part !== null).join(" ");
}

/** ProviderPetPolicy built from the hotel's answers. */
export function petPolicyFromDraft(
  policy: WizardDogPolicy,
  labels: PetsLabels,
): ProviderPetPolicy {
  const charged =
    policy.supplement_mode === null ? null : policy.supplement_mode !== "none";
  return {
    allowed: true,
    fee: charged,
    feeAmountCents:
      charged === true && policy.supplement_amount !== null
        ? Math.round(policy.supplement_amount * 100)
        : null,
    feeCurrency:
      charged === true && policy.supplement_amount !== null ? "EUR" : null,
    feeBasis: charged === true ? policy.supplement_mode : null,
    weightLimit: weightLimitText(policy, labels.sizes),
    terms: depositText(policy),
    text: petsPolicyText(policy, labels),
  };
}

/**
 * pets_snapshot after V4P approves a hotel whose dog policy lives per room
 * (unit_pet_policies, plan provider-rooms-unified-booking): only the
 * activation gate (reviewed + allowed) and a site-level summary text.
 */
export function approvedRoomPetsSnapshot(input: {
  previous: PetsSnapshot | null;
  labels: Pick<PetsLabels, "max_pets" | "max_pets_unlimited">;
  reviewedBy: string;
  now: Date;
}): PetsSnapshot {
  const empty: ProviderPetPolicy = {
    allowed: null,
    fee: null,
    feeAmountCents: null,
    feeCurrency: null,
    feeBasis: null,
    weightLimit: null,
    terms: null,
    text: null,
  };
  const providerPolicy = input.previous?.provider_pet_policy ?? empty;
  const count = input.labels.max_pets_unlimited
    ? "Se admiten perros, sin límite de número."
    : input.labels.max_pets === null
      ? "Se admiten perros."
      : input.labels.max_pets === 1
        ? "Se admite 1 perro por reserva."
        : `Se admiten hasta ${input.labels.max_pets} perros por reserva.`;
  return {
    version: 1,
    petsAllowed: true,
    petPolicy: {
      ...empty,
      allowed: true,
      text: `${count} Las condiciones para perros se indican en cada habitación.`,
    },
    provider_pets_allowed: input.previous?.provider_pets_allowed ?? null,
    provider_pet_policy: providerPolicy,
    reviewed: true,
    reviewed_at: input.now.toISOString(),
    reviewed_by: input.reviewedBy,
  };
}

/**
 * pets_snapshot after V4P approves the hotel's policy: the provider's raw
 * policy is kept for comparison, the reviewed policy is the hotel's one.
 * The wizard has no "dogs not allowed" answer (V4P only lists dog-friendly
 * profiles), so petsAllowed is true.
 */
export function approvedPetsSnapshot(input: {
  previous: PetsSnapshot | null;
  draft: HotelPetsDraft;
  labels: PetsLabels;
  reviewedBy: string;
  now: Date;
}): PetsSnapshot {
  const providerPolicy: ProviderPetPolicy = input.previous
    ?.provider_pet_policy ?? {
    allowed: null,
    fee: null,
    feeAmountCents: null,
    feeCurrency: null,
    feeBasis: null,
    weightLimit: null,
    terms: null,
    text: null,
  };
  return {
    version: 1,
    petsAllowed: true,
    petPolicy: petPolicyFromDraft(input.draft.policy, input.labels),
    provider_pets_allowed: input.previous?.provider_pets_allowed ?? null,
    provider_pet_policy: providerPolicy,
    reviewed: true,
    reviewed_at: input.now.toISOString(),
    reviewed_by: input.reviewedBy,
  };
}
