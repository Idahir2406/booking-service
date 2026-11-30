import type {
  ClaimSite,
  ProviderClaimsStore,
  ProviderClaimsTx,
  StoredInvitation,
} from "../domain/provider-claims.port";

import { Inject, Injectable, Logger } from "@nestjs/common";

import { LEGACY_PROFILE_MODE } from "../../providers/admin/domain/provider-import";
import { claimException } from "../domain/claim-exceptions";
import {
  CLAIM_ERROR,
  HOST_ROLE,
  INVITATION_STATUS,
  type InvitationStatus,
  isBcryptHash,
  isContentChange,
  isTokenShape,
  hashToken,
  normalizeContactName,
  REVIEW_KIND,
  SUBMIT_DECISION,
  submitDecision,
  toIso,
  tokenProblem,
  toUserId,
  TRAVELER_ROLE,
} from "../domain/provider-claim";
import { PROVIDER_CLAIMS_STORE } from "../domain/provider-claims.port";
import { ProviderClaimsMailerService } from "./provider-claims-mailer.service";
import { siteLabel } from "./provider-invitations.service";

/** Admin emails triggered by the hotel are throttled per key. */
const ADMIN_MAIL_THROTTLE_MS = 30 * 60 * 1000;

export interface VerifyView {
  site_id: number;
  site_name: string;
  email: string;
  existing_user: boolean;
  existing_has_password: boolean;
  /** Email belongs to a traveler account: claim() rejects it, so the page must not offer linking. */
  existing_is_traveler: boolean;
}

export interface ClaimView {
  user_id: number;
  site_id: number;
  site_name: string;
  email: string;
  name: string;
  role: typeof HOST_ROLE;
}

export interface SubmitView {
  site_id: number;
  status: InvitationStatus;
  pets_changes_pending: boolean;
  submitted_at: string | null;
}

function bodyField(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)[key]
    : undefined;
}

function hasPassword(value: string | null): boolean {
  return (value ?? "").trim() !== "";
}

/**
 * Hotel side of the claim (web xx/usactivate.php + host wizard, through
 * PHP with X-Internal-Key): verify / claim the activation link, ask for a
 * new one, submit for review and report live content changes.
 */
@Injectable()
export class ProviderClaimsService {
  private readonly logger = new Logger(ProviderClaimsService.name);
  private readonly lastAdminMail = new Map<string, number>();

  constructor(
    @Inject(PROVIDER_CLAIMS_STORE) private readonly store: ProviderClaimsStore,
    private readonly mailer: ProviderClaimsMailerService,
  ) {}

  async verify(body: unknown, now: Date = new Date()): Promise<VerifyView> {
    const invitation = await this.usableInvitation(
      this.store,
      bodyField(body, "token"),
      now,
      false,
    );
    const site = await this.store.findSite(invitation.site_id);
    if (!site) {
      throw claimException(CLAIM_ERROR.INVALID_TOKEN);
    }
    const profile = await this.store.findProfileByEmail(invitation.email);
    return {
      site_id: site.id,
      site_name: siteLabel(site),
      email: invitation.email,
      existing_user: profile !== null,
      existing_has_password: profile !== null && hasPassword(profile.password),
      existing_is_traveler: profile !== null && profile.role === TRAVELER_ROLE,
    };
  }

  /**
   * One transaction: token (locked) -> profile (create or update, role
   * host) -> jsites1 (user_id, email, accepted) -> token used.
   */
  async claim(body: unknown, now: Date = new Date()): Promise<ClaimView> {
    const passwordHash = bodyField(body, "password_hash");
    if (!isBcryptHash(passwordHash)) {
      throw claimException(CLAIM_ERROR.WEAK_PASSWORD);
    }
    const name = normalizeContactName(bodyField(body, "contact_name"));
    if (name === null) {
      throw claimException(CLAIM_ERROR.INVALID_NAME);
    }
    const existingVerified = bodyField(body, "existing_verified") === true;
    const token = bodyField(body, "token");

    const view = await this.store.transaction(async (tx): Promise<ClaimView> => {
      const invitation = await this.usableInvitation(tx, token, now, true);
      const site = await tx.findSite(invitation.site_id, true);
      if (!site) {
        throw claimException(CLAIM_ERROR.INVALID_TOKEN);
      }
      if (site.profile_mode !== LEGACY_PROFILE_MODE.PROVIDER) {
        throw claimException(CLAIM_ERROR.NOT_PROVIDER);
      }
      if (site.user_id !== null) {
        throw claimException(CLAIM_ERROR.SITE_ALREADY_CLAIMED);
      }

      const profile = await tx.findProfileByEmail(invitation.email, true);
      let userId: number;
      if (profile) {
        if (profile.role === TRAVELER_ROLE) {
          throw claimException(CLAIM_ERROR.EMAIL_IN_USE_BY_TRAVELER);
        }
        if ((await tx.countOtherSitesOwnedByUser(profile.id, site.id)) > 0) {
          throw claimException(CLAIM_ERROR.ACCOUNT_HAS_SITE);
        }
        const withPassword = hasPassword(profile.password);
        if (withPassword && !existingVerified) {
          throw claimException(CLAIM_ERROR.EXISTING_PASSWORD_REQUIRED);
        }
        // PHP verified the current password (existing_verified) and sends
        // a fresh bcrypt of it, or of the new one: stored as is.
        await tx.updateProfile(profile.id, {
          role: HOST_ROLE,
          name,
          password: passwordHash,
        });
        userId = profile.id;
      } else {
        userId = await tx.insertProfile({
          email: invitation.email,
          name,
          password: passwordHash,
          role: HOST_ROLE,
        });
      }

      await tx.claimSite(site.id, userId, invitation.email);
      await tx.updateInvitation(invitation.id, {
        status: INVITATION_STATUS.CLAIMED,
        used_at: now,
        claimed_user_id: userId,
      });
      return {
        user_id: userId,
        site_id: site.id,
        site_name: siteLabel(site),
        email: invitation.email,
        name,
        role: HOST_ROLE,
      };
    });
    this.logger.log(
      `Provider site ${view.site_id} claimed by user ${view.user_id}`,
    );
    return view;
  }

  /** Expired/used link: asks V4P to resend. Never reveals anything. */
  async requestNew(body: unknown, now: Date = new Date()): Promise<{ ok: true }> {
    try {
      const token = bodyField(body, "token");
      if (!isTokenShape(token)) {
        return { ok: true };
      }
      const invitation = await this.store.findInvitationByHash(
        hashToken(token),
      );
      const problem = tokenProblem(invitation, now);
      if (
        !invitation ||
        (problem !== CLAIM_ERROR.EXPIRED_TOKEN &&
          problem !== CLAIM_ERROR.USED_TOKEN)
      ) {
        return { ok: true };
      }
      if (!this.takeThrottle(`request-new:${invitation.id}`, now)) {
        return { ok: true };
      }
      const site = await this.store.findSite(invitation.site_id);
      await this.mailer.sendAdminRequestNew({
        siteId: invitation.site_id,
        siteName: siteLabel(site),
        email: invitation.email,
        reason:
          problem === CLAIM_ERROR.EXPIRED_TOKEN
            ? "el enlace ha caducado"
            : "el enlace ya se usó",
      });
    } catch (error) {
      this.logger.error(
        `request-new failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return { ok: true };
  }

  async submit(
    siteId: number,
    body: unknown,
    now: Date = new Date(),
  ): Promise<SubmitView> {
    const userId = toUserId(bodyField(body, "user_id"));
    const result = await this.store.transaction(async tx => {
      const site = await this.ownedProviderSite(tx, siteId, userId, true);
      const property = await tx.findProperty(siteId, true);
      if (!property) {
        throw claimException(CLAIM_ERROR.NOT_PROVIDER);
      }
      const latest = await tx.findLatestInvitation(siteId, true);
      const decision = submitDecision(
        latest?.status ?? null,
        property.pets_changes_pending,
      );
      if (decision === SUBMIT_DECISION.INVALID || !latest) {
        throw claimException(CLAIM_ERROR.INVALID_STATE);
      }
      if (decision === SUBMIT_DECISION.ALREADY_PENDING) {
        return { site, invitation: latest, notify: null, pending: property.pets_changes_pending };
      }
      // No readiness check here (web owns the step checklist); approve
      // requires the dog policy draft (dog_policy_missing).
      if (decision === SUBMIT_DECISION.SUBMIT) {
        await tx.updateInvitation(latest.id, {
          status: INVITATION_STATUS.SUBMITTED,
          submitted_at: now,
          reject_reason: null,
        });
        return {
          site,
          invitation: {
            ...latest,
            status: INVITATION_STATUS.SUBMITTED,
            submitted_at: now,
            reject_reason: null,
          },
          notify: REVIEW_KIND.INITIAL,
          pending: false,
        };
      }
      // Post-publish: the published policy stays until V4P approves.
      await tx.updateProperty(property.id, { pets_changes_pending: true });
      await tx.updateInvitation(latest.id, {
        submitted_at: now,
        reject_reason: null,
      });
      return {
        site,
        invitation: { ...latest, submitted_at: now, reject_reason: null },
        notify: REVIEW_KIND.PETS_CHANGE,
        pending: true,
      };
    });
    // Only on a real transition (claimed -> submitted); repeated clicks
    // while pending return ALREADY_PENDING (notify null). A mail failure
    // never fails the submission.
    if (result.notify !== null) {
      try {
        await this.mailer.sendAdminSubmitted({
          siteId,
          siteName: siteLabel(result.site),
          email: result.invitation.email,
          kind: result.notify,
        });
      } catch (error) {
        this.logger.error(
          `Admin submit email failed for site ${siteId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return {
      site_id: siteId,
      status: result.invitation.status,
      pets_changes_pending: result.pending,
      submitted_at: toIso(result.invitation.submitted_at),
    };
  }

  /** Live description/photo edit of a provider profile: admin FYI email. */
  async notifyContentChange(
    siteId: number,
    body: unknown,
    now: Date = new Date(),
  ): Promise<{ ok: true }> {
    const what = bodyField(body, "what");
    if (!isContentChange(what)) {
      throw claimException(CLAIM_ERROR.INVALID_WHAT);
    }
    const userId = toUserId(bodyField(body, "user_id"));
    const site = await this.ownedProviderSite(this.store, siteId, userId, false);
    if (this.takeThrottle(`content:${siteId}:${what}`, now)) {
      await this.mailer.sendAdminContentChange({
        siteId,
        siteName: siteLabel(site),
        what,
        userId: userId as number,
      });
    }
    return { ok: true };
  }

  // ---------------------------------------------------------------- helpers

  private async usableInvitation(
    tx: ProviderClaimsTx,
    token: unknown,
    now: Date,
    lock: boolean,
  ): Promise<StoredInvitation> {
    if (!isTokenShape(token)) {
      throw claimException(CLAIM_ERROR.INVALID_TOKEN);
    }
    const invitation = await tx.findInvitationByHash(hashToken(token), lock);
    const problem = tokenProblem(invitation, now);
    if (problem !== null || !invitation) {
      throw claimException(problem ?? CLAIM_ERROR.INVALID_TOKEN);
    }
    return invitation;
  }

  private async ownedProviderSite(
    tx: ProviderClaimsTx,
    siteId: number,
    userId: number | null,
    lock: boolean,
  ): Promise<ClaimSite> {
    const site = await tx.findSite(siteId, lock);
    if (!site) {
      throw claimException(CLAIM_ERROR.SITE_NOT_FOUND);
    }
    if (userId === null || site.user_id !== userId) {
      throw claimException(CLAIM_ERROR.FORBIDDEN);
    }
    if (site.profile_mode !== LEGACY_PROFILE_MODE.PROVIDER) {
      throw claimException(CLAIM_ERROR.NOT_PROVIDER);
    }
    return site;
  }

  /** true = send now (and remember it); false = sent recently. */
  private takeThrottle(key: string, now: Date): boolean {
    const last = this.lastAdminMail.get(key);
    if (last !== undefined && now.getTime() - last < ADMIN_MAIL_THROTTLE_MS) {
      return false;
    }
    this.lastAdminMail.set(key, now.getTime());
    return true;
  }
}
