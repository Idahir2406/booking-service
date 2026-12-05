import type { IcalConflict } from "../domain/ical-conflicts";
import type { IcalFeedEntity } from "../entities/ical-feed.entity";

import { Injectable, Logger } from "@nestjs/common";

import { MailQueueService } from "../../mail/mail-queue.service";
import { envs } from "../../shared/configs/envs";
import { LegacyDbService } from "../../shared/legacy-db/legacy-db.service";
import {
  LEGACY_CUSTOMER,
  LEGACY_TABLE,
  legacyTableSql,
} from "../../shared/legacy-db/legacy-tables";
import {
  renderEmailLayout,
  withEmailDevBanner,
} from "../../shared/utils/email-layout.util";
import { ICAL_FEED_SOURCE_LABEL } from "../domain/ical.constants";

export interface IcalSite {
  id: number;
  name: string | null;
  email: string | null;
  profile_mode: string | null;
}

interface IcalSiteRow {
  id: number;
  name: string | null;
  email: string | null;
  profile_mode: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function feedName(feed: Pick<IcalFeedEntity, "label" | "source">): string {
  const channel = Object.hasOwn(ICAL_FEED_SOURCE_LABEL, feed.source)
    ? ICAL_FEED_SOURCE_LABEL[feed.source]
    : String(feed.source);
  return feed.label ? `${channel} (${feed.label})` : channel;
}

/**
 * iCal emails (never throw): conflict with a v4p reservation (host + admin,
 * once per conflict) and feed moved to `error` (host). Outside production
 * everything goes to BOOKING_DEV_EMAIL, like the other booking mails.
 */
@Injectable()
export class IcalNotifierService {
  private readonly logger = new Logger(IcalNotifierService.name);

  constructor(
    private readonly mailQueue: MailQueueService,
    private readonly legacyDb: LegacyDbService,
  ) {}

  async loadSite(siteId: number): Promise<IcalSite | null> {
    const row = await this.legacyDb.queryOne<IcalSiteRow>(
      `SELECT id, name, email, profile_mode FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE id = ? AND customer = ?`,
      [siteId, LEGACY_CUSTOMER],
    );
    if (!row) {
      return null;
    }
    return {
      id: Number(row.id),
      name: row.name ?? null,
      email: row.email ?? null,
      profile_mode: row.profile_mode ?? null,
    };
  }

  async notifyConflict(
    feed: IcalFeedEntity,
    conflict: IcalConflict,
  ): Promise<boolean> {
    const site = await this.safeSite(feed.site_id);
    const siteName = site?.name ?? `Alojamiento ${feed.site_id}`;
    const subject = `Choque de calendario en ${siteName}: reserva #${conflict.reservation_id}`;
    const lines = [
      `El calendario externo ${feedName(feed)} de la habitación ${feed.room_id} marca como ocupadas fechas que ya tienen una reserva de viajes4patas.`,
      `Reserva viajes4patas #${conflict.reservation_id}: entrada ${conflict.checkin}, salida ${conflict.checkout}.`,
      `Fechas del calendario externo: del ${conflict.external_start} al ${conflict.external_end} (última noche).`,
      "La reserva de viajes4patas no se ha modificado. Revisa el otro canal para evitar una doble reserva.",
    ];
    return this.send(
      this.recipients(site?.email ?? null, true),
      subject,
      lines,
    );
  }

  async notifyFeedError(feed: IcalFeedEntity): Promise<boolean> {
    const site = await this.safeSite(feed.site_id);
    const siteName = site?.name ?? `Alojamiento ${feed.site_id}`;
    const subject = `No podemos leer tu calendario ${feedName(feed)} (${siteName})`;
    const lines = [
      `Hemos intentado leer varias veces el calendario ${feedName(feed)} de la habitación ${feed.room_id} y no ha sido posible.`,
      `Último error: ${feed.last_error ?? "desconocido"}`,
      "Mientras tanto mantenemos las fechas que ya teníamos importadas. Revisa el enlace en la pestaña Calendario de tu perfil.",
    ];
    return this.send(
      this.recipients(site?.email ?? null, false),
      subject,
      lines,
    );
  }

  private async safeSite(siteId: number): Promise<IcalSite | null> {
    try {
      return await this.loadSite(siteId);
    } catch (error) {
      this.logger.warn(`Site ${siteId} unavailable: ${errorMessage(error)}`);
      return null;
    }
  }

  private recipients(hostEmail: string | null, withAdmin: boolean): string[] {
    const list: string[] = [];
    const host = hostEmail?.trim() ?? "";
    if (EMAIL.test(host)) {
      list.push(host);
    }
    if (withAdmin || list.length === 0) {
      list.push(...envs.BOOKING_ADMIN_EMAILS);
    }
    return [...new Set(list)];
  }

  private async send(
    intended: readonly string[],
    subject: string,
    lines: readonly string[],
  ): Promise<boolean> {
    const production = envs.NODE_ENV === "production";
    const body = renderEmailLayout({
      title: subject,
      heading: subject,
      bodyHtml: lines.map(line => `<p>${escapeHtml(line)}</p>`).join(""),
    });
    let sent = false;
    for (const to of intended) {
      try {
        const result = await this.mailQueue.enqueue({
          to: production ? to : envs.BOOKING_DEV_EMAIL,
          subject: production ? subject : `[DEV → ${to}] ${subject}`,
          html: production ? body : withEmailDevBanner(body, to),
          text: lines.join("\n"),
        });
        sent = sent || result.queued;
      } catch (error) {
        this.logger.error(`iCal email failed: ${errorMessage(error)}`);
      }
    }
    return sent;
  }
}
