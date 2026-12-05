import type { MailMessage } from "@/contexts/provider-claims/services/provider-claims-mailer.service";

import { Injectable, Logger } from "@nestjs/common";

import { bookingAdminRecipients, envs } from "@/shared/configs/envs";

import { MailQueueService } from "@/contexts/mail/mail-queue.service";
import {
  adminMail,
  adminSiteHistoryUrl,
} from "@/contexts/provider-claims/services/provider-claims-mailer.service";
import { withEmailDevBanner } from "@/contexts/shared/utils/email-layout.util";

export interface SiteSubmittedInput {
  siteId: number;
  siteName: string;
  hostEmail: string | null;
}

/**
 * Pure builder (tested): admin alert for an own-host listing submitted for
 * review from the wizard (step 7). Same layout and recipient as the hotel
 * claim admin emails (BOOKING_ADMIN_EMAILS). No guest or payment data.
 */
export function siteSubmittedAdminMail(input: SiteSubmittedInput): MailMessage {
  const email = (input.hostEmail ?? "").trim();
  return {
    to: bookingAdminRecipients(),
    ...adminMail({
      siteId: input.siteId,
      url: adminSiteHistoryUrl(input.siteId),
      subject: `Alojamiento enviado a revisión: ${input.siteName}`,
      lines: [
        `Alojamiento #${input.siteId}: ${input.siteName}`,
        "Tipo: anfitrión propio (alta desde registrar-alojamiento)",
        `Email del anfitrión: ${email === "" ? "(sin email)" : email}`,
        "Revisa la ficha y actívala desde el backoffice si todo está correcto.",
      ],
    }),
  };
}

/**
 * Sends the admin alert of an own-host submission. Never throws: failures are
 * logged and the submission goes on. Outside production the email goes to
 * BOOKING_DEV_EMAIL with the real recipient in the subject (same routing as
 * ProviderClaimsMailerService).
 */
@Injectable()
export class SiteReviewNotifierService {
  private readonly logger = new Logger(SiteReviewNotifierService.name);

  constructor(private readonly mailQueue: MailQueueService) {}

  async notifySubmitted(input: SiteSubmittedInput): Promise<boolean> {
    try {
      const message = siteSubmittedAdminMail(input);
      const production = envs.NODE_ENV === "production";
      const result = await this.mailQueue.enqueue({
        to: production ? message.to : envs.BOOKING_DEV_EMAIL,
        subject: production
          ? message.subject
          : `[DEV → ${message.to}] ${message.subject}`,
        html: production
          ? message.html
          : withEmailDevBanner(message.html, message.to),
        text: message.text,
      });
      if (!result.queued) {
        this.logger.warn(
          `Admin submit email for site ${input.siteId} not queued`,
        );
      }
      return result.queued;
    } catch (error) {
      this.logger.error(
        `Admin submit email failed for site ${input.siteId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
}
