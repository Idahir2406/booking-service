import { envs } from "../../shared/configs/envs";
import {
  emailButton,
  emailCard,
  emailDetailRows,
  emailQuote,
  emailSectionTitle,
  renderEmailLayout,
  withEmailDevBanner,
} from "../../shared/utils/email-layout.util";

/**
 * Review emails (2026-11-27). Pure builders: every user value is escaped in
 * the HTML and repeated in the plain-text part. The service applies the
 * non-production redirect (BOOKING_DEV_EMAIL) like ReservationEmailService.
 */

export const REVIEW_EMAIL = {
  INVITE_TRAVELER: "review_invite_traveler",
  REMINDER_TRAVELER: "review_reminder_traveler",
  NEW_REVIEW_HOST: "review_new_host",
  REPLY_TRAVELER: "review_reply_traveler",
  REPORTED_ADMIN: "review_reported_admin",
} as const;

export type ReviewEmailType = (typeof REVIEW_EMAIL)[keyof typeof REVIEW_EMAIL];

export interface BuiltReviewEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  roleLabel: string;
}

export interface ReviewEmailPayload {
  to: string;
  site_name: string;
  reservation_id: number;
  review_id?: number;
  traveler_name?: string | null;
  deadline?: string | null;
  days_left?: number;
  rating_overall?: number;
  title?: string | null;
  body?: string | null;
  reply?: string | null;
  report_reason?: string | null;
  report_detail?: string | null;
  reporter_label?: string | null;
  link: string;
}

const REPORT_REASON_LABEL: Record<string, string> = {
  offensive: "Contenido ofensivo",
  false_information: "Información falsa",
  personal_data: "Datos personales",
  not_a_real_stay: "No corresponde a una estancia real",
  spam: "Spam o publicidad",
  other: "Otro motivo",
};

export function reportReasonLabel(reason: string): string {
  return REPORT_REASON_LABEL[reason] ?? REPORT_REASON_LABEL.other;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatDay(iso: string | null | undefined): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? "");
  return match ? `${match[3]}/${match[2]}/${match[1]}` : "";
}

function stars(value: number | undefined): string {
  const n = Math.max(0, Math.min(5, Math.round(Number(value ?? 0))));
  return `${"★".repeat(n)}${"☆".repeat(5 - n)} (${n}/5)`;
}

function webBase(): string {
  return (envs.BOOKING_WEB_URL ?? envs.FRONTEND_URL).replace(/\/+$/, "");
}

/** Traveler panel: reservations tab with the review form of that stay. */
export function reviewTravelerUrl(reservationId: number): string {
  return `${webBase()}/mi-perfil-textos?selTab=tv_reservas&review=${reservationId}`;
}

/** Host panel: "Reseñas" tab with that review highlighted. */
export function reviewHostUrl(reviewId: number): string {
  return `${webBase()}/mi-perfil-textos?selTab=tabresenas&review=${reviewId}`;
}

export function reviewAdminUrl(reviewId: number): string {
  const base = (envs.BOOKING_ADMIN_URL ?? `${webBase()}/admino`).replace(
    /\/+$/,
    "",
  );
  return `${base}/php/admResenas.php?id=${reviewId}`;
}

interface Section {
  intro: string;
  rows: [string, string][];
  quote?: string | null;
  quoteTitle?: string;
  cta: string;
  outro?: string;
}

function render(
  section: Section,
  link: string,
): { html: string; text: string } {
  let html = `<p>${escapeHtml(section.intro)}</p>`;
  let text = `${section.intro}\n\n`;
  const rows = section.rows.filter(([, value]) => value !== "");
  for (const [label, value] of rows) {
    text += `${label}: ${value}\n`;
  }
  if (rows.length > 0) {
    html += emailCard(emailDetailRows(rows));
  }
  if (section.quote) {
    html += `${emailSectionTitle(section.quoteTitle ?? "")}${emailQuote(section.quote)}`;
    text += `\n${section.quoteTitle ?? ""}\n${section.quote}\n`;
  }
  html += emailButton(link, section.cta);
  text += `\n${section.cta}: ${link}\n`;
  if (section.outro) {
    html += `<p>${escapeHtml(section.outro)}</p>`;
    text += `\n${section.outro}\n`;
  }
  return { html, text };
}

export function buildReviewEmail(
  type: ReviewEmailType,
  payload: ReviewEmailPayload,
): BuiltReviewEmail | null {
  const to = payload.to.trim();
  if (to === "") {
    return null;
  }
  const site = payload.site_name.trim() || "tu alojamiento";
  const resCode = `#RES-${payload.reservation_id}`;
  let subject: string;
  let roleLabel: string;
  let section: Section;
  switch (type) {
    case REVIEW_EMAIL.INVITE_TRAVELER: {
      roleLabel = "huésped";
      subject = `¿Qué tal tu estancia en ${site}? Escribe tu reseña`;
      section = {
        intro: `Esperamos que tu perro y tú lo hayáis pasado genial en ${site}. Tu opinión ayuda a otros viajeros con perro a elegir: puntúa el trato a tu perro, los espacios para perros, la limpieza, la ubicación y la relación calidad-precio.`,
        rows: [
          ["Reserva", resCode],
          ["Puedes escribirla hasta el", formatDay(payload.deadline)],
        ],
        cta: "Escribir mi reseña",
        outro:
          "Solo mostramos tu nombre y la inicial de tu apellido. La reseña se publica en la ficha del alojamiento.",
      };
      break;
    }
    case REVIEW_EMAIL.REMINDER_TRAVELER: {
      roleLabel = "huésped";
      const days = Math.max(1, Number(payload.days_left ?? 1));
      subject = `Te quedan ${days} ${days === 1 ? "día" : "días"} para opinar sobre ${site}`;
      section = {
        intro: `Todavía no has escrito tu reseña de ${site}. Solo los viajeros que se han alojado con Viajes 4 Patas pueden opinar, por eso tu reseña vale mucho.`,
        rows: [
          ["Reserva", resCode],
          ["Último día", formatDay(payload.deadline)],
        ],
        cta: "Escribir mi reseña",
      };
      break;
    }
    case REVIEW_EMAIL.NEW_REVIEW_HOST: {
      roleLabel = "anfitrión";
      subject = `Nueva reseña de ${payload.traveler_name ?? "un huésped"} en ${site}`;
      section = {
        intro: `Un huésped ha publicado una reseña de su estancia en ${site}. Puedes responderla una vez públicamente desde la pestaña Reseñas de tu panel.`,
        rows: [
          ["Reserva", resCode],
          ["Huésped", payload.traveler_name ?? ""],
          ["Valoración general", stars(payload.rating_overall)],
          ["Título", payload.title ?? ""],
        ],
        quote: payload.body ?? null,
        quoteTitle: "Reseña",
        cta: "Ver y responder la reseña",
        outro:
          "Si la reseña incumple las normas (ofensiva, datos personales, no corresponde a una estancia real...), usa «Denunciar» y Viajes 4 Patas la revisará.",
      };
      break;
    }
    case REVIEW_EMAIL.REPLY_TRAVELER: {
      roleLabel = "huésped";
      subject = `${site} ha respondido a tu reseña`;
      section = {
        intro: `${site} ha respondido públicamente a tu reseña. La respuesta se muestra debajo de tu reseña en la ficha del alojamiento.`,
        rows: [["Reserva", resCode]],
        quote: payload.reply ?? null,
        quoteTitle: "Respuesta del alojamiento",
        cta: "Ver mis reseñas",
      };
      break;
    }
    case REVIEW_EMAIL.REPORTED_ADMIN: {
      roleLabel = "admin";
      subject = `Reseña denunciada #${payload.review_id ?? ""} (${site})`;
      section = {
        intro:
          "Han denunciado una reseña publicada. Revísala en admino: puedes ocultarla o mantenerla publicada (descartar la denuncia).",
        rows: [
          ["Alojamiento", site],
          ["Reserva", resCode],
          ["Denunciada por", payload.reporter_label ?? ""],
          ["Motivo", reportReasonLabel(payload.report_reason ?? "other")],
          ["Detalle", payload.report_detail ?? ""],
          ["Título", payload.title ?? ""],
        ],
        quote: payload.body ?? null,
        quoteTitle: "Reseña",
        cta: "Revisar en admino",
      };
      break;
    }
    default: {
      return null;
    }
  }
  const { html: body, text } = render(section, payload.link);
  const html = renderEmailLayout({
    title: subject,
    preheader: section.intro,
    bodyHtml: body,
  });
  return { to, subject, html, text, roleLabel };
}

/** Non-production: every email goes to BOOKING_DEV_EMAIL with a banner. */
export function resolveReviewRecipient(built: BuiltReviewEmail): {
  to: string;
  subject: string;
  html: string;
  text: string;
} {
  if (envs.NODE_ENV === "production") {
    return {
      to: built.to,
      subject: built.subject,
      html: built.html,
      text: built.text,
    };
  }
  return {
    to: envs.BOOKING_DEV_EMAIL,
    subject: `[DEV ${built.roleLabel} → ${built.to}] ${built.subject}`,
    html: withEmailDevBanner(built.html, built.to),
    text: `Destinatario real: ${built.to}\n\n${built.text}`,
  };
}
