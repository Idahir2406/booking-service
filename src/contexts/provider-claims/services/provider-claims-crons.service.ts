import type { ProviderClaimsStore } from "../domain/provider-claims.port";

import { Inject, Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";

import { envs } from "../../shared/configs/envs";
import {
  INVITATION_STATUS,
  issueToken,
  REMINDER_ACTION,
  reminderAction,
} from "../domain/provider-claim";
import { PROVIDER_CLAIMS_STORE } from "../domain/provider-claims.port";
import { ProviderClaimsMailerService } from "./provider-claims-mailer.service";
import { siteLabel } from "./provider-invitations.service";

const BATCH = 500;

export interface InvitationCronSummary {
  reminded: number;
  expired: number;
  errors: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Daily: unused invitations get a reminder every 3 days (max 2). Each
 * reminder rotates the token (only its hash is stored, so the previous link
 * stops working) and never extends expires_at; past it they expire.
 * PROVIDER_CRONS_ENABLED=false disables it, like the other provider crons.
 */
@Injectable()
export class ProviderClaimsCronsService {
  private readonly logger = new Logger(ProviderClaimsCronsService.name);
  private running = false;

  constructor(
    @Inject(PROVIDER_CLAIMS_STORE) private readonly store: ProviderClaimsStore,
    private readonly mailer: ProviderClaimsMailerService,
  ) {}

  @Cron("0 10 * * *", { timeZone: "Europe/Madrid" })
  async invitationsCron(): Promise<InvitationCronSummary | null> {
    if (!envs.PROVIDER_CRONS_ENABLED || this.running) {
      return null;
    }
    this.running = true;
    try {
      return await this.runInvitations();
    } catch (error) {
      this.logger.error(`Invitation cron failed: ${errorMessage(error)}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  async runInvitations(now: Date = new Date()): Promise<InvitationCronSummary> {
    const summary: InvitationCronSummary = { reminded: 0, expired: 0, errors: 0 };
    const rows = await this.store.findInvitationsByStatus(
      INVITATION_STATUS.INVITED,
      BATCH,
    );
    for (const row of rows) {
      if (reminderAction(row, now) === REMINDER_ACTION.NONE) {
        continue;
      }
      try {
        const outcome = await this.process(row.id, row.token_hash, now);
        if (outcome === REMINDER_ACTION.EXPIRE) {
          summary.expired += 1;
        } else if (outcome === REMINDER_ACTION.REMIND) {
          summary.reminded += 1;
        }
      } catch (error) {
        summary.errors += 1;
        this.logger.error(
          `Invitation #${row.id} cron step failed: ${errorMessage(error)}`,
        );
      }
    }
    if (summary.reminded + summary.expired + summary.errors > 0) {
      this.logger.log(
        `Invitation cron: ${summary.reminded} reminded, ${summary.expired} expired, ${summary.errors} errors`,
      );
    }
    return summary;
  }

  /** Re-reads the row locked (an admin may have resent/revoked it). */
  private async process(
    id: number,
    tokenHash: string,
    now: Date,
  ): Promise<string> {
    const result = await this.store.transaction(async tx => {
      const invitation = await tx.findInvitationByHash(tokenHash, true);
      if (!invitation || invitation.id !== id) {
        return null;
      }
      const action = reminderAction(invitation, now);
      if (action === REMINDER_ACTION.EXPIRE) {
        await tx.updateInvitation(id, { status: INVITATION_STATUS.EXPIRED });
        return { action, invitation, token: null, siteName: "" };
      }
      if (action !== REMINDER_ACTION.REMIND) {
        return null;
      }
      const { token, hash } = issueToken();
      await tx.updateInvitation(id, {
        token_hash: hash,
        reminders_sent: invitation.reminders_sent + 1,
        last_sent_at: now,
      });
      const site = await tx.findSite(invitation.site_id);
      return { action, invitation, token, siteName: siteLabel(site) };
    });
    if (!result) {
      return REMINDER_ACTION.NONE;
    }
    if (result.token !== null) {
      await this.mailer.sendInvitation({
        to: result.invitation.email,
        siteId: result.invitation.site_id,
        siteName: result.siteName,
        token: result.token,
        expiresAt: new Date(result.invitation.expires_at),
        reminder: true,
      });
    }
    return result.action;
  }
}
