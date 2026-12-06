import type { WizardMissingItem } from "../types/site-wizard.types";

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";

import { LegacyDbService } from "@/shared/legacy-db/legacy-db.service";
import {
  LEGACY_CUSTOMER,
  LEGACY_TABLE,
  legacyTableSql,
} from "@/shared/legacy-db/legacy-tables";

import { actors } from "@/contexts/payments/domain/audit-actor";
import { SiteAuditService } from "@/contexts/site-history/services/site-audit.service";
import {
  SITE_AUDIT_ACTION,
  SITE_AUDIT_SOURCE,
} from "@/contexts/site-history/utils/site-change.util";
import { StripeService } from "@/contexts/stripe/services/stripe.service";

import { SiteSettingsEntity } from "../entities/site-settings.entity";
import {
  isSiteReviewStatus,
  matchesReviewFilter,
  normalizeReviewRejectReason,
  parseOptionalSiteId,
  parseReviewFilter,
  providerReviewState,
  reviewCounters,
  SITE_REVIEW_ERROR,
  SITE_REVIEW_KIND,
  SITE_REVIEW_RULES,
  SITE_REVIEW_SOURCE,
  SITE_REVIEW_STATUS,
  type SiteReviewItem,
  sortReviewQueue,
} from "../utils/site-approval.utils";
import { SiteReviewNotifierService } from "./site-review-notifier.service";
import { SiteReviewWizardService } from "./site-review-wizard.service";

const ACTIVE = "S";
const INACTIVE = "N";
const PROVIDER_MODE = "provider";

export interface ReviewActorRef {
  name: string;
}

export interface SiteReviewQueue {
  items: SiteReviewItem[];
  counters: { pending: number; rejected: number; approved: number };
}

export interface SiteReviewDetail {
  item: SiteReviewItem;
  /** Booking only: wizard step 7 checklist at review time. */
  checks: {
    can_publish: boolean;
    missing_required: WizardMissingItem[];
    completeness_percent: number | null;
  } | null;
}

interface BookingRow {
  site_id: number | string;
  review_status: string | null;
  wizard_completed_at: Date | string | null;
  reviewed_at: Date | string | null;
  reviewed_by: string | null;
  reject_reason: string | null;
  name: string | null;
  alias_l1: string | null;
  email: string | null;
  active: string | null;
  user_id: number | string | null;
}

interface ProviderRow {
  site_id: number | string;
  pets_changes_pending: number | string | boolean | null;
  inv_status: string | null;
  inv_email: string | null;
  submitted_at: Date | string | null;
  reviewed_at: Date | string | null;
  reject_reason: string | null;
  name: string | null;
  alias_l1: string | null;
  email: string | null;
  active: string | null;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function text(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

function siteName(name: string | null, siteId: number): string {
  return text(name) ?? `#${siteId}`;
}

function isActive(value: string | null): boolean {
  return (value ?? "").trim().toUpperCase() === ACTIVE;
}

function truthy(value: number | string | boolean | null): boolean {
  return value === true || value === 1 || value === "1";
}

function reviewError(
  code: string,
  message: string,
  kind: "bad" | "conflict" | "notfound",
  extra: Record<string, unknown> = {},
): Error {
  const body = { code, message, ...extra };
  if (kind === "notfound") return new NotFoundException(body);
  if (kind === "conflict") return new ConflictException(body);
  return new BadRequestException(body);
}

/**
 * Unified admin review (admino > REVISIÓN DE ALOJAMIENTOS, 2026-12-05).
 * - Queue: own-host (booking) listings submitted from the wizard plus
 *   claimed provider hotels, one item per site with the same shape.
 * - Approve / reject of booking listings lives here. Provider claims keep
 *   their own endpoints (admin/providers/nuitee/sites/:id/review/*): the
 *   admino page calls one or the other by item.source.
 * Approving publishes the listing (v4p_jsites1.active = 'S'); rejecting
 * leaves it hidden and emails the reason to the host, who fixes it in the
 * wizard and submits again (review_status goes back to 'submitted').
 */
@Injectable()
export class SiteApprovalsService {
  private readonly logger = new Logger(SiteApprovalsService.name);

  constructor(
    private readonly legacyDb: LegacyDbService,
    private readonly reviewWizard: SiteReviewWizardService,
    private readonly notifier: SiteReviewNotifierService,
    private readonly audit: SiteAuditService,
    @InjectRepository(SiteSettingsEntity)
    private readonly settingsRepository: Repository<SiteSettingsEntity>,
    @Optional() private readonly stripeService?: StripeService,
  ) {}

  async queue(query: Record<string, unknown>): Promise<SiteReviewQueue> {
    const filter = parseReviewFilter(query.status);
    if (filter === null) {
      throw reviewError(
        SITE_REVIEW_ERROR.INVALID_FILTER,
        "Filtro no válido (pending, rejected, approved o all).",
        "bad",
      );
    }
    const siteId = parseOptionalSiteId(query.site_id);
    const [booking, provider] = await Promise.all([
      this.bookingItems(siteId),
      this.providerItems(siteId),
    ]);
    const all = sortReviewQueue([...booking, ...provider]);
    return {
      // ?site_id= (link of the admin email) shows that site whatever its status.
      items: all
        .filter(
          item => siteId !== null || matchesReviewFilter(item.status, filter),
        )
        .slice(0, SITE_REVIEW_RULES.QUEUE_LIMIT),
      counters: reviewCounters(all),
    };
  }

  async detail(siteId: number): Promise<SiteReviewDetail> {
    const booking = await this.bookingItems(siteId);
    if (booking.length > 0) {
      return { item: booking[0], checks: await this.checks(siteId) };
    }
    const provider = await this.providerItems(siteId);
    if (provider.length > 0) {
      return { item: provider[0], checks: null };
    }
    throw reviewError(
      SITE_REVIEW_ERROR.SITE_NOT_FOUND,
      "Este alojamiento no tiene ninguna revisión.",
      "notfound",
    );
  }

  async approve(
    siteId: number,
    actor: ReviewActorRef | null,
  ): Promise<SiteReviewDetail> {
    const site = await this.bookingSiteOrThrow(siteId);
    if (site.review_status !== SITE_REVIEW_STATUS.SUBMITTED) {
      throw reviewError(
        SITE_REVIEW_ERROR.NOT_SUBMITTED,
        "El alojamiento no está pendiente de revisión.",
        "conflict",
      );
    }
    // Same rule as the host's "Enviar a revisión": never publish a listing
    // that lost a required item since it was submitted.
    const checks = await this.checks(siteId);
    if (checks && !checks.can_publish) {
      throw reviewError(
        SITE_REVIEW_ERROR.INCOMPLETE,
        "Al alojamiento le faltan datos obligatorios: recházalo indicando qué debe completar.",
        "conflict",
        { missing_required: checks.missing_required },
      );
    }
    const reviewer = actor?.name ?? "admino";
    // Booking listings are public only while the host can charge: approved
    // without Stripe ready stays hidden (active 'N') and is published by the
    // Stripe status sync once the host completes Stripe.
    const publish = await this.hostCanCharge(siteId);
    const changed = await this.settingsRepository.manager.transaction(
      async manager => {
        const result: unknown = await manager.query(
          `UPDATE site_settings
           SET review_status = ?, reviewed_at = NOW(), reviewed_by = ?, reject_reason = NULL
           WHERE site_id = ? AND review_status = ?`,
          [
            SITE_REVIEW_STATUS.APPROVED,
            reviewer,
            siteId,
            SITE_REVIEW_STATUS.SUBMITTED,
          ],
        );
        if (affected(result) !== 1) {
          return false;
        }
        await this.legacyDb.query(
          `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES1)}
           SET active = ? WHERE id = ? AND customer = ?`,
          [publish ? ACTIVE : INACTIVE, siteId, LEGACY_CUSTOMER],
          manager,
        );
        return true;
      },
    );
    if (!changed) {
      // Another admin decided first (double click / two tabs).
      throw reviewError(
        SITE_REVIEW_ERROR.NOT_SUBMITTED,
        "El alojamiento ya no está pendiente de revisión. Recarga.",
        "conflict",
      );
    }
    await this.audit.record({
      siteId,
      action: SITE_AUDIT_ACTION.REVIEW_APPROVED,
      actor: actors.admin(reviewer),
      source: SITE_AUDIT_SOURCE.ADMINO,
      before: {
        review_status: SITE_REVIEW_STATUS.SUBMITTED,
        active: isActive(site.active),
      },
      after: { review_status: SITE_REVIEW_STATUS.APPROVED, active: publish },
      metadata: { admin: reviewer },
      always: true,
    });
    const to = text(site.email);
    if (to) {
      await this.notifier.notifyApproved({
        siteId,
        to,
        siteName: siteName(site.name, siteId),
      });
    } else {
      this.logger.warn(`Site ${siteId} approved without host email`);
    }
    this.logger.log(`Booking site ${siteId}: review approved (${reviewer})`);
    return this.detail(siteId);
  }

  async reject(
    siteId: number,
    body: unknown,
    actor: ReviewActorRef | null,
  ): Promise<SiteReviewDetail> {
    const raw =
      typeof body === "object" && body !== null
        ? (body as Record<string, unknown>).reason
        : undefined;
    const reason = normalizeReviewRejectReason(raw);
    if (reason === null) {
      throw reviewError(
        SITE_REVIEW_ERROR.INVALID_REASON,
        `Escribe el motivo (entre ${SITE_REVIEW_RULES.REJECT_REASON_MIN} y ${SITE_REVIEW_RULES.REJECT_REASON_MAX} caracteres).`,
        "bad",
      );
    }
    const site = await this.bookingSiteOrThrow(siteId);
    const reviewer = actor?.name ?? "admino";
    const result: unknown = await this.settingsRepository.manager.query(
      `UPDATE site_settings
       SET review_status = ?, reviewed_at = NOW(), reviewed_by = ?, reject_reason = ?
       WHERE site_id = ? AND review_status = ?`,
      [
        SITE_REVIEW_STATUS.REJECTED,
        reviewer,
        reason,
        siteId,
        SITE_REVIEW_STATUS.SUBMITTED,
      ],
    );
    if (affected(result) !== 1) {
      throw reviewError(
        SITE_REVIEW_ERROR.NOT_SUBMITTED,
        "El alojamiento no está pendiente de revisión.",
        "conflict",
      );
    }
    await this.audit.record({
      siteId,
      action: SITE_AUDIT_ACTION.REVIEW_REJECTED,
      actor: actors.admin(reviewer),
      source: SITE_AUDIT_SOURCE.ADMINO,
      before: { review_status: SITE_REVIEW_STATUS.SUBMITTED },
      after: {
        review_status: SITE_REVIEW_STATUS.REJECTED,
        reject_reason: reason,
      },
      metadata: { admin: reviewer },
      always: true,
    });
    const to = text(site.email);
    if (to) {
      await this.notifier.notifyRejected({
        siteId,
        to,
        siteName: siteName(site.name, siteId),
        reason,
      });
    } else {
      this.logger.warn(`Site ${siteId} rejected without host email`);
    }
    this.logger.log(`Booking site ${siteId}: review rejected (${reviewer})`);
    return this.detail(siteId);
  }

  // ---------------------------------------------------------------- helpers

  /** Booking listing with a review, or 404 / 409 (provider hotels use their own endpoints). */
  /**
   * true when the host's Stripe can charge. No Stripe service (tests) or a
   * Stripe error = true: /reservar and the quote still block payments.
   */
  private async hostCanCharge(siteId: number): Promise<boolean> {
    if (!this.stripeService) {
      return true;
    }
    try {
      const owner = await this.legacyDb.queryOne<{
        user_id: number | string | null;
      }>(
        `SELECT user_id FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
         WHERE id = ? AND customer = ?`,
        [siteId, LEGACY_CUSTOMER],
      );
      const userId = Number(owner?.user_id ?? 0);
      if (!userId) {
        return false;
      }
      const status = await this.stripeService.getConnectStatus(userId);
      return status.can_use_reservations;
    } catch {
      return true;
    }
  }

  private async bookingSiteOrThrow(siteId: number): Promise<BookingRow> {
    const rows = await this.bookingRows(siteId);
    if (rows.length === 0) {
      const provider = await this.providerItems(siteId);
      throw provider.length > 0
        ? reviewError(
            SITE_REVIEW_ERROR.NOT_BOOKING_SITE,
            "Es un hotel de proveedor: se revisa con sus propias acciones.",
            "conflict",
          )
        : reviewError(
            SITE_REVIEW_ERROR.SITE_NOT_FOUND,
            "Este alojamiento no tiene ninguna revisión.",
            "notfound",
          );
    }
    return rows[0];
  }

  private async checks(siteId: number): Promise<SiteReviewDetail["checks"]> {
    try {
      const owner = await this.legacyDb.queryOne<{
        user_id: number | string | null;
      }>(
        `SELECT user_id FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
         WHERE id = ? AND customer = ?`,
        [siteId, LEGACY_CUSTOMER],
      );
      const userId = Number(owner?.user_id ?? 0);
      const review = await this.reviewWizard.get(
        siteId,
        Number.isInteger(userId) && userId > 0 ? userId : null,
      );
      return {
        can_publish: review.can_publish,
        missing_required: review.missing_required,
        completeness_percent:
          typeof review.completeness.percent === "number"
            ? review.completeness.percent
            : null,
      };
    } catch (error) {
      this.logger.warn(
        `review checks failed for site ${siteId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private bookingRows(siteId: number | null): Promise<BookingRow[]> {
    return this.legacyDb.query<BookingRow>(
      `SELECT ss.site_id, ss.review_status, ss.wizard_completed_at, ss.reviewed_at,
              ss.reviewed_by, ss.reject_reason,
              s.name, s.alias_l1, s.email, s.active, s.user_id
       FROM site_settings ss
       JOIN ${legacyTableSql(LEGACY_TABLE.SITES1)} s ON s.id = ss.site_id AND s.customer = ?
       WHERE ss.review_status IS NOT NULL
         AND (s.profile_mode IS NULL OR s.profile_mode <> ?)
         ${siteId === null ? "" : "AND ss.site_id = ?"}
       ORDER BY ss.wizard_completed_at DESC
       LIMIT 500`,
      siteId === null
        ? [LEGACY_CUSTOMER, PROVIDER_MODE]
        : [LEGACY_CUSTOMER, PROVIDER_MODE, siteId],
    );
  }

  private async bookingItems(siteId: number | null): Promise<SiteReviewItem[]> {
    const rows = await this.bookingRows(siteId);
    return rows
      .filter(row => isSiteReviewStatus(row.review_status))
      .map(row => {
        const id = Number(row.site_id);
        return {
          site_id: id,
          site_name: siteName(row.name, id),
          site_alias: text(row.alias_l1),
          host_email: text(row.email),
          source: SITE_REVIEW_SOURCE.BOOKING,
          kind: SITE_REVIEW_KIND.INITIAL,
          status: row.review_status as SiteReviewItem["status"],
          submitted_at: iso(row.wizard_completed_at),
          reviewed_at: iso(row.reviewed_at),
          reviewed_by: text(row.reviewed_by),
          reject_reason: text(row.reject_reason),
          active: isActive(row.active),
        };
      });
  }

  private async providerItems(
    siteId: number | null,
  ): Promise<SiteReviewItem[]> {
    const rows = await this.legacyDb.query<ProviderRow>(
      `SELECT p.site_id, p.pets_changes_pending,
              i.status AS inv_status, i.email AS inv_email, i.submitted_at,
              i.reviewed_at, i.reject_reason,
              s.name, s.alias_l1, s.email, s.active
       FROM provider_properties p
       JOIN ${legacyTableSql(LEGACY_TABLE.SITES1)} s ON s.id = p.site_id AND s.customer = ?
       LEFT JOIN provider_host_invitations i ON i.id = (
         SELECT MAX(i2.id) FROM provider_host_invitations i2 WHERE i2.site_id = p.site_id
       )
       WHERE (p.pets_changes_pending = 1 OR i.status IN ('submitted', 'claimed', 'approved'))
         ${siteId === null ? "" : "AND p.site_id = ?"}
       LIMIT 500`,
      siteId === null ? [LEGACY_CUSTOMER] : [LEGACY_CUSTOMER, siteId],
    );
    const items: SiteReviewItem[] = [];
    for (const row of rows) {
      const state = providerReviewState({
        invitationStatus: row.inv_status,
        rejectReason: row.reject_reason,
        petsChangesPending: truthy(row.pets_changes_pending),
      });
      if (!state) {
        continue;
      }
      const id = Number(row.site_id);
      items.push({
        site_id: id,
        site_name: siteName(row.name, id),
        site_alias: text(row.alias_l1),
        host_email: text(row.inv_email) ?? text(row.email),
        source: SITE_REVIEW_SOURCE.PROVIDER,
        kind: state.kind,
        status: state.status,
        submitted_at: iso(row.submitted_at),
        reviewed_at: iso(row.reviewed_at),
        reviewed_by: null,
        reject_reason: text(row.reject_reason),
        active: isActive(row.active),
      });
    }
    return items;
  }
}

/** mysql2 ResultSetHeader.affectedRows (0 when the driver returns no header). */
function affected(result: unknown): number {
  const header: unknown = Array.isArray(result) ? result[0] : result;
  if (typeof header === "object" && header !== null) {
    const value = (header as { affectedRows?: unknown }).affectedRows;
    return typeof value === "number" ? value : 0;
  }
  return 0;
}
