/**
 * Shared Viajes 4Patas email layout (2026-12-04). Every booking email goes
 * through renderEmailLayout so all of them carry the same brand: logo header,
 * yellow bar, centred 600 px white card and green footer.
 *
 * Email-client safe on purpose: tables for layout, inline CSS only, no
 * flex/grid/CSS variables and a safe font stack. Builders escape every user
 * value; *Html arguments must already be safe HTML.
 */

export const EMAIL_BRAND = {
  yellow: "#cbbb57",
  yellowSoft: "#f6f2dc",
  green: "#395b50",
  greenDark: "#2e4a42",
  greenSoft: "#e3ece8",
  sky: "#eaf2f8",
  border: "#d9e6ee",
  text: "#2f3b37",
  muted: "#5b6b66",
  white: "#ffffff",
  siteUrl: "https://www.viajes4patas.com",
  logoUrl:
    "https://www.viajes4patas.com/images/jvariables1/v4p-53-logo-viajes4patas-1.png",
} as const;

const FONT = "Nunito,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** Where resolveRecipient-style helpers drop the DEV "Destinatario real" note. */
export const EMAIL_DEV_BANNER_SLOT = "<!--v4p-email-dev-banner-->";

export const EMAIL_STYLE = {
  p: `margin:0 0 16px;font-family:${FONT};font-size:15px;line-height:24px;color:${EMAIL_BRAND.text}`,
  list: `margin:0 0 16px;padding:0 0 0 22px;font-family:${FONT};font-size:15px;line-height:24px;color:${EMAIL_BRAND.text}`,
  li: "margin:0 0 6px",
  link: `color:${EMAIL_BRAND.green};font-weight:700;text-decoration:underline`,
} as const;

export function escapeEmailHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function stripTags(html: string): string {
  return html
    .replaceAll(/<[^>]*>/g, " ")
    .replaceAll("&nbsp;", " ")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&")
    .replaceAll(/\s+/g, " ")
    .trim();
}

/**
 * Adds the brand inline styles to bare tags (<p>, <ul>, <ol>, <li>, <a href>)
 * and drops the legacy "<br>" spacers after block elements, so older
 * fragments render like the new components.
 */
export function styleEmailFragment(html: string): string {
  return html
    .replaceAll(/<\/(p|ul|ol|table|div)><br>/g, "</$1>")
    .replaceAll("<p>", `<p style="${EMAIL_STYLE.p}">`)
    .replaceAll("<ul>", `<ul style="${EMAIL_STYLE.list}">`)
    .replaceAll("<ol>", `<ol style="${EMAIL_STYLE.list}">`)
    .replaceAll("<li>", `<li style="${EMAIL_STYLE.li}">`)
    .replaceAll(
      /<a href="([^"]*)">/g,
      `<a href="$1" style="${EMAIL_STYLE.link}">`,
    );
}

export function emailHeading(text: string): string {
  return `<h1 style="margin:0 0 16px;font-family:${FONT};font-size:22px;line-height:30px;font-weight:800;color:${EMAIL_BRAND.green}">${escapeEmailHtml(text)}</h1>`;
}

/** Paragraph from plain text (escaped). */
export function emailParagraph(text: string): string {
  return `<p style="${EMAIL_STYLE.p}">${escapeEmailHtml(text)}</p>`;
}

/** Small section title inside the body (escaped). */
export function emailSectionTitle(text: string): string {
  return `<p style="margin:8px 0 8px;font-family:${FONT};font-size:13px;line-height:18px;font-weight:800;letter-spacing:0.5px;text-transform:uppercase;color:${EMAIL_BRAND.green}">${escapeEmailHtml(text)}</p>`;
}

/** Soft green chip ("#RES-12"), like the site's feature chips. */
export function emailChip(text: string): string {
  return `<span style="display:inline-block;padding:4px 12px;border-radius:999px;background-color:${EMAIL_BRAND.greenSoft};color:${EMAIL_BRAND.green};font-family:${FONT};font-size:13px;line-height:18px;font-weight:700">${escapeEmailHtml(text)}</span>`;
}

/** Label / value rows (both escaped), for the reservation or incident data. */
export function emailDetailRows(
  rows: readonly (readonly [string, string])[],
): string {
  if (rows.length === 0) {
    return "";
  }
  const body = rows
    .map(
      ([label, value], index) =>
        `<tr><td valign="top" style="padding:8px 12px 8px 0;${index === rows.length - 1 ? "" : `border-bottom:1px solid ${EMAIL_BRAND.border};`}font-family:${FONT};font-size:14px;line-height:20px;color:${EMAIL_BRAND.muted};width:42%">${escapeEmailHtml(label)}</td><td valign="top" style="padding:8px 0;${index === rows.length - 1 ? "" : `border-bottom:1px solid ${EMAIL_BRAND.border};`}font-family:${FONT};font-size:14px;line-height:20px;font-weight:700;color:${EMAIL_BRAND.text}">${escapeEmailHtml(value)}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%">${body}</table>`;
}

/** Amount rows (escaped) with an optional bold total row. */
export function emailAmountRows(
  rows: readonly (readonly [string, string])[],
  total?: readonly [string, string],
): string {
  const cell = `font-family:${FONT};font-size:14px;line-height:20px;color:${EMAIL_BRAND.text}`;
  let body = rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:6px 12px 6px 0;border-bottom:1px solid ${EMAIL_BRAND.border};${cell}">${escapeEmailHtml(label)}</td><td align="right" style="padding:6px 0;border-bottom:1px solid ${EMAIL_BRAND.border};${cell};white-space:nowrap;text-align:right"><strong>${escapeEmailHtml(value)}</strong></td></tr>`,
    )
    .join("");
  if (total) {
    body += `<tr><td style="padding:10px 12px 4px 0;${cell};font-weight:800;color:${EMAIL_BRAND.green}">${escapeEmailHtml(total[0])}</td><td align="right" style="padding:10px 0 4px;${cell};font-size:16px;font-weight:800;color:${EMAIL_BRAND.green};white-space:nowrap;text-align:right">${escapeEmailHtml(total[1])}</td></tr>`;
  }
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;width:100%;margin:0 0 16px">${body}</table>`;
}

/** Rounded card (light blue, like the site's listing cards). */
export function emailCard(innerHtml: string, title?: string): string {
  const heading = title
    ? `<p style="margin:0 0 8px;font-family:${FONT};font-size:13px;line-height:18px;font-weight:800;letter-spacing:0.5px;text-transform:uppercase;color:${EMAIL_BRAND.green}">${escapeEmailHtml(title)}</p>`
    : "";
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;width:100%;margin:0 0 20px"><tr><td style="padding:16px 20px;background-color:${EMAIL_BRAND.sky};border:1px solid ${EMAIL_BRAND.border};border-radius:14px">${heading}${innerHtml}</td></tr></table>`;
}

/** Quoted user text (escaped, line breaks kept): messages, notes, reviews. */
export function emailQuote(text: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;width:100%;margin:0 0 20px"><tr><td style="padding:12px 16px;background-color:${EMAIL_BRAND.yellowSoft};border-left:4px solid ${EMAIL_BRAND.yellow};border-radius:0 10px 10px 0;font-family:${FONT};font-size:15px;line-height:23px;color:${EMAIL_BRAND.text};white-space:pre-wrap">${escapeEmailHtml(text)}</td></tr></table>`;
}

/** Bulletproof CTA: yellow button with green text (the site's «Buscar»). */
export function emailButton(href: string, label: string): string {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;margin:8px 0 24px"><tr><td align="center" bgcolor="${EMAIL_BRAND.yellow}" style="border-radius:10px;background-color:${EMAIL_BRAND.yellow}"><a href="${escapeEmailHtml(href)}" target="_blank" style="display:inline-block;padding:14px 28px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:800;color:${EMAIL_BRAND.green};text-decoration:none;border-radius:10px">${escapeEmailHtml(label)}</a></td></tr></table>`;
}

/** Muted small print (escaped). */
export function emailSmallPrint(text: string): string {
  return `<p style="margin:0 0 12px;font-family:${FONT};font-size:13px;line-height:20px;color:${EMAIL_BRAND.muted}">${escapeEmailHtml(text)}</p>`;
}

export interface EmailLayoutInput {
  /** <title> and inbox preview fallback (plain text). */
  title: string;
  /** Inbox preview line (plain text). Defaults to the body text. */
  preheader?: string;
  /** Optional big heading on top of the body (plain text). */
  heading?: string;
  /** Safe HTML of the body. */
  bodyHtml: string;
}

function footerLink(href: string, label: string): string {
  return `<a href="${href}" target="_blank" style="color:${EMAIL_BRAND.yellow};font-weight:700;text-decoration:none">${label}</a>`;
}

function footerHtml(): string {
  const site = EMAIL_BRAND.siteUrl;
  const dot = `<span style="color:#8fa89f">&nbsp;&middot;&nbsp;</span>`;
  const small = `font-family:${FONT};font-size:12px;line-height:18px;color:#cfdcd6`;
  return `<tr><td style="padding:28px 32px;background-color:${EMAIL_BRAND.green};border-radius:0 0 18px 18px">
<p style="margin:0 0 4px;font-family:${FONT};font-size:17px;line-height:24px;font-weight:800;color:${EMAIL_BRAND.white}">Viajes 4Patas</p>
<p style="margin:0 0 14px;font-family:${FONT};font-size:13px;line-height:20px;color:#dfe8e4">Especialistas en viajar con perro desde 2014</p>
<p style="margin:0 0 14px;font-family:${FONT};font-size:14px;line-height:20px">${footerLink(site, "viajes4patas.com")}${dot}${footerLink(`${site}/blog`, "Blog")}${dot}${footerLink(`${site}/contacto`, "Contacto")}${dot}${footerLink("https://www.instagram.com/viajes4patas/", "Instagram")}${dot}${footerLink("https://www.facebook.com/Viajes4Patas/", "Facebook")}</p>
<p style="margin:0;${small}">&copy; ${new Date().getFullYear()} Viajes 4Patas${dot}<a href="${site}/legal" target="_blank" style="color:#cfdcd6;text-decoration:underline">Aviso legal</a>${dot}<a href="${site}/privacity" target="_blank" style="color:#cfdcd6;text-decoration:underline">Política de privacidad</a></p>
</td></tr>`;
}

/** Full HTML document with the V4P header, body card and footer. */
export function renderEmailLayout(input: EmailLayoutInput): string {
  const body = styleEmailFragment(input.bodyHtml);
  const preheader = (input.preheader ?? stripTags(body)).slice(0, 140);
  const heading = input.heading ? emailHeading(input.heading) : "";
  return `<!DOCTYPE html>
<html lang="es" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light only">
<title>${escapeEmailHtml(input.title)}</title>
<link href="https://fonts.googleapis.com/css2?family=Nunito:wght@400;700;800&amp;display=swap" rel="stylesheet">
</head>
<body style="margin:0;padding:0;background-color:${EMAIL_BRAND.sky};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:${EMAIL_BRAND.sky}">${escapeEmailHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${EMAIL_BRAND.sky}" style="background-color:${EMAIL_BRAND.sky};width:100%">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;border-collapse:separate">
${EMAIL_DEV_BANNER_SLOT}
<tr><td align="left" style="padding:22px 32px 18px;background-color:${EMAIL_BRAND.white};border-radius:18px 18px 0 0"><a href="${EMAIL_BRAND.siteUrl}" target="_blank" style="text-decoration:none"><img src="${EMAIL_BRAND.logoUrl}" width="150" height="73" alt="Viajes 4Patas" style="display:block;width:150px;height:auto;border:0;outline:none;text-decoration:none;font-family:${FONT};font-size:20px;font-weight:800;color:${EMAIL_BRAND.green}"></a></td></tr>
<tr><td style="padding:10px 32px;background-color:${EMAIL_BRAND.yellow};font-family:${FONT};font-size:13px;line-height:18px;font-weight:700;color:${EMAIL_BRAND.green}">Alojamientos que admiten perros</td></tr>
<tr><td style="padding:32px 32px 16px;background-color:${EMAIL_BRAND.white};font-family:${FONT};font-size:15px;line-height:24px;color:${EMAIL_BRAND.text}">${heading}${body}</td></tr>
${footerHtml()}
</table>
</td></tr>
</table>
</body>
</html>`;
}

/**
 * Non-production note with the real recipient. Inside the layout it goes on
 * top of the card; on any other HTML it is prepended (legacy behaviour).
 */
export function withEmailDevBanner(html: string, intended: string): string {
  const note = `Destinatario real: ${escapeEmailHtml(intended)}`;
  if (html.includes(EMAIL_DEV_BANNER_SLOT)) {
    return html.replace(
      EMAIL_DEV_BANNER_SLOT,
      `<tr><td style="padding:0 0 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:separate;width:100%"><tr><td style="padding:10px 14px;background-color:#fff4cc;border:1px dashed ${EMAIL_BRAND.yellow};border-radius:10px;font-family:${FONT};font-size:13px;line-height:18px;color:${EMAIL_BRAND.green}"><strong>DEV</strong> &middot; <em>${note}</em></td></tr></table></td></tr>`,
    );
  }
  return `<p><em>${note}</em></p>${html}`;
}
