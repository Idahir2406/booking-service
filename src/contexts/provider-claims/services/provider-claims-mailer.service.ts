import { Injectable, Logger } from "@nestjs/common";

import { MailQueueService } from "../../mail/mail-queue.service";
import { bookingAdminRecipients, envs } from "../../shared/configs/envs";
import {
  emailButton,
  emailQuote,
  renderEmailLayout,
  withEmailDevBanner,
} from "../../shared/utils/email-layout.util";
import {
  CONTENT_CHANGE,
  type ContentChange,
  REVIEW_KIND,
  type ReviewKind,
} from "../domain/provider-claim";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function webBase(): string {
  return (envs.BOOKING_WEB_URL ?? envs.FRONTEND_URL).replace(/\/+$/, "");
}

/** Hotel activation link (web: xx/usactivate.php via .htaccess). */
export function activationUrl(token: string): string {
  return `${webBase()}/activar-ficha/${encodeURIComponent(token)}`;
}

/** admino base (BOOKING_ADMIN_URL or web + /admino). */
function adminBase(): string {
  return (envs.BOOKING_ADMIN_URL ?? `${webBase()}/admino`).replace(/\/+$/, "");
}

/** admino providers screen (imported Nuitee hotels: approve / reject). */
export function adminProvidersUrl(siteId: number): string {
  return `${adminBase()}/php/admProviders.php?site_id=${siteId}`;
}

/** admino site history (own-host listings: what the host filled in). */
export function adminSiteHistoryUrl(siteId: number): string {
  return `${adminBase()}/php/admHistorialAlojamiento.php?site_id=${siteId}`;
}

/**
 * admino unified review queue (REVISIÓN DE ALOJAMIENTOS): approve / reject
 * both own-host (booking) listings and claimed provider hotels. Every
 * "pending review" admin email links here.
 */
export function adminSiteReviewUrl(siteId: number): string {
  return `${adminBase()}/php/admRevisionAlojamientos.php?site_id=${siteId}`;
}

export function hostLoginUrl(): string {
  return `${webBase()}/login`;
}

const DATE_FORMAT = new Intl.DateTimeFormat("es-ES", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Europe/Madrid",
});

function button(href: string, label: string): string {
  return emailButton(href, label);
}

/** Shared V4P layout; the subject is the title and the inbox fallback. */
function layout(body: string, subject: string): string {
  return renderEmailLayout({ title: subject, bodyHtml: body });
}

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface InvitationMailInput {
  to: string;
  siteName: string;
  token: string;
  expiresAt: Date;
  reminder: boolean;
}

/** Pure builders (tested): Spanish emails of the hotel claim flow. */
export function invitationMail(input: InvitationMailInput): MailMessage {
  const name = escapeHtml(input.siteName);
  const url = activationUrl(input.token);
  const expires = DATE_FORMAT.format(input.expiresAt);
  const subject = input.reminder
    ? `Recordatorio: activa la ficha de ${input.siteName} en Viajes4Patas`
    : `Activa la ficha de ${input.siteName} en Viajes4Patas`;
  const intro = input.reminder
    ? `<p>Te recordamos que la ficha de <strong>${name}</strong> en Viajes4Patas sigue pendiente de activar.</p>`
    : `<p>Hemos preparado la ficha de <strong>${name}</strong> en Viajes4Patas, la web de viajes con perro.</p>`;
  const html = layout(
    `<p>Hola,</p>${intro}
<p>Para que la publiquemos necesitamos que la completes tú:</p>
<ol>
<li>Activa tu acceso con el botón y elige tu contraseña.</li>
<li>Completa la política de perros, los servicios, las fotos y la descripción.</li>
<li>Envíala a revisión. El equipo de Viajes4Patas la revisa antes de publicarla.</li>
</ol>
${button(url, "Activar mi ficha")}
<p>El enlace es personal, de un solo uso y caduca el <strong>${escapeHtml(expires)}</strong>.</p>
<p>El precio, la disponibilidad y la cancelación no se configuran aquí: se muestran en vivo desde tu channel manager o mayorista.</p>
<p>Si el botón no funciona, copia este enlace en el navegador:<br>${escapeHtml(url)}</p>`,
    subject,
  );
  const text = [
    "Hola,",
    input.reminder
      ? `Te recordamos que la ficha de ${input.siteName} en Viajes4Patas sigue pendiente de activar.`
      : `Hemos preparado la ficha de ${input.siteName} en Viajes4Patas.`,
    "Activa tu acceso, completa la política de perros, servicios, fotos y descripción y envíala a revisión.",
    `Activar: ${url}`,
    `El enlace es de un solo uso y caduca el ${expires}.`,
    "El precio, la disponibilidad y la cancelación se muestran en vivo desde tu channel manager o mayorista.",
  ].join("\n\n");
  return { to: input.to, subject, html, text };
}

export function publishedMail(input: {
  to: string;
  siteName: string;
  kind: ReviewKind;
}): MailMessage {
  const name = escapeHtml(input.siteName);
  const initial = input.kind === REVIEW_KIND.INITIAL;
  const subject = initial
    ? `Tu ficha ${input.siteName} ya está publicada en Viajes4Patas`
    : `Hemos aprobado los cambios de ${input.siteName}`;
  const lead = initial
    ? `<p>Hemos revisado la ficha de <strong>${name}</strong> y ya está publicada en Viajes4Patas.</p>`
    : `<p>Hemos revisado y aprobado los cambios de la política de perros de <strong>${name}</strong>. Ya se muestran en tu ficha.</p>`;
  const html = layout(
    `<p>Hola,</p>${lead}
<p>Puedes entrar en tu panel para actualizar la descripción, las fotos o la política de perros. Los cambios en la política de perros se revisan antes de publicarse.</p>
${button(hostLoginUrl(), "Entrar en mi panel")}`,
    subject,
  );
  return {
    to: input.to,
    subject,
    html,
    text: `${initial ? `La ficha de ${input.siteName} ya está publicada en Viajes4Patas.` : `Hemos aprobado los cambios de la política de perros de ${input.siteName}.`}\n\nEntrar: ${hostLoginUrl()}`,
  };
}

export function rejectedMail(input: {
  to: string;
  siteName: string;
  reason: string;
  kind: ReviewKind;
}): MailMessage {
  const name = escapeHtml(input.siteName);
  const initial = input.kind === REVIEW_KIND.INITIAL;
  const subject = initial
    ? `Revisa la ficha de ${input.siteName} antes de publicarla`
    : `Revisa los cambios de ${input.siteName}`;
  const html = layout(
    `<p>Hola,</p>
<p>Hemos revisado ${initial ? "la ficha" : "los cambios de la política de perros"} de <strong>${name}</strong> y necesitamos que corrijas lo siguiente:</p>
${emailQuote(input.reason)}
<p>Cuando lo tengas, vuelve a enviarla a revisión desde tu panel.</p>
${button(hostLoginUrl(), "Entrar en mi panel")}`,
    subject,
  );
  return {
    to: input.to,
    subject,
    html,
    text: `Hemos revisado ${input.siteName} y necesitamos que corrijas lo siguiente:\n\n${input.reason}\n\nEntrar: ${hostLoginUrl()}`,
  };
}

export function adminMail(input: {
  subject: string;
  lines: readonly string[];
  siteId: number;
  /** Admin page to open (default: admProviders for the site). */
  url?: string;
}): Omit<MailMessage, "to"> {
  const url = input.url ?? adminProvidersUrl(input.siteId);
  const items = input.lines
    .map(line => `<li>${escapeHtml(line)}</li>`)
    .join("");
  return {
    subject: input.subject,
    html: layout(
      `<p>${escapeHtml(input.subject)}</p><ul>${items}</ul>${button(url, "Abrir en admino")}`,
      input.subject,
    ),
    text: `${input.lines.join("\n")}\n\n${url}`,
  };
}

const CONTENT_CHANGE_LABEL: Readonly<Record<ContentChange, string>> = {
  [CONTENT_CHANGE.DESCRIPTION]: "la descripción",
  [CONTENT_CHANGE.PHOTOS]: "las fotos",
  [CONTENT_CHANGE.DOG_POLICY]:
    "la política de perros (se aplica ya, sin revisión)",
};

export interface SiteRef {
  siteId: number;
  siteName: string;
}

/**
 * Emails of the hotel claim flow (never throws; failures are logged without
 * the raw token). Outside production every email goes to BOOKING_DEV_EMAIL
 * with the real recipient in the subject, like ProviderNotifierService.
 */
@Injectable()
export class ProviderClaimsMailerService {
  private readonly logger = new Logger(ProviderClaimsMailerService.name);

  constructor(private readonly mailQueue: MailQueueService) {}

  private async send(message: MailMessage, label: string): Promise<boolean> {
    const production = envs.NODE_ENV === "production";
    try {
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
      return result.queued;
    } catch (error) {
      this.logger.error(`${label} email failed: ${errorMessage(error)}`);
      return false;
    }
  }

  sendInvitation(input: InvitationMailInput & SiteRef): Promise<boolean> {
    return this.send(
      invitationMail(input),
      `Invitation (site ${input.siteId}${input.reminder ? ", reminder" : ""})`,
    );
  }

  sendPublished(
    input: SiteRef & { to: string; kind: ReviewKind },
  ): Promise<boolean> {
    return this.send(publishedMail(input), `Published (site ${input.siteId})`);
  }

  sendRejected(
    input: SiteRef & { to: string; reason: string; kind: ReviewKind },
  ): Promise<boolean> {
    return this.send(rejectedMail(input), `Rejected (site ${input.siteId})`);
  }

  private sendAdmin(
    siteId: number,
    subject: string,
    lines: readonly string[],
    url?: string,
  ): Promise<boolean> {
    return this.send(
      {
        to: bookingAdminRecipients(),
        ...adminMail({ subject, lines, siteId, url }),
      },
      `Admin "${subject}"`,
    );
  }

  sendAdminSubmitted(
    input: SiteRef & { email: string; kind: ReviewKind },
  ): Promise<boolean> {
    const initial = input.kind === REVIEW_KIND.INITIAL;
    return this.sendAdmin(
      input.siteId,
      initial
        ? `Ficha de hotel enviada a revisión: ${input.siteName}`
        : `Cambio de política de perros pendiente: ${input.siteName}`,
      [
        `Alojamiento #${input.siteId}: ${input.siteName}`,
        "Tipo: hotel importado (Nuitee)",
        `Email del hotel: ${input.email}`,
        initial
          ? "Revisa la política de perros, la descripción y las fotos y aprueba o rechaza en Revisión de alojamientos."
          : "La ficha publicada mantiene la política anterior hasta que la apruebes en Revisión de alojamientos.",
      ],
      adminSiteReviewUrl(input.siteId),
    );
  }

  sendAdminRequestNew(
    input: SiteRef & { email: string; reason: string },
  ): Promise<boolean> {
    return this.sendAdmin(
      input.siteId,
      `Un hotel pide un nuevo enlace de activación: ${input.siteName}`,
      [
        `Alojamiento #${input.siteId}: ${input.siteName}`,
        `Email invitado: ${input.email}`,
        `Motivo: ${input.reason}`,
        'Si procede, usa "Reenviar" en admProviders.',
      ],
    );
  }

  sendAdminContentChange(
    input: SiteRef & { what: ContentChange; userId: number },
  ): Promise<boolean> {
    return this.sendAdmin(
      input.siteId,
      `El hotel ha cambiado ${CONTENT_CHANGE_LABEL[input.what]}: ${input.siteName}`,
      [
        `Alojamiento #${input.siteId}: ${input.siteName}`,
        `Usuario #${input.userId}`,
        "El cambio ya es visible en la ficha (no requiere aprobación).",
      ],
    );
  }
}
