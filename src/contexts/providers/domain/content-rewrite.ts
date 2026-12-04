import type {
  ContentRewriteInput,
  ContentRewriteResult,
} from "./content-rewriter.port";

import {
  escapeHtmlText,
  htmlToPlainText,
  sanitizeRichText,
  truncatePlain,
} from "../../site-wizard/utils/site-content.utils";
import { CONTENT_REWRITE_STATUS } from "./content-rewriter.port";
import { plainRoomDescription } from "./provider-room-import";

/** jsites2.description1 (short, plain text) max length. */
export const SHORT_DESCRIPTION_MAX = 300;

export { truncatePlain } from "../../site-wizard/utils/site-content.utils";

export interface RewriteRequestRoom {
  /** Stable key sent to the model ("r1", "r2"...). */
  key: string;
  /** Provider room names sharing this description (context only). */
  names: string[];
  /** Plain original text. */
  text: string;
  /** Provider room ids that get the rewritten text. */
  roomIds: string[];
}

export interface RewriteRequest {
  hotelName: string;
  city: string | null;
  /** Sanitized rich text of the hotel description; null = not requested. */
  hotelHtml: string | null;
  /** Unique room descriptions (providers repeat the same text a lot). */
  rooms: RewriteRequestRoom[];
}

/** Model output shape (validated with zod by the adapter). */
export interface RewriteOutput {
  short_description: string;
  long_description_html: string;
  rooms: { key: string; description: string }[];
}

/** Deduplicates room texts and drops empty pieces. Pure. */
export function buildRewriteRequest(
  input: ContentRewriteInput,
): RewriteRequest {
  const hotelHtml = sanitizeRichText(input.hotelDescription);
  const byText = new Map<string, RewriteRequestRoom>();
  for (const room of input.rooms) {
    const text = plainRoomDescription(room.description);
    if (text === null) {
      continue;
    }
    let entry = byText.get(text);
    if (!entry) {
      entry = { key: `r${byText.size + 1}`, names: [], text, roomIds: [] };
      byText.set(text, entry);
    }
    entry.roomIds.push(room.id);
    const name = (room.name ?? "").trim();
    if (name !== "" && !entry.names.includes(name)) {
      entry.names.push(name);
    }
  }
  return {
    hotelName: input.hotelName,
    city: input.city,
    hotelHtml: htmlToPlainText(hotelHtml) === "" ? null : hotelHtml,
    rooms: [...byText.values()],
  };
}

/**
 * jsites2.description1_l1 (texto plano escapado, ≤ 300) y description2_l1
 * (HTML saneado) como los escribe la importación (caso A). Sin `rewrite`
 * (o con piezas null) = el texto original del proveedor. Puro.
 */
export function legacyDescriptionColumns(
  rawDescription: string | null | undefined,
  rewrite?: {
    shortDescription: string | null;
    longDescription: string | null;
  },
): { description1_l1: string; description2_l1: string } {
  const short =
    rewrite?.shortDescription ??
    truncatePlain(htmlToPlainText(rawDescription), SHORT_DESCRIPTION_MAX);
  const long = rewrite?.longDescription ?? sanitizeRichText(rawDescription);
  return { description1_l1: escapeHtmlText(short), description2_l1: long };
}

export function isEmptyRewriteRequest(request: RewriteRequest): boolean {
  return request.hotelHtml === null && request.rooms.length === 0;
}

function normalized(text: string): string {
  return text.toLowerCase().replaceAll(/\s+/g, " ").trim();
}

/** A "rewrite" equal to the original is not one (keeps the original). */
function isCopy(rewritten: string, original: string): boolean {
  return normalized(rewritten) === normalized(original);
}

/**
 * Validates and sanitizes the model output against the request. Pieces that
 * are empty, unknown or copied verbatim are dropped (the original stays).
 * Pure.
 */
export function applyRewriteOutput(
  request: RewriteRequest,
  output: RewriteOutput,
  model: string,
): ContentRewriteResult {
  let requested = 0;
  let rewritten = 0;

  let shortDescription: string | null = null;
  let longDescription: string | null = null;
  if (request.hotelHtml !== null) {
    requested += 1;
    const originalPlain = htmlToPlainText(request.hotelHtml);
    const long = sanitizeRichText(output.long_description_html);
    const longPlain = htmlToPlainText(long);
    if (longPlain !== "" && !isCopy(longPlain, originalPlain)) {
      longDescription = long;
      const shortPlain = htmlToPlainText(output.short_description);
      shortDescription = truncatePlain(
        shortPlain === "" ? longPlain : shortPlain,
        SHORT_DESCRIPTION_MAX,
      );
      rewritten += 1;
    }
  }

  const byKey = new Map(request.rooms.map(room => [room.key, room]));
  const roomDescriptions = new Map<string, string>();
  const seenKeys = new Set<string>();
  requested += request.rooms.length;
  for (const item of output.rooms) {
    const room = byKey.get(item.key);
    if (!room || seenKeys.has(item.key)) {
      continue;
    }
    const text = plainRoomDescription(item.description);
    if (text === null || isCopy(text, room.text)) {
      continue;
    }
    seenKeys.add(item.key);
    rewritten += 1;
    for (const roomId of room.roomIds) {
      roomDescriptions.set(roomId, text);
    }
  }

  let status: ContentRewriteResult["status"] = CONTENT_REWRITE_STATUS.DONE;
  if (rewritten === 0) {
    status = CONTENT_REWRITE_STATUS.FAILED;
  } else if (rewritten < requested) {
    status = CONTENT_REWRITE_STATUS.PARTIAL;
  }
  return {
    status,
    model,
    shortDescription,
    longDescription,
    roomDescriptions,
    error:
      status === CONTENT_REWRITE_STATUS.DONE
        ? null
        : `rewritten ${rewritten}/${requested}`,
  };
}

/** User message for the model: data only, as JSON. Pure. */
export function rewriteUserMessage(request: RewriteRequest): string {
  return JSON.stringify(
    {
      hotel_name: request.hotelName,
      city: request.city,
      hotel_description_html: request.hotelHtml,
      rooms: request.rooms.map(room => ({
        key: room.key,
        room_names: room.names,
        description: room.text,
      })),
    },
    null,
    2,
  );
}

export const REWRITE_SYSTEM_PROMPT = `Eres redactor de Viajes4Patas, una web española de alojamientos que admiten perros. Recibes en JSON la descripción de un hotel y de sus habitaciones tal como la publica un proveedor (normalmente en inglés) y debes reescribirlas en español de España con redacción original, para que el texto no sea un duplicado del que publican otras webs.

Reglas:
- Conserva exactamente los hechos: servicios, distancias, horarios, normas, cargos, capacidades y ubicación. No inventes nada que no esté en el original y no omitas datos útiles para el viajero.
- Cambia la estructura y el vocabulario: no traduzcas frase a frase. Tono cercano y claro, en tercera persona.
- No menciones al proveedor, otras webs, precios concretos ni promociones. No añadas información sobre perros que no aparezca en el original.
- long_description_html: la descripción completa del hotel en HTML usando solo <p>, <br>, <strong>, <em>, <ul>, <ol> y <li>, sin atributos. Si hotel_description_html es null, devuelve "".
- short_description: resumen en texto plano de 300 caracteres como máximo, sin HTML. Si hotel_description_html es null, devuelve "".
- rooms: una entrada por cada habitación recibida, con la misma "key" y su descripción reescrita en texto plano (sin HTML). Si no hay habitaciones, devuelve [].`;
