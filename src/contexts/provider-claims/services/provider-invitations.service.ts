import type {
  ClaimProperty,
  ClaimSite,
  ProviderClaimsStore,
  ProviderClaimsTx,
  StoredInvitation,
} from "../domain/provider-claims.port";

import { Inject, Injectable, Logger } from "@nestjs/common";

import {
  LEGACY_PROFILE_MODE,
  readPetsSnapshot,
} from "../../providers/admin/domain/provider-import";
import { PROVIDER_PROPERTY_STATUS } from "../../providers/entities/provider-property.entity";
import { claimException } from "../domain/claim-exceptions";
import {
  approvedRoomPetsSnapshot,
  CLAIM_ERROR,
  INVITATION_STATUS,
  invitationExpiry,
  type InvitationView,
  issueToken,
  NON_TERMINAL_INVITATION_STATUSES,
  normalizeEmail,
  normalizeRejectReason,
  pendingReview,
  REVIEW_KIND,
  type ReviewKind,
  toInvitationView,
  TRAVELER_ROLE,
} from "../domain/provider-claim";
import { PROVIDER_CLAIMS_STORE } from "../domain/provider-claims.port";
import { ProviderClaimsMailerService } from "./provider-claims-mailer.service";

export interface ClaimActorRef {
  name: string | null;
}

function bodyField(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)[key]
    : undefined;
}

export function siteLabel(site: Pick<ClaimSite, "name"> | null): string {
  const name = (site?.name ?? "").trim();
  return name === "" ? "tu alojamiento" : name;
}

interface InviteResult {
  invitation: StoredInvitation;
  token: string;
  siteName: string;
}

/**
 * Admin side of the hotel claim (admino admProviders via admOps_api.php):
 * invite / resend / revoke the activation link and approve / reject what the
 * hotel submitted. Emails go after the transaction commits.
 */
@Injectable()
export class ProviderInvitationsService {
  private readonly logger = new Logger(ProviderInvitationsService.name);

  constructor(
    @Inject(PROVIDER_CLAIMS_STORE) private readonly store: ProviderClaimsStore,
    private readonly mailer: ProviderClaimsMailerService,
  ) {}

  // ---------------------------------------------------------------- invite

  async invite(
    siteId: number,
    body: unknown,
    actor: ClaimActorRef | null,
    now: Date = new Date(),
  ): Promise<InvitationView> {
    const email = normalizeEmail(bodyField(body, "email"));
    if (email === null) {
      throw claimException(CLAIM_ERROR.INVALID_EMAIL);
    }
    const result = await this.store.transaction(async tx => {
      const site = await this.lockClaimableSite(tx, siteId);
      const latest = await this.expireIfStale(
        tx,
        await tx.findLatestInvitation(siteId, true),
        now,
      );
      if (latest && NON_TERMINAL_INVITATION_STATUSES.includes(latest.status)) {
        throw claimException(CLAIM_ERROR.INVITATION_ACTIVE);
      }
      return this.issue(tx, site, email, actor, now);
    });
    await this.sendInvitation(result);
    this.logger.log(
      `Provider site ${siteId}: invitation #${result.invitation.id} sent (${actor?.name ?? "admino"})`,
    );
    return toInvitationView(result.invitation);
  }

  async resend(
    siteId: number,
    body: unknown,
    actor: ClaimActorRef | null,
    now: Date = new Date(),
  ): Promise<InvitationView> {
    const rawEmail = bodyField(body, "email");
    const override =
      rawEmail === undefined || rawEmail === null || rawEmail === ""
        ? null
        : normalizeEmail(rawEmail);
    if (override === null && rawEmail !== undefined && rawEmail !== null && rawEmail !== "") {
      throw claimException(CLAIM_ERROR.INVALID_EMAIL);
    }
    const result = await this.store.transaction(async tx => {
      const site = await this.lockClaimableSite(tx, siteId);
      const latest = await tx.findLatestInvitation(siteId, true);
      if (!latest) {
        throw claimException(CLAIM_ERROR.INVITATION_NOT_FOUND);
      }
      if (
        latest.status !== INVITATION_STATUS.INVITED &&
        latest.status !== INVITATION_STATUS.EXPIRED &&
        latest.status !== INVITATION_STATUS.REVOKED
      ) {
        throw claimException(CLAIM_ERROR.SITE_ALREADY_CLAIMED);
      }
      if (latest.status === INVITATION_STATUS.INVITED) {
        // The old link stops working (revoked_token).
        await tx.updateInvitation(latest.id, {
          status: INVITATION_STATUS.REVOKED,
        });
      }
      return this.issue(tx, site, override ?? latest.email, actor, now);
    });
    await this.sendInvitation(result);
    this.logger.log(
      `Provider site ${siteId}: invitation #${result.invitation.id} re-sent (${actor?.name ?? "admino"})`,
    );
    return toInvitationView(result.invitation);
  }

  async revoke(
    siteId: number,
    actor: ClaimActorRef | null,
  ): Promise<InvitationView> {
    const invitation = await this.store.transaction(async tx => {
      await this.lockSite(tx, siteId);
      const latest = await tx.findLatestInvitation(siteId, true);
      if (!latest) {
        throw claimException(CLAIM_ERROR.INVITATION_NOT_FOUND);
      }
      if (latest.status !== INVITATION_STATUS.INVITED) {
        throw claimException(
          CLAIM_ERROR.INVALID_STATE,
          "Solo se puede revocar una invitación que no se ha usado.",
        );
      }
      await tx.updateInvitation(latest.id, {
        status: INVITATION_STATUS.REVOKED,
      });
      return { ...latest, status: INVITATION_STATUS.REVOKED };
    });
    this.logger.log(
      `Provider site ${siteId}: invitation #${invitation.id} revoked (${actor?.name ?? "admino"})`,
    );
    return toInvitationView(invitation);
  }

  // ---------------------------------------------------------------- review

  async approve(
    siteId: number,
    actor: ClaimActorRef | null,
    now: Date = new Date(),
  ): Promise<InvitationView> {
    const catalog = await this.store.loadDogCatalog();
    const result = await this.store.transaction(async tx => {
      const site = await this.lockSite(tx, siteId);
      const property = await this.lockProperty(tx, siteId);
      const { kind, latest } = this.pendingKind(
        await tx.findLatestInvitation(siteId, true),
        property,
      );
      // Dog policy is per room (unit_pet_policies, wizard step 3): approve
      // requires step 3 confirmed; pets_draft is no longer used.
      const maxPets = await tx.findMaxPets(siteId);
      if (maxPets?.dog_policy_confirmed !== true) {
        throw claimException(CLAIM_ERROR.DOG_POLICY_MISSING);
      }
      const snapshot = approvedRoomPetsSnapshot({
        previous: readPetsSnapshot(property.pets_snapshot),
        labels: {
          max_pets: maxPets.max_pets,
          max_pets_unlimited: maxPets.max_pets_unlimited,
        },
        reviewedBy: actor?.name ?? "admino",
        now,
      });
      await tx.updateProperty(property.id, {
        pets_snapshot: snapshot,
        pets_changes_pending: false,
      });
      if (
        kind === REVIEW_KIND.INITIAL &&
        property.status === PROVIDER_PROPERTY_STATUS.DRAFT
      ) {
        // Same code path and gates as POST sites/:siteId/status (active).
        await tx.publishProperty(siteId);
      }
      await tx.updateInvitation(latest.id, {
        status: INVITATION_STATUS.APPROVED,
        reviewed_at: now,
        reject_reason: null,
      });
      return {
        kind,
        site,
        invitation: {
          ...latest,
          status: INVITATION_STATUS.APPROVED,
          reviewed_at: now,
          reject_reason: null,
        },
      };
    });
    await this.mailer.sendPublished({
      to: result.invitation.email,
      siteId,
      siteName: siteLabel(result.site),
      kind: result.kind,
    });
    this.logger.log(
      `Provider site ${siteId}: ${result.kind} review approved (${actor?.name ?? "admino"})`,
    );
    return toInvitationView(result.invitation);
  }

  async reject(
    siteId: number,
    body: unknown,
    actor: ClaimActorRef | null,
    now: Date = new Date(),
  ): Promise<InvitationView> {
    const reason = normalizeRejectReason(bodyField(body, "reason"));
    if (reason === null) {
      throw claimException(CLAIM_ERROR.INVALID_REASON);
    }
    const result = await this.store.transaction(async tx => {
      const site = await this.lockSite(tx, siteId);
      const property = await this.lockProperty(tx, siteId);
      const { kind, latest } = this.pendingKind(
        await tx.findLatestInvitation(siteId, true),
        property,
      );
      // Initial review: back to "claimed" (the hotel edits and resubmits).
      // Post-publish dog policy change: the published policy stays.
      const status =
        kind === REVIEW_KIND.INITIAL
          ? INVITATION_STATUS.CLAIMED
          : INVITATION_STATUS.APPROVED;
      if (kind === REVIEW_KIND.PETS_CHANGE) {
        await tx.updateProperty(property.id, { pets_changes_pending: false });
      }
      await tx.updateInvitation(latest.id, {
        status,
        reviewed_at: now,
        reject_reason: reason,
      });
      return {
        kind,
        site,
        invitation: {
          ...latest,
          status,
          reviewed_at: now,
          reject_reason: reason,
        },
      };
    });
    await this.mailer.sendRejected({
      to: result.invitation.email,
      siteId,
      siteName: siteLabel(result.site),
      reason,
      kind: result.kind,
    });
    this.logger.log(
      `Provider site ${siteId}: ${result.kind} review rejected (${actor?.name ?? "admino"})`,
    );
    return toInvitationView(result.invitation);
  }

  // ---------------------------------------------------------------- helpers

  private pendingKind(
    latest: StoredInvitation | null,
    property: ClaimProperty,
  ): { kind: ReviewKind; latest: StoredInvitation } {
    const kind = pendingReview(
      latest?.status ?? null,
      property.pets_changes_pending,
    );
    if (kind === null || !latest) {
      throw claimException(CLAIM_ERROR.NOT_SUBMITTED);
    }
    return { kind, latest };
  }

  private async lockSite(
    tx: ProviderClaimsTx,
    siteId: number,
  ): Promise<ClaimSite> {
    const site = await tx.findSite(siteId, true);
    if (!site) {
      throw claimException(CLAIM_ERROR.SITE_NOT_FOUND);
    }
    return site;
  }

  private async lockProperty(
    tx: ProviderClaimsTx,
    siteId: number,
  ): Promise<ClaimProperty> {
    const property = await tx.findProperty(siteId, true);
    if (!property) {
      throw claimException(CLAIM_ERROR.PROPERTY_NOT_FOUND);
    }
    return property;
  }

  /** Locked provider site without a host account yet. */
  private async lockClaimableSite(
    tx: ProviderClaimsTx,
    siteId: number,
  ): Promise<ClaimSite> {
    const site = await this.lockSite(tx, siteId);
    await this.lockProperty(tx, siteId);
    if (site.profile_mode !== LEGACY_PROFILE_MODE.PROVIDER) {
      throw claimException(CLAIM_ERROR.NOT_PROVIDER);
    }
    if (site.user_id !== null) {
      throw claimException(CLAIM_ERROR.SITE_ALREADY_CLAIMED);
    }
    return site;
  }

  /** An "invited" row past expires_at the cron has not expired yet. */
  private async expireIfStale(
    tx: ProviderClaimsTx,
    invitation: StoredInvitation | null,
    now: Date,
  ): Promise<StoredInvitation | null> {
    if (
      invitation?.status === INVITATION_STATUS.INVITED &&
      new Date(invitation.expires_at).getTime() <= now.getTime()
    ) {
      await tx.updateInvitation(invitation.id, {
        status: INVITATION_STATUS.EXPIRED,
      });
      return { ...invitation, status: INVITATION_STATUS.EXPIRED };
    }
    return invitation;
  }

  private async issue(
    tx: ProviderClaimsTx,
    site: ClaimSite,
    email: string,
    actor: ClaimActorRef | null,
    now: Date,
  ): Promise<InviteResult> {
    // uslogin finds the profile by jsites1.email: it must be unique.
    if ((await tx.countOtherSitesWithEmail(email, site.id)) > 0) {
      throw claimException(CLAIM_ERROR.EMAIL_IN_USE_BY_SITE);
    }
    // One role per juser_profiles row: claim() rejects traveler accounts, so
    // never send a link the hotel cannot use.
    const profile = await tx.findProfileByEmail(email);
    if (profile?.role === TRAVELER_ROLE) {
      throw claimException(CLAIM_ERROR.EMAIL_IN_USE_BY_TRAVELER);
    }
    // Host session = one site (uslogin): an account already hosting another
    // site cannot claim this one.
    if (profile && (await tx.countOtherSitesOwnedByUser(profile.id, site.id)) > 0) {
      throw claimException(CLAIM_ERROR.ACCOUNT_HAS_SITE);
    }
    const { token, hash } = issueToken();
    const invitation = await tx.insertInvitation({
      site_id: site.id,
      email,
      token_hash: hash,
      expires_at: invitationExpiry(now),
      last_sent_at: now,
      invited_by: actor?.name ?? null,
    });
    return { invitation, token, siteName: siteLabel(site) };
  }

  private async sendInvitation(result: InviteResult): Promise<void> {
    await this.mailer.sendInvitation({
      to: result.invitation.email,
      siteId: result.invitation.site_id,
      siteName: result.siteName,
      token: result.token,
      expiresAt: new Date(result.invitation.expires_at),
      reminder: false,
    });
  }
}
