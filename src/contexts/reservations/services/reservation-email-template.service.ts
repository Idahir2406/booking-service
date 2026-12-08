import type {
  BuiltReservationEmail,
  HostNoticeEmailPayload,
  HostNoticeEmailType,
  IncidentMessageEmailPayload,
  IncidentMessageEmailType,
  IncidentMessageEvent,
  ReservationEmailPayload,
  ReservationEmailType,
} from "../types/reservation-email.types";

import { Injectable, Logger } from "@nestjs/common";

import { timezoneLabel } from "../../payments/domain/cancellation-policy";
import { bookingAdminRecipients } from "../../shared/configs/envs";
import {
  emailAmountRows,
  emailButton,
  emailCard,
  emailDetailRows,
  emailQuote,
  emailSectionTitle,
  renderEmailLayout,
} from "../../shared/utils/email-layout.util";
import {
  INCIDENT_MESSAGE_EMAIL,
  INCIDENT_MESSAGE_EVENT,
} from "../types/reservation-email.types";
import {
  INCIDENT_AUTHOR,
  incidentRef,
} from "../utils/reservation-incident.util";
import { formatParty } from "../utils/reservation-party.util";

/** Spanish labels for the incident emails (same texts as cv_inc_type_*). */
const INCIDENT_TYPE_LABEL: Record<string, string> = {
  before_arrival: "Antes de llegar",
  during_stay: "Durante la estancia",
  dog_issue: "Problema con mi perro",
  conditions_not_respected: "No se han respetado las condiciones",
  charge_issue: "Problema con un cobro",
  refund_issue: "Problema con un reembolso",
  force_majeure_cancellation: "Cancelación por circunstancia excepcional",
  no_show: "No presentación indicada por el alojamiento",
  other: "Otro",
};

/** Same texts as cv_inc_status_*. */
const INCIDENT_STATUS_LABEL: Record<string, string> = {
  received: "Recibida",
  in_review: "En revisión",
  needs_info: "Necesitamos información",
  resolved: "Resuelta",
};

const STRIPE_CHECK_HINT =
  "Revisa tu cuenta de cobros desde Mi perfil > Reservas > «Ver mis cobros en Stripe».";

const TRAVELER_REPLY_HINT =
  "Para responder, escribe en la conversación de la incidencia desde tu panel (no respondas a este email).";

const HOST_REPLY_HINT =
  "Para responder, escribe en la pestaña Incidencias de tu panel (no respondas a este email). Viajes 4 Patas revisa tus mensajes antes de mostrarlos al viajero.";

/** Who reads one incident email (recipient side). */
const INCIDENT_EMAIL_SIDE = {
  ADMIN: "admin",
  TRAVELER: "traveler",
  HOST: "host",
} as const;

type IncidentEmailSide =
  (typeof INCIDENT_EMAIL_SIDE)[keyof typeof INCIDENT_EMAIL_SIDE];

interface IncidentEmailCopy {
  subject: string;
  intro: string;
  bodyTitle: string;
}

/** Who reads a V4P message, for the admin copy ("enviado al viajero"...). */
function adminAudienceText(payload: IncidentMessageEmailPayload): string {
  const traveler = payload.visible_to_traveler !== false;
  const host = payload.visible_to_host !== false;
  if (traveler && host) {
    return "al viajero y al alojamiento";
  }
  if (traveler) {
    return "solo al viajero";
  }
  if (host) {
    return "solo al alojamiento";
  }
  return "";
}

interface ReservationBlock {
  resCode: string;
  totalFmt: string;
  html: string;
}

/** Plain-text outros are wrapped in a paragraph; HTML ones go as they are. */
function outroHtml(outro: string): string {
  const value = outro.trim();
  if (value === "") {
    return "";
  }
  return value.startsWith("<") ? value : `<p>${value}</p>`;
}

interface DispatchConfig {
  subject: string;
  intro: string;
  outro?: string;
  roleLabel: string;
  extraHtml?: string;
}

@Injectable()
export class ReservationEmailTemplateService {
  private readonly logger = new Logger(ReservationEmailTemplateService.name);

  build(
    emailType: ReservationEmailType,
    payload: ReservationEmailPayload,
  ): BuiltReservationEmail | null {
    const block = this.formatReservationBlock(payload);
    const guestEmail = (payload.guest_email ?? "").trim();
    const hostEmail = (payload.host_email ?? "").trim();
    const adminEmail = (payload.admin_email ?? bookingAdminRecipients()).trim();

    const dispatch = (
      to: string,
      config: DispatchConfig,
    ): BuiltReservationEmail | null => {
      if (to === "") {
        this.logger.warn(
          `Email ${emailType} skipped for reservation #RES-${payload.reservation_id}: missing recipient (${config.roleLabel})`,
        );
        return null;
      }
      const subject = `${config.subject} ${block.resCode}`;
      return {
        to,
        subject,
        html: renderEmailLayout({
          title: subject,
          heading: config.subject,
          bodyHtml: this.buildBody(block, config),
        }),
        roleLabel: config.roleLabel,
      };
    };

    switch (emailType) {
      case "payment_confirmed_guest": {
        return dispatch(guestEmail, {
          subject: "Confirmación de reserva",
          intro: "Tu reserva ha sido confirmada.",
          roleLabel: "huésped",
          extraHtml: this.confirmationBreakdownHtml(payload, "guest"),
        });
      }

      case "payment_confirmed_host": {
        return dispatch(hostEmail, {
          subject: "Nueva reserva",
          intro: "Has recibido una nueva reserva.",
          outro: "Revisa la reserva en tu panel.",
          roleLabel: "anfitrión",
          extraHtml: this.confirmationBreakdownHtml(payload, "host"),
        });
      }

      case "reservation_confirmed_admin": {
        const provider = payload.provider ? " · proveedor Nuitee" : "";
        return dispatch(adminEmail, {
          subject: "Nueva reserva en el portal",
          intro: `Se ha confirmado una nueva reserva en ${this.escapeHtml(payload.site_name ?? "un alojamiento")} (#${String(payload.site_id ?? "?")})${provider}.`,
          outro:
            "Puedes verla en admino → Operaciones reservas → Reservas del portal.",
          roleLabel: "admin",
          extraHtml: this.confirmationBreakdownHtml(payload, "host"),
        });
      }

      case "cancelled_guest_refund": {
        return dispatch(guestEmail, {
          subject: "Reserva cancelada",
          intro: "Tu reserva ha sido cancelada.",
          roleLabel: "huésped",
          extraHtml: `<p>${this.escapeHtml("Se ha procesado el reembolso.")}</p><br>`,
        });
      }

      case "cancelled_guest_no_refund": {
        return dispatch(guestEmail, {
          subject: "Reserva cancelada",
          intro: "Tu reserva ha sido cancelada sin reembolso.",
          roleLabel: "huésped",
        });
      }

      case "cancelled_host": {
        return dispatch(hostEmail, {
          subject: "Reserva cancelada",
          intro: "Una reserva ha sido cancelada.",
          roleLabel: "anfitrión",
        });
      }

      case "finalized_guest_feedback": {
        const feedbackUrl = (payload.feedback_url ?? "").trim();
        let linkHtml = "";
        if (feedbackUrl !== "") {
          linkHtml = emailButton(feedbackUrl, "Valorar tu estancia");
        }
        return dispatch(guestEmail, {
          subject: "Cuéntanos tu experiencia",
          intro: "Tu estancia ha finalizado. Valora o reporta incidencias.",
          roleLabel: "huésped",
          extraHtml: linkHtml,
        });
      }

      case "finalized_host": {
        return dispatch(hostEmail, {
          subject: "Estancia finalizada",
          intro:
            "Has finalizado la estancia. El huésped tiene 24h para valorar.",
          roleLabel: "anfitrión",
        });
      }

      case "feedback_review_guest": {
        return dispatch(guestEmail, {
          subject: "Gracias por tu valoración",
          intro: "Hemos recibido tu valoración. ¡Gracias!",
          roleLabel: "huésped",
        });
      }

      case "feedback_review_host": {
        return dispatch(hostEmail, {
          subject: "Fondos liberados",
          intro:
            "Los fondos de la reserva han sido liberados tras la valoración del huésped.",
          roleLabel: "anfitrión",
        });
      }

      case "feedback_report_guest": {
        return dispatch(guestEmail, {
          subject: "Incidencia recibida",
          intro: "Hemos recibido tu reporte. Lo revisaremos.",
          roleLabel: "huésped",
        });
      }

      case "feedback_report_host": {
        return dispatch(hostEmail, {
          subject: "Fondos retenidos",
          intro:
            "El huésped ha reportado una incidencia. Los fondos quedan retenidos.",
          roleLabel: "anfitrión",
        });
      }

      case "feedback_report_admin": {
        const reportReason = (payload.report_reason ?? "").trim();
        const comment = (payload.comment ?? "").trim();
        let extra = `<p><strong>${this.escapeHtml(reportReason)}</strong></p>`;
        if (comment !== "") {
          extra += `<p>${this.escapeHtml(comment)}</p><br>`;
        }
        return dispatch(adminEmail, {
          subject: "Nueva disputa de reserva",
          intro: "Se ha abierto una disputa.",
          roleLabel: "admin",
          extraHtml: extra,
        });
      }

      case "payout_released_host": {
        return dispatch(hostEmail, {
          subject: "Fondos liberados",
          intro: "Los fondos han sido transferidos a tu cuenta.",
          roleLabel: "anfitrión",
        });
      }

      case "payout_released_guest": {
        return dispatch(guestEmail, {
          subject: "Gracias por tu estancia",
          intro: "Gracias por confiar en viajes4patas.",
          roleLabel: "huésped",
        });
      }

      case "payout_failed_host": {
        const err = (payload.error_message ?? "").trim();
        const extra = err === "" ? "" : `<p>${this.escapeHtml(err)}</p><br>`;
        return dispatch(hostEmail, {
          subject: "Error al liberar fondos",
          intro: "No se pudo transferir el pago.",
          roleLabel: "anfitrión",
          extraHtml: extra,
          outro: `<p>${this.escapeHtml(STRIPE_CHECK_HINT)}</p>`,
        });
      }

      case "payout_failed_admin": {
        const err = (payload.error_message ?? "").trim();
        const extra = err === "" ? "" : `<p>${this.escapeHtml(err)}</p><br>`;
        return dispatch(adminEmail, {
          subject: "Error transfer Stripe",
          intro: "Fallo al liberar fondos de reserva.",
          roleLabel: "admin",
          extraHtml: extra,
        });
      }

      case "refund_processed_guest": {
        return dispatch(guestEmail, {
          subject: "Reembolso procesado",
          intro: "Tu reembolso ha sido procesado.",
          roleLabel: "huésped",
        });
      }

      case "payment_after_expiry_refund_guest": {
        return dispatch(guestEmail, {
          subject: "Pago reembolsado",
          intro:
            "Hemos recibido tu pago cuando la reserva ya había expirado y las fechas ya no están disponibles.",
          outro:
            "Te hemos devuelto el importe íntegro. El reembolso puede tardar unos días en aparecer en tu cuenta.",
          roleLabel: "huésped",
        });
      }

      case "payment_after_expiry_refund_admin": {
        return dispatch(adminEmail, {
          subject: "Reembolso automático (pago tras expiración)",
          intro:
            "Se recibió un pago de una reserva expirada/cancelada sin disponibilidad; se ha reembolsado automáticamente.",
          roleLabel: "admin",
        });
      }

      case "refund_processed_host": {
        return dispatch(hostEmail, {
          subject: "Reembolso procesado",
          intro: "Se ha procesado un reembolso al huésped.",
          roleLabel: "anfitrión",
        });
      }

      case "refund_failed_guest": {
        const err = (payload.error_message ?? "").trim();
        return dispatch(guestEmail, {
          subject: "Reembolso no completado",
          intro:
            "No hemos podido completar tu reembolso. Nuestro equipo lo revisará.",
          outro: err === "" ? "" : `<p>${this.escapeHtml(err)}</p>`,
          roleLabel: "huésped",
        });
      }

      case "refund_failed_host": {
        return dispatch(hostEmail, {
          subject: "Reembolso no completado",
          intro: "Un reembolso al huésped no se ha completado en Stripe.",
          roleLabel: "anfitrión",
        });
      }

      case "refund_failed_admin": {
        const err = (payload.error_message ?? "").trim();
        return dispatch(adminEmail, {
          subject: "Reembolso fallido",
          intro: "Stripe ha devuelto un reembolso como fallido.",
          roleLabel: "admin",
          extraHtml: err === "" ? "" : `<p>${this.escapeHtml(err)}</p><br>`,
        });
      }

      case "force_majeure_review_admin": {
        return dispatch(adminEmail, {
          subject: "Cancelación por fuerza mayor",
          intro:
            "Un viajero ha cancelado por fuerza mayor; revisa el reembolso pendiente.",
          roleLabel: "admin",
        });
      }

      case "incident_opened_admin": {
        const incidentType = (payload.report_reason ?? "").trim();
        const description = (payload.comment ?? "").trim();
        let extra = `<p><strong>${this.escapeHtml(incidentType)}</strong></p>`;
        if (description !== "") {
          extra += `<p>${this.escapeHtml(description)}</p><br>`;
        }
        return dispatch(adminEmail, {
          subject: payload.refund
            ? "Incidencia del viajero (payout bloqueado)"
            : "Incidencia del viajero",
          intro: "Un viajero ha abierto una incidencia desde su panel.",
          roleLabel: "admin",
          extraHtml: extra,
        });
      }

      case "exceptional_refund_review_admin": {
        const amount = payload.total_cents ?? 0;
        return dispatch(adminEmail, {
          subject: "Reembolso excepcional solicitado",
          intro: `Un anfitrión ha solicitado un reembolso excepcional de ${this.money(amount)}.`,
          roleLabel: "admin",
        });
      }

      case "no_show_reported_guest": {
        return dispatch(guestEmail, {
          subject: "El alojamiento indica que no te presentaste",
          intro:
            "El alojamiento ha indicado que no llegaste a tu estancia. Hemos abierto una incidencia y el equipo de viajes4patas la revisará antes de aplicar la política de no presentación de tu reserva.",
          outro: `<p>${this.escapeHtml("Si sí llegaste o hubo algún problema, cuéntanoslo desde la pestaña Incidencias de tu panel.")}</p>`,
          roleLabel: "huésped",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "no_show_reported_admin": {
        return dispatch(adminEmail, {
          subject: "No-show indicado por el alojamiento (payout bloqueado)",
          intro:
            "El alojamiento ha marcado esta reserva como no presentada. Revísalo en la incidencia del backoffice para confirmar o rechazar el no-show.",
          roleLabel: "admin",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "no_show_confirmed_guest": {
        const refund = payload.refund_cents ?? 0;
        return dispatch(guestEmail, {
          subject: "No presentación confirmada",
          intro:
            refund > 0
              ? `Hemos confirmado la no presentación y aplicado la política de tu reserva. Te devolvemos ${this.money(refund)}; puede tardar unos días en aparecer en tu cuenta.`
              : "Hemos confirmado la no presentación y aplicado la política de tu reserva, que no contempla devolución.",
          roleLabel: "huésped",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "no_show_confirmed_host": {
        const refund = payload.refund_cents ?? 0;
        return dispatch(hostEmail, {
          subject: "No presentación confirmada",
          intro:
            refund > 0
              ? `Hemos confirmado la no presentación. Según la política de la reserva se devuelven ${this.money(refund)} al viajero y el resto se te liquidará en breve.`
              : "Hemos confirmado la no presentación. Según la política de la reserva no hay devolución y el importe se te liquidará en breve.",
          roleLabel: "anfitrión",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "no_show_rejected_guest": {
        return dispatch(guestEmail, {
          subject: "Incidencia de no presentación cerrada",
          intro:
            "Hemos revisado la incidencia y no se aplica la no presentación. Tu reserva sigue como estaba.",
          roleLabel: "huésped",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "no_show_rejected_host": {
        return dispatch(hostEmail, {
          subject: "No presentación no confirmada",
          intro:
            "Hemos revisado la no presentación indicada y no se confirma. La reserva sigue su curso normal: finalízala cuando termine la estancia.",
          roleLabel: "anfitrión",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "host_cannot_host_admin": {
        return dispatch(adminEmail, {
          subject: "Imposibilidad de alojar comunicada (payout bloqueado)",
          intro:
            "El alojamiento comunica que no puede alojar esta reserva. La reserva sigue confirmada y el pago al anfitrión está bloqueado hasta que la revises en la incidencia del backoffice (aprobar = cancelar con reembolso total al viajero; rechazar = la estancia sigue).",
          roleLabel: "admin",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "host_cannot_host_host": {
        return dispatch(hostEmail, {
          subject: "Hemos recibido tu aviso de imposibilidad de alojar",
          intro:
            "El equipo de viajes4patas revisará tu aviso y se pondrá en contacto con el viajero. La reserva no se cancela automáticamente: sigue confirmada hasta que te confirmemos la resolución.",
          roleLabel: "anfitrión",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "host_cannot_host_cancelled_guest": {
        const refund = payload.refund_cents ?? 0;
        return dispatch(guestEmail, {
          subject: "Tu reserva ha sido cancelada por el alojamiento",
          intro:
            refund > 0
              ? `El alojamiento no puede atender tu estancia y hemos cancelado la reserva. Te devolvemos el importe íntegro (${this.money(refund)}); puede tardar unos días en aparecer en tu cuenta. Sentimos las molestias.`
              : "El alojamiento no puede atender tu estancia y hemos cancelado la reserva. No se te ha realizado ningún cobro. Sentimos las molestias.",
          outro: `<p>${this.escapeHtml("Si necesitas ayuda para encontrar otro alojamiento, escríbenos y te ayudamos.")}</p>`,
          roleLabel: "huésped",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "host_cannot_host_cancelled_host": {
        const refund = payload.refund_cents ?? 0;
        return dispatch(hostEmail, {
          subject: "Reserva cancelada por imposibilidad de alojar",
          intro:
            refund > 0
              ? `Hemos cancelado la reserva tras revisar tu aviso y devuelto ${this.money(refund)} al viajero. No recibirás pago por esta reserva y las fechas vuelven a estar disponibles.`
              : "Hemos cancelado la reserva tras revisar tu aviso. Las fechas vuelven a estar disponibles.",
          roleLabel: "anfitrión",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "host_cannot_host_rejected_host": {
        return dispatch(hostEmail, {
          subject: "Tu aviso de imposibilidad de alojar no se ha aprobado",
          intro:
            "Hemos revisado tu aviso y la reserva sigue confirmada: el viajero cuenta con su estancia. Si tienes dudas, contacta con el equipo de viajes4patas.",
          roleLabel: "anfitrión",
          extraHtml: this.noteHtml(payload.note),
        });
      }

      case "deferred_charge_succeeded_traveler": {
        const amount = payload.amount_cents ?? payload.total_cents ?? 0;
        return dispatch(guestEmail, {
          subject: "Cobro de tu reserva realizado",
          intro: `Hemos cobrado ${this.money(amount)} de tu reserva con la tarjeta que guardaste al reservar. Tu reserva sigue confirmada.`,
          roleLabel: "huésped",
        });
      }

      case "deferred_charge_failed_traveler": {
        const deadline = this.formatInstant(
          payload.deadline_at,
          payload.timezone,
        );
        const payUrl = (payload.pay_url ?? "").trim();
        const link = payUrl === "" ? "" : emailButton(payUrl, "Pagar reserva");
        return dispatch(guestEmail, {
          subject: "No hemos podido cobrar tu reserva",
          intro:
            "No hemos podido cobrar tu reserva con la tarjeta que guardaste (el banco la ha rechazado o pide una verificación).",
          extraHtml: link,
          outro: `<p>${this.escapeHtml(
            deadline === ""
              ? "Paga la reserva desde tu panel lo antes posible; si no, se cancelará."
              : `Tienes hasta el ${deadline} para pagarla desde tu panel. Si no, la reserva se cancelará automáticamente.`,
          )}</p>`,
          roleLabel: "huésped",
        });
      }

      case "deferred_charge_failed_host": {
        const deadline = this.formatInstant(
          payload.deadline_at,
          payload.timezone,
        );
        return dispatch(hostEmail, {
          subject: "Cobro pendiente de una reserva",
          intro: `No hemos podido cobrar esta reserva al viajero. Le hemos pedido que la pague${deadline === "" ? "" : ` antes del ${deadline}`}; si no lo hace, se cancelará y las fechas quedarán libres.`,
          roleLabel: "anfitrión",
        });
      }

      case "regularization_expired_traveler": {
        return dispatch(guestEmail, {
          subject: "Reserva cancelada por falta de pago",
          intro:
            "No hemos recibido el pago de tu reserva dentro del plazo, así que se ha cancelado. No se te ha cobrado nada.",
          roleLabel: "huésped",
        });
      }

      case "regularization_expired_host": {
        return dispatch(hostEmail, {
          subject: "Reserva cancelada por falta de pago",
          intro:
            "El viajero no ha pagado la reserva dentro del plazo, así que se ha cancelado y las fechas vuelven a estar disponibles.",
          roleLabel: "anfitrión",
        });
      }

      case "deferred_penalty_failed_admin": {
        const amount = payload.amount_cents ?? 0;
        const err = (payload.error_message ?? "").trim();
        return dispatch(adminEmail, {
          subject: "Penalización de cancelación no cobrada",
          intro: `El viajero ha cancelado una reserva con cobro diferido fuera del plazo gratuito y no se ha podido cobrar la penalización de ${this.money(amount)}. Se ha abierto una incidencia.`,
          roleLabel: "admin",
          extraHtml: err === "" ? "" : `<p>${this.escapeHtml(err)}</p><br>`,
        });
      }

      case "provider_reservation_confirmed": {
        return dispatch(guestEmail, {
          subject: "Reserva confirmada",
          intro:
            "Tu reserva está confirmada por el alojamiento. Guarda este email: es tu bono de reserva.",
          roleLabel: "huésped",
          extraHtml:
            this.providerVoucherHtml(payload) +
            this.confirmationBreakdownHtml(payload, "guest"),
        });
      }

      case "provider_reservation_hotel": {
        return dispatch((payload.provider_hotel_email ?? "").trim(), {
          subject: "Nueva reserva desde Viajes4Patas",
          intro:
            "Un viajero con perro ha reservado en tu hotel a través de Viajes4Patas. La reserva te llega también por tu channel o extranet; aquí tienes los detalles para preparar su llegada.",
          outro:
            "Viajes4Patas no cobra los importes «a pagar en el hotel»: cóbralos directamente al viajero durante su estancia.",
          roleLabel: "hotel",
          extraHtml: this.providerHotelHtml(payload),
        });
      }

      case "provider_reservation_failed": {
        return dispatch(guestEmail, {
          subject: "No hemos podido confirmar tu reserva",
          intro:
            "El alojamiento no ha podido confirmar tu reserva (ya no quedaba disponibilidad a ese precio). No se te ha cobrado nada: hemos anulado la retención de tu tarjeta. Según tu banco, puede tardar unos días en desaparecer del extracto.",
          roleLabel: "huésped",
          extraHtml: this.providerAlternativesHtml(payload),
        });
      }

      case "provider_reservation_admin_alert": {
        const alert = (payload.provider?.alert ?? "").trim();
        return dispatch(adminEmail, {
          subject: "Revisar reserva de proveedor",
          intro: "Una reserva de proveedor (Nuitee) necesita revisión manual.",
          roleLabel: "admin",
          extraHtml: alert === "" ? "" : `<p>${this.escapeHtml(alert)}</p><br>`,
        });
      }

      default: {
        return null;
      }
    }
  }

  /**
   * Provider hotel notice: booking refs, room, board, dogs, cribs and the
   * pay-at-hotel block. No online price (the hotel is paid by its channel).
   */
  private providerHotelHtml(payload: ReservationEmailPayload): string {
    const details = payload.provider ?? {};
    const rows: [string, string][] = [];
    if (details.hotel_confirmation_code) {
      rows.push(["Código de confirmación", details.hotel_confirmation_code]);
    }
    if (details.booking_id) {
      rows.push(["Localizador", details.booking_id]);
    }
    if (details.room_name) {
      rows.push(["Habitación", details.room_name]);
    }
    if (details.board_name) {
      rows.push(["Régimen", details.board_name]);
    }
    let html = rows.length > 0 ? emailCard(emailDetailRows(rows)) : "";
    html += this.dogsHtml(payload);
    html += this.payAtPropertyHtml(payload, "hotel");
    const cribsCount = payload.cribs_count ?? 0;
    if (cribsCount > 0) {
      html += `<p><strong>${this.escapeHtml("Cunas solicitadas")}</strong><br>${this.escapeHtml(String(cribsCount))}</p><br>`;
    }
    const scheduleText = (payload.schedule_text ?? "").trim();
    if (scheduleText !== "") {
      html += `<p><strong>${this.escapeHtml("Horario")}</strong><br>${this.escapeHtml(scheduleText)}</p><br>`;
    }
    return html;
  }

  private dogsHtml(payload: ReservationEmailPayload): string {
    const dogs = payload.dogs ?? [];
    if (dogs.length === 0) {
      return "";
    }
    let html = `<p><strong>${this.escapeHtml("Perros declarados")}</strong></p><ul>`;
    for (const dog of dogs) {
      const parts = [
        dog.name ?? "Perro",
        `${dog.weight_kg} kg`,
        dog.size ?? "",
        dog.is_ppp ? "PPP" : "",
      ].filter(part => part !== "");
      html += `<li>${this.escapeHtml(parts.join(" · "))}</li>`;
    }
    return `${html}</ul>`;
  }

  /**
   * Lines the traveler pays at the hotel (provider sites): own block with
   * subtotal and an explicit note that V4P does not charge them.
   */
  private payAtPropertyHtml(
    payload: ReservationEmailPayload,
    audience: "guest" | "hotel",
  ): string {
    const lines = (payload.price_lines ?? []).filter(
      line => line.pay_at_property === true,
    );
    if (lines.length === 0) {
      return "";
    }
    const rows: [string, string][] = lines.map(line => [
      line.detail ? `${line.description} (${line.detail})` : line.description,
      this.money(line.amount_cents),
    ]);
    const subtotal = lines.reduce((sum, line) => sum + line.amount_cents, 0);
    const note =
      audience === "guest"
        ? "Estos importes no se cobran en Viajes4Patas: los pagas directamente en el hotel durante tu estancia. Son una estimación según los precios del hotel."
        : "El viajero pagará estos importes directamente en el hotel. Viajes4Patas no los cobra.";
    return (
      `<p><strong>${this.escapeHtml("A pagar en el hotel")}</strong></p>` +
      emailAmountRows(rows, [
        "Total a pagar en el hotel",
        this.money(subtotal),
      ]) +
      `<p>${this.escapeHtml(note)}</p><br>`
    );
  }

  /** Provider voucher: confirmation code, room, taxes at the property, pets. */
  private providerVoucherHtml(payload: ReservationEmailPayload): string {
    const details = payload.provider ?? {};
    const rows: [string, string][] = [];
    if (details.hotel_confirmation_code) {
      rows.push([
        "Código de confirmación del hotel",
        details.hotel_confirmation_code,
      ]);
    }
    if (details.booking_id) {
      rows.push(["Localizador", details.booking_id]);
    }
    if (details.room_name) {
      rows.push(["Habitación", details.room_name]);
    }
    if (details.board_name) {
      rows.push(["Régimen", details.board_name]);
    }
    let html = rows.length > 0 ? emailCard(emailDetailRows(rows)) : "";
    const taxes = details.taxes_at_property ?? [];
    if (taxes.length > 0) {
      html += `<p><strong>${this.escapeHtml("A pagar en el alojamiento")}</strong></p><ul>`;
      html += taxes.map(line => `<li>${this.escapeHtml(line)}</li>`).join("");
      html += "</ul>";
    }
    const cancellation = (details.cancellation_text ?? "").trim();
    if (cancellation !== "") {
      html += `<p><strong>${this.escapeHtml("Política de cancelación")}</strong><br>${this.escapeHtml(cancellation)}</p><br>`;
    }
    const pets = (details.pet_policy_text ?? "").trim();
    if (pets !== "") {
      html += `<p><strong>${this.escapeHtml("Política de mascotas del alojamiento")}</strong><br>${this.escapeHtml(pets)}</p><br>`;
    }
    const remarks = (details.dog_remarks ?? "").trim();
    if (remarks !== "") {
      html += `<p>${this.escapeHtml(
        `Hemos enviado al alojamiento esta nota: «${remarks}». El alojamiento no está obligado a atender las peticiones especiales; si tienes dudas, contacta con él antes de llegar.`,
      )}</p><br>`;
    }
    return html;
  }

  private providerAlternativesHtml(payload: ReservationEmailPayload): string {
    const alternatives = payload.provider?.alternatives ?? [];
    if (alternatives.length === 0) {
      return `<p>${this.escapeHtml("Puedes buscar otras fechas u otro alojamiento en viajes4patas.")}</p><br>`;
    }
    let html = `<p><strong>${this.escapeHtml("Otros alojamientos cerca con reserva inmediata")}</strong></p><ul>`;
    html += alternatives
      .map(
        alternative =>
          `<li><a href="${this.escapeHtml(alternative.url)}">${this.escapeHtml(alternative.name)}</a></li>`,
      )
      .join("");
    html += "</ul><br>";
    return html;
  }

  /**
   * Punto 9: host-level notice (bank payout failed / new reservations
   * paused). Not tied to one reservation, so no reservation block.
   */
  buildHostNotice(
    emailType: HostNoticeEmailType,
    payload: HostNoticeEmailPayload,
  ): BuiltReservationEmail | null {
    const forAdmin =
      emailType === "payout_bank_failed_admin" ||
      emailType === "payout_blocked_admin";
    const to = (
      forAdmin
        ? (payload.admin_email ?? bookingAdminRecipients())
        : payload.host_email
    ).trim();
    const roleLabel = forAdmin ? "admin" : "anfitrión";
    if (to === "") {
      this.logger.warn(
        `Email ${emailType} skipped for host user ${payload.host_user_id}: missing recipient (${roleLabel})`,
      );
      return null;
    }

    const bank = emailType.startsWith("payout_bank_failed");
    const days = payload.days ?? 7;
    let subject: string;
    let intro: string;
    if (bank) {
      subject = forAdmin
        ? "Stripe no pudo pagar al banco de un alojamiento"
        : "Stripe no ha podido enviar tu dinero a tu banco";
      intro = forAdmin
        ? "Stripe ha devuelto como fallido un pago a la cuenta bancaria de este alojamiento. El dinero sigue en su saldo de Stripe."
        : `Stripe no ha podido enviar tu saldo a tu cuenta bancaria. El dinero sigue en tu saldo de Stripe. Revisa tus datos bancarios; si no se resuelve en ${days} días, pausaremos las nuevas reservas de tu alojamiento.`;
    } else {
      subject = forAdmin
        ? "Reservas pausadas por pagos fallidos"
        : "Tus nuevas reservas están pausadas";
      const cause =
        payload.reason === "bank_payout_failed"
          ? "Stripe no puede pagar a tu cuenta bancaria"
          : "no podemos transferirte el pago de tus reservas";
      intro = forAdmin
        ? `Han pasado ${days} días con pagos fallidos sin resolver. Las nuevas reservas de este alojamiento están pausadas hasta que se resuelva.`
        : `Desde hace ${days} días ${cause}. Hemos pausado las nuevas reservas de tu alojamiento hasta que se resuelva; las reservas ya confirmadas no cambian.`;
    }

    const rows: [string, string][] = [];
    if (payload.site_names.length > 0) {
      rows.push(["Alojamiento", payload.site_names.join(", ")]);
    }
    if (forAdmin) {
      rows.push(["Usuario anfitrión", `#${payload.host_user_id}`]);
      if (payload.host_email !== "") {
        rows.push(["Email anfitrión", payload.host_email]);
      }
    }
    if (payload.amount_cents) {
      rows.push(["Importe", this.money(payload.amount_cents)]);
    }
    if (payload.failure_message) {
      rows.push(["Motivo", payload.failure_message]);
    }
    if (payload.reservation_ids && payload.reservation_ids.length > 0) {
      rows.push([
        "Reservas afectadas",
        payload.reservation_ids.map(id => `#RES-${id}`).join(", "),
      ]);
    }

    let body = `<p>${this.escapeHtml(intro)}</p>`;
    if (rows.length > 0) {
      body += emailCard(emailDetailRows(rows));
    }
    let text = `${intro}\n\n${rows.map(([label, value]) => `${label}: ${value}`).join("\n")}\n`;
    if (!forAdmin) {
      body += `<p>${this.escapeHtml(STRIPE_CHECK_HINT)}</p>`;
      text += `\n${STRIPE_CHECK_HINT}\n`;
    }
    const html = renderEmailLayout({
      title: subject,
      heading: subject,
      bodyHtml: body,
    });
    return { to, subject, html, text, roleLabel };
  }

  private noteHtml(note: string | undefined): string {
    const value = (note ?? "").trim();
    if (value === "") {
      return "";
    }
    return emailQuote(value);
  }

  /**
   * Incident chat (2026-10-25): one email per message and recipient. The
   * admin template always links to the admino detail; the traveler one to
   * the "Incidencias" tab of the account. Every user value is escaped in the
   * HTML and repeated in the plain-text alternative.
   */
  buildIncidentMessage(
    emailType: IncidentMessageEmailType,
    payload: IncidentMessageEmailPayload,
  ): BuiltReservationEmail | null {
    const incCode = incidentRef(payload.incident_id);
    const resCode = `#RES-${payload.reservation_id}`;
    const refs = `${incCode} (${resCode})`;
    const fromTraveler = payload.author === INCIDENT_AUTHOR.TRAVELER;
    const forAdmin = emailType === INCIDENT_MESSAGE_EMAIL.ADMIN;
    const forHost =
      emailType === INCIDENT_MESSAGE_EMAIL.HOST ||
      emailType === INCIDENT_MESSAGE_EMAIL.HOST_OPENED;
    let side: IncidentEmailSide = INCIDENT_EMAIL_SIDE.TRAVELER;
    if (forAdmin) {
      side = INCIDENT_EMAIL_SIDE.ADMIN;
    } else if (forHost) {
      side = INCIDENT_EMAIL_SIDE.HOST;
    }
    let to = payload.traveler_email;
    let roleLabel = "huésped";
    if (side === INCIDENT_EMAIL_SIDE.ADMIN) {
      to = payload.admin_email;
      roleLabel = "admin";
    } else if (side === INCIDENT_EMAIL_SIDE.HOST) {
      to = payload.host_email;
      roleLabel = "anfitrión";
    }
    to = to.trim();
    if (to === "") {
      this.logger.warn(
        `Email ${emailType} skipped for incident ${incCode}: missing recipient (${roleLabel})`,
      );
      return null;
    }

    let copy: IncidentEmailCopy;
    if (side === INCIDENT_EMAIL_SIDE.ADMIN) {
      copy = this.incidentAdminCopy(payload, refs);
    } else if (side === INCIDENT_EMAIL_SIDE.HOST) {
      copy = this.incidentHostCopy(payload, refs);
    } else {
      copy = this.incidentCopy(
        false,
        fromTraveler,
        payload.event,
        refs,
        payload,
      );
    }
    const { subject, intro, bodyTitle } = copy;
    let link = payload.panel_url;
    let linkLabel = "Ver la conversación en tu panel";
    if (side === INCIDENT_EMAIL_SIDE.ADMIN) {
      link = payload.admin_url;
      linkLabel = "Abrir la incidencia en el backoffice";
    } else if (side === INCIDENT_EMAIL_SIDE.HOST) {
      link = payload.host_panel_url;
      linkLabel = "Ver la incidencia en tu panel de alojamiento";
    }
    const replyHint =
      side === INCIDENT_EMAIL_SIDE.HOST ? HOST_REPLY_HINT : TRAVELER_REPLY_HINT;
    const siteLabel = [payload.site_name, payload.site_town]
      .filter((part): part is string => !!part && part.trim() !== "")
      .join(" · ");
    const stay =
      payload.checkin && payload.checkout
        ? `${this.formatDate(payload.checkin)} - ${this.formatDate(payload.checkout)}`
        : "";
    const rows: [string, string][] = [
      ["Incidencia", incCode],
      ["Reserva", resCode],
      [
        "Tipo",
        INCIDENT_TYPE_LABEL[payload.incident_type] ?? payload.incident_type,
      ],
      [
        "Estado",
        INCIDENT_STATUS_LABEL[payload.incident_status] ??
          payload.incident_status,
      ],
    ];
    if (siteLabel !== "") {
      rows.push(["Alojamiento", siteLabel]);
    }
    if (stay !== "") {
      rows.push(["Estancia", stay]);
    }
    if (forAdmin) {
      const traveler = [payload.traveler_name, payload.traveler_email]
        .filter((part): part is string => !!part && part.trim() !== "")
        .join(" · ");
      if (traveler !== "") {
        rows.push(["Viajero", traveler]);
      }
      if (!fromTraveler && payload.actor_name) {
        rows.push(["Enviado por", payload.actor_name]);
      }
    }

    let body = `<p>${this.escapeHtml(intro)}</p>`;
    body += emailCard(emailDetailRows(rows));
    body += emailSectionTitle(bodyTitle);
    body += emailQuote(payload.body);
    if (link !== "") {
      body += emailButton(link, linkLabel);
    }
    if (!forAdmin) {
      body += `<p>${this.escapeHtml(replyHint)}</p>`;
    }
    const html = renderEmailLayout({
      title: subject,
      preheader: intro,
      bodyHtml: body,
    });

    let text = `${intro}\n\n`;
    text += rows.map(([label, value]) => `${label}: ${value}`).join("\n");
    text += `\n\n${bodyTitle}\n${payload.body}\n\n`;
    if (link !== "") {
      text += `${linkLabel}: ${link}\n`;
    }
    if (!forAdmin) {
      text += `\n${replyHint}\n`;
    }
    return { to, subject, html, text, roleLabel };
  }

  /** Admin copy: who wrote it and, for V4P messages, who receives it. */
  private incidentAdminCopy(
    payload: IncidentMessageEmailPayload,
    refs: string,
  ): IncidentEmailCopy {
    if (payload.author === INCIDENT_AUTHOR.HOST) {
      return {
        subject: `Nuevo mensaje del alojamiento en la incidencia ${refs}`,
        intro:
          "El alojamiento ha escrito en la incidencia. El viajero NO lo ve hasta que lo muestres desde el backoffice («Mostrar al viajero»).",
        bodyTitle: "Mensaje del alojamiento",
      };
    }
    if (payload.author !== INCIDENT_AUTHOR.TRAVELER) {
      const audience = adminAudienceText(payload);
      if (audience === "") {
        return {
          subject: `Nota interna en la incidencia ${refs}`,
          intro:
            "Se ha guardado una nota interna (no la ve ni el viajero ni el alojamiento).",
          bodyTitle: "Nota interna",
        };
      }
      if (payload.event !== INCIDENT_MESSAGE_EVENT.RESOLVED) {
        return {
          subject: `Copia: respuesta enviada en la incidencia ${refs}`,
          intro: `Se ha enviado este mensaje ${audience} (copia para el equipo V4P).`,
          bodyTitle: "Mensaje enviado",
        };
      }
    }
    return this.incidentCopy(
      true,
      payload.author === INCIDENT_AUTHOR.TRAVELER,
      payload.event,
      refs,
      payload,
    );
  }

  /** Host side: a new incident on its reservation, or a message it can read. */
  private incidentHostCopy(
    payload: IncidentMessageEmailPayload,
    refs: string,
  ): IncidentEmailCopy {
    if (payload.event === INCIDENT_MESSAGE_EVENT.OPENED) {
      return {
        subject: `Un huésped ha abierto una incidencia ${refs}`,
        intro:
          "Un huésped ha comunicado una incidencia sobre su reserva en tu alojamiento. Viajes 4 Patas la está gestionando; puedes leerla y responder desde la pestaña Incidencias de tu panel.",
        bodyTitle: "Lo que nos ha contado el huésped",
      };
    }
    if (payload.author === INCIDENT_AUTHOR.TRAVELER) {
      return {
        subject: `Nuevo mensaje del huésped en la incidencia ${refs}`,
        intro: "El huésped ha escrito en la incidencia de su reserva.",
        bodyTitle: "Mensaje del huésped",
      };
    }
    if (payload.event === INCIDENT_MESSAGE_EVENT.RESOLVED) {
      return {
        subject: `Incidencia resuelta ${refs}`,
        intro:
          "Viajes 4 Patas ha resuelto la incidencia. Esta es la nota de resolución.",
        bodyTitle: "Resolución",
      };
    }
    return {
      subject: `Nuevo mensaje de Viajes 4 Patas en la incidencia ${refs}`,
      intro: "El equipo de Viajes 4 Patas ha escrito en la incidencia.",
      bodyTitle: "Mensaje del equipo",
    };
  }

  private incidentCopy(
    forAdmin: boolean,
    fromTraveler: boolean,
    event: IncidentMessageEvent,
    refs: string,
    payload?: IncidentMessageEmailPayload,
  ): IncidentEmailCopy {
    if (!forAdmin && payload?.author === INCIDENT_AUTHOR.HOST) {
      return {
        subject: `Nuevo mensaje del alojamiento en tu incidencia ${refs}`,
        intro:
          "El alojamiento ha respondido en tu incidencia (mensaje revisado por el equipo de viajes4patas).",
        bodyTitle: "Mensaje del alojamiento",
      };
    }
    if (forAdmin) {
      if (fromTraveler) {
        return {
          subject: `Nuevo mensaje del viajero en la incidencia ${refs}`,
          intro: "El viajero ha escrito en la conversación de su incidencia.",
          bodyTitle: "Mensaje del viajero",
        };
      }
      if (event === INCIDENT_MESSAGE_EVENT.RESOLVED) {
        return {
          subject: `Copia: incidencia resuelta ${refs}`,
          intro:
            "Se ha resuelto la incidencia y el viajero ha recibido esta nota por email.",
          bodyTitle: "Nota de resolución enviada",
        };
      }
      return {
        subject: `Copia: respuesta enviada en la incidencia ${refs}`,
        intro:
          "Se ha enviado este mensaje al viajero (copia para el equipo V4P).",
        bodyTitle: "Mensaje enviado al viajero",
      };
    }
    if (fromTraveler) {
      if (event === INCIDENT_MESSAGE_EVENT.OPENED) {
        return {
          subject: `Hemos recibido tu incidencia ${refs}`,
          intro:
            "Hemos recibido tu incidencia. La revisaremos y te responderemos en la conversación de tu panel.",
          bodyTitle: "Lo que nos has contado",
        };
      }
      return {
        subject: `Hemos recibido tu mensaje en la incidencia ${refs}`,
        intro: "Esta es una copia del mensaje que nos has enviado.",
        bodyTitle: "Tu mensaje",
      };
    }
    if (event === INCIDENT_MESSAGE_EVENT.RESOLVED) {
      return {
        subject: `Tu incidencia se ha resuelto ${refs}`,
        intro: "Hemos resuelto tu incidencia. Esta es la nota del equipo.",
        bodyTitle: "Resolución",
      };
    }
    return {
      subject: `Nuevo mensaje en tu incidencia ${refs}`,
      intro: "El equipo de viajes4patas te ha escrito sobre tu incidencia.",
      bodyTitle: "Mensaje del equipo",
    };
  }

  private money(cents: number): string {
    return `${(cents / 100).toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
  }

  /**
   * F2: dogs, price breakdown by lines and deposit info (B6/B7, A26).
   * Empty for legacy reservations without a snapshot.
   */
  confirmationBreakdownHtml(
    payload: ReservationEmailPayload,
    audience: "guest" | "host" = "guest",
  ): string {
    const chargePending = payload.charge_pending === true;
    let html = this.dogsHtml(payload);
    const lines = (payload.price_lines ?? []).filter(
      line => line.pay_at_property !== true,
    );
    const payAtHotel = this.payAtPropertyHtml(payload, "guest");
    if (lines.length > 0) {
      html += `<p><strong>${this.escapeHtml(
        payAtHotel === ""
          ? "Desglose del precio"
          : "Desglose del precio (pago online)",
      )}</strong></p>`;
      const amountRows: [string, string][] = lines.map(line => {
        const label = line.detail
          ? `${line.description} (${line.detail})`
          : line.description;
        const optional = line.is_optional ? " · opcional" : "";
        return [label + optional, this.money(line.amount_cents)];
      });
      const totalRow: [string, string] | undefined =
        payload.total_cents === undefined
          ? undefined
          : [
              chargePending ? "Total de la reserva" : "Total pagado",
              this.money(payload.total_cents),
            ];
      html += emailAmountRows(amountRows, totalRow);
    }
    html += payAtHotel;
    const deposit = payload.deposit ?? null;
    if (deposit?.required && deposit.message) {
      html += `<p><strong>${this.escapeHtml("Fianza")}</strong><br>${this.escapeHtml(deposit.message)}</p><br>`;
    }
    if (chargePending) {
      html += `<p>${this.escapeHtml(this.deferredChargeNote(payload, audience))}</p><br>`;
    }
    const cribsCount = payload.cribs_count ?? 0;
    if (cribsCount > 0) {
      html += `<p><strong>${this.escapeHtml("Cunas solicitadas")}</strong><br>${this.escapeHtml(String(cribsCount))}</p><br>`;
    }
    const scheduleText = (payload.schedule_text ?? "").trim();
    if (scheduleText !== "") {
      html += `<p><strong>${this.escapeHtml("Horario")}</strong><br>${this.escapeHtml(scheduleText)}</p><br>`;
    }
    const policyText = (payload.policy_text ?? "").trim();
    if (policyText !== "") {
      html += `<p><strong>${this.escapeHtml("Política de cancelación")}</strong><br>${this.escapeHtml(policyText)}</p><br>`;
    }
    return html;
  }

  /**
   * Fase 5: a flexible reservation is confirmed with a saved card and
   * nothing charged. The note says when the deferred charge happens, in the
   * site timezone ("hora de Madrid").
   */
  private deferredChargeNote(
    payload: ReservationEmailPayload,
    audience: "guest" | "host",
  ): string {
    const amountCents =
      payload.amount_cents ??
      payload.total_cents ??
      Math.round((payload.total ?? 0) * 100);
    const amount = this.money(amountCents);
    const chargeAtMs = payload.charge_at
      ? new Date(payload.charge_at).getTime()
      : Number.NaN;
    const dueNow =
      !Number.isFinite(chargeAtMs) || chargeAtMs <= Date.now() + 15 * 60_000;
    if (dueNow) {
      return audience === "host"
        ? `Todavía no se ha cobrado nada al viajero. Se le cobrarán ${amount} en los próximos minutos con la tarjeta que guardó al reservar.`
        : `Todavía no se ha cobrado nada. Se cobrarán ${amount} en los próximos minutos con la tarjeta que guardaste al reservar.`;
    }
    const when = this.formatInstant(payload.charge_at, payload.timezone);
    return audience === "host"
      ? `Todavía no se ha cobrado nada al viajero. Se le cobrarán ${amount} el ${when} con la tarjeta que guardó al reservar.`
      : `Hoy no se ha cobrado nada. Se cobrarán ${amount} el ${when} con la tarjeta que guardaste al reservar.`;
  }

  private buildBody(block: ReservationBlock, config: DispatchConfig): string {
    let body = `<p>${config.intro}</p>`;
    body += emailCard(block.html, "Datos de la reserva");
    if (config.extraHtml) {
      body += config.extraHtml;
    }
    if (config.outro) {
      body += outroHtml(config.outro);
    }
    return body;
  }

  private formatReservationBlock(
    payload: ReservationEmailPayload,
  ): ReservationBlock {
    const reservationId = payload.reservation_id;
    const guestName = (payload.guest_name ?? "").trim();
    const guestEmail = (payload.guest_email ?? "").trim();
    const guestPhone = (payload.guest_phone ?? "").trim();
    const checkin = (payload.checkin ?? "").trim();
    const checkout = (payload.checkout ?? "").trim();
    const guests = payload.guests ?? 0;
    const pets = payload.pets ?? 0;
    const total = payload.total ?? 0;
    const siteName = (payload.site_name ?? "").trim();

    const resCode = `#RES-${reservationId}`;
    const checkinFmt = this.formatDate(checkin);
    const checkoutFmt = this.formatDate(checkout);
    const totalFmt = `${total.toLocaleString("es-ES", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;

    const rows: [string, string][] = [
      ["Código", resCode],
      ["Alojamiento", siteName || "Alojamiento"],
    ];
    if (guestName !== "") {
      rows.push(["Nombre", guestName]);
    }
    if (guestPhone !== "") {
      rows.push(["Teléfono", guestPhone]);
    }
    if (guestEmail !== "") {
      rows.push(["Email", guestEmail]);
    }
    rows.push(
      ["Entrada", checkinFmt],
      ["Salida", checkoutFmt],
      ["Huéspedes", formatParty(guests, payload.children_ages)],
      ["Mascotas", String(pets)],
      ["Total", totalFmt],
    );

    return { resCode, totalFmt, html: emailDetailRows(rows) };
  }

  /** Fase 4: "dd/mm/aaaa a las HH:MM (hora de Madrid)" in the site timezone. */
  private formatInstant(
    iso: string | undefined,
    timezone: string | undefined,
  ): string {
    if (!iso) {
      return "";
    }
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) {
      return "";
    }
    // "" (empty column) also falls back to Madrid.
    const timeZone =
      timezone === undefined || timezone === "" ? "Europe/Madrid" : timezone;
    try {
      const parts = new Intl.DateTimeFormat("es-ES", {
        timeZone,
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(date);
      const part = (type: string) =>
        parts.find(item => item.type === type)?.value ?? "";
      return `${part("day")}/${part("month")}/${part("year")} a las ${part("hour")}:${part("minute")} (hora de ${timezoneLabel(timeZone)})`;
    } catch {
      return date.toISOString();
    }
  }

  private formatDate(isoDate: string): string {
    if (!isoDate) {
      return "";
    }
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
    if (dateOnly) {
      return `${dateOnly[3]}-${dateOnly[2]}-${dateOnly[1]}`;
    }
    const date = new Date(isoDate);
    if (Number.isNaN(date.getTime())) {
      return isoDate;
    }
    const day = String(date.getDate()).padStart(2, "0");
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const year = date.getFullYear();
    return `${day}-${month}-${year}`;
  }

  private escapeHtml(value: string): string {
    return value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }
}
