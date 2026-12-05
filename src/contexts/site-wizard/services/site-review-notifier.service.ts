import type { MailMessage } from "@/contexts/provider-claims/services/provider-claims-mailer.service";

import { Injectable, Logger } from "@nestjs/common";

import { bookingAdminRecipients, envs } from "@/shared/configs/envs";

import { MailQueueService } from "@/contexts/mail/mail-queue.service";
import {
  adminMail,
  adminSiteReviewUrl,
  escapeHtml,
  hostLoginUrl,
} from "@/contexts/provider-claims/services/provider-claims-mailer.service";
import {
  emailButton,
  emailQuote,
  renderEmailLayout,
  withEmailDevBanner,
} from "@/contexts/shared/utils/email-layout.util";

export interface SiteSubmittedInput {
  siteId: number;
  siteName: string;
  hostEmail: string | null;
  /** true when the host sends it again after a rejection. */
  resubmission?: boolean;
}

/**
 * Pure builder (tested): admin alert for an own-host listing submitted for
 * review from the wizard (step 7). Same layout and recipient as the hotel
 * claim admin emails (BOOKING_ADMIN_EMAILS); the button opens the unified
 * review queue (admino > REVISIÓN DE ALOJAMIENTOS). No guest or payment data.
 */
export function siteSubmittedAdminMail(input: SiteSubmittedInput): MailMessage {
  const email = (input.hostEmail ?? "").trim();
  return {
    to: bookingAdminRecipients(),
    ...adminMail({
      siteId: input.siteId,
      url: adminSiteReviewUrl(input.siteId),
      subject: input.resubmission
        ? `Alojamiento reenviado a revisión: ${input.siteName}`
        : `Alojamiento enviado a revisión: ${input.siteName}`,
      lines: [
        `Alojamiento #${input.siteId}: ${input.siteName}`,
        "Tipo: anfitrión propio (alta desde registrar-alojamiento)",
        `Email del anfitrión: ${email === "" ? "(sin email)" : email}`,
        input.resubmission
          ? "El anfitrión ha corregido lo que pediste. Revísalo y apruébalo o recházalo en Revisión de alojamientos."
          : "Revisa la ficha y apruébala (se publica) o recházala con el motivo en Revisión de alojamientos.",
      ],
    }),
  };
}

export interface SiteDecisionInput {
  to: string;
  siteName: string;
}

/** Pure builder (tested): the host's listing was approved and is now public. */
export function siteApprovedHostMail(input: SiteDecisionInput): MailMessage {
  const subject = `Tu alojamiento ${input.siteName} ya está publicado en Viajes4Patas`;
  const url = hostLoginUrl();
  const html = renderEmailLayout({
    title: subject,
    bodyHtml: `<p>Hola,</p>
<p>Hemos revisado <strong>${escapeHtml(input.siteName)}</strong> y ya está publicado en Viajes4Patas: los viajeros con perro ya pueden verlo y reservar.</p>
<p>Desde tu panel puedes gestionar las reservas, el calendario y actualizar la ficha cuando quieras.</p>
${emailButton(url, "Entrar en mi panel")}`,
  });
  return {
    to: input.to,
    subject,
    html,
    text: `Hemos revisado ${input.siteName} y ya está publicado en Viajes4Patas.\n\nEntrar: ${url}`,
  };
}

/** Pure builder (tested): the host has to fix the listing and submit again. */
export function siteRejectedHostMail(
  input: SiteDecisionInput & { reason: string },
): MailMessage {
  const subject = `Revisa tu alojamiento ${input.siteName} antes de publicarlo`;
  const url = hostLoginUrl();
  const html = renderEmailLayout({
    title: subject,
    bodyHtml: `<p>Hola,</p>
<p>Hemos revisado <strong>${escapeHtml(input.siteName)}</strong> y necesitamos que corrijas lo siguiente antes de publicarlo:</p>
${emailQuote(input.reason)}
<p>Entra en tu panel, abre «Editar alojamiento», haz los cambios y vuelve a enviarlo a revisión desde el último paso.</p>
${emailButton(url, "Entrar en mi panel")}`,
  });
  return {
    to: input.to,
    subject,
    html,
    text: `Hemos revisado ${input.siteName} y necesitamos que corrijas lo siguiente:\n\n${input.reason}\n\nVuelve a enviarlo a revisión desde tu panel: ${url}`,
  };
}

/**
 * Emails of the own-host review flow. Never throws: failures are logged and
 * the submission / decision goes on. Outside production every email goes to
 * BOOKING_DEV_EMAIL with the real recipient in the subject (same routing as
 * ProviderClaimsMailerService).
 */
@Injectable()
export class SiteReviewNotifierService {
  private readonly logger = new Logger(SiteReviewNotifierService.name);

  constructor(private readonly mailQueue: MailQueueService) {}

  notifySubmitted(input: SiteSubmittedInput): Promise<boolean> {
    return this.send(
      siteSubmittedAdminMail(input),
      `Admin submit email for site ${input.siteId}`,
    );
  }

  notifyApproved(
    input: SiteDecisionInput & { siteId: number },
  ): Promise<boolean> {
    return this.send(
      siteApprovedHostMail(input),
      `Approved email for site ${input.siteId}`,
    );
  }

  notifyRejected(
    input: SiteDecisionInput & { siteId: number; reason: string },
  ): Promise<boolean> {
    return this.send(
      siteRejectedHostMail(input),
      `Rejected email for site ${input.siteId}`,
    );
  }

  private async send(message: MailMessage, label: string): Promise<boolean> {
    try {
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
        this.logger.warn(`${label} not queued`);
      }
      return result.queued;
    } catch (error) {
      this.logger.error(
        `${label} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
}
