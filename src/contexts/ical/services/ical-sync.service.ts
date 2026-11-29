import type { ExternalEvent } from "../domain/ical-parser";

import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { EntityManager, In, Repository } from "typeorm";

import { BlocksEntity } from "../../blocks/entities/blocks.entity";
import { actors } from "../../payments/domain/audit-actor";
import { ReservationEntity } from "../../reservations/entities/reservation.entity";
import { isProviderReservation } from "../../reservations/utils/provider-reservation.util";
import { isReservationBlockingInventory } from "../../reservations/utils/reservation-policy.util";
import { envs } from "../../shared/configs/envs";
import { SiteAuditService } from "../../site-history/services/site-audit.service";
import {
  SITE_AUDIT_ACTION,
  SITE_AUDIT_SOURCE,
} from "../../site-history/utils/site-change.util";
import {
  ICAL_FEED_STATUS,
  ICAL_LIMITS,
  ICAL_PROPERTY_TIMEZONE,
} from "../domain/ical.constants";
import { findIcalConflicts } from "../domain/ical-conflicts";
import { horizonWindow, toIsoDay } from "../domain/ical-dates";
import { diffExternalBlocks } from "../domain/ical-diff";
import { IcalParseError, parseIcalEvents } from "../domain/ical-parser";
import { maskFeedUrl } from "../domain/ical-url";
import { IcalConflictEntity } from "../entities/ical-conflict.entity";
import { IcalFeedEntity } from "../entities/ical-feed.entity";
import { IcalFetcher, IcalFetchError } from "../infrastructure/ical-fetcher";
import { IcalNotifierService } from "./ical-notifier.service";

export const ICAL_SYNC_OUTCOME = {
  SYNCED: "synced",
  NOT_MODIFIED: "not_modified",
  FAILED: "failed",
  SKIPPED: "skipped",
} as const;

export type IcalSyncOutcome =
  (typeof ICAL_SYNC_OUTCOME)[keyof typeof ICAL_SYNC_OUTCOME];

export interface IcalSyncSummary {
  feed_id: number;
  outcome: IcalSyncOutcome;
  inserted: number;
  updated: number;
  removed: number;
  events_count: number;
  /** New conflicts with v4p reservations (emailed once). */
  conflicts: number;
  error: string | null;
}

export type IcalFetchedFeed =
  | { kind: "not_modified" }
  | {
      kind: "ok";
      events: ExternalEvent[];
      etag: string | null;
      lastModified: string | null;
    };

export interface IcalSyncOptions {
  timeoutMs?: number;
  now?: Date;
  /** Already downloaded + parsed body (creation test sync). */
  prefetched?: IcalFetchedFeed;
}

interface ApplyCounts {
  inserted: number;
  updated: number;
  removed: number;
  before: number;
}

const INSERT_CHUNK = 500;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Message stored in feed.last_error / returned to the host. */
export function icalErrorMessage(error: unknown): string {
  if (error instanceof IcalFetchError || error instanceof IcalParseError) {
    return error.message.slice(0, ICAL_LIMITS.MAX_ERROR_LENGTH);
  }
  return "No se pudo sincronizar el calendario.";
}

function emptySummary(
  feedId: number,
  outcome: IcalSyncOutcome,
  error: string | null = null,
): IcalSyncSummary {
  return {
    feed_id: feedId,
    outcome,
    inserted: 0,
    updated: 0,
    removed: 0,
    events_count: 0,
    conflicts: 0,
    error,
  };
}

/**
 * Import side of the iCal sync: download (SSRF-safe) -> parse -> diff the
 * feed's `external` blocks in one transaction -> conflicts with v4p
 * reservations. A failure never touches the existing blocks; after
 * ICAL_LIMITS.FAILURES_TO_ERROR failures in a row the feed goes to `error`
 * and the host is emailed. Blocks are written straight to the repository
 * (BlocksService.create rejects overlaps; an external block may overlap a
 * manual one).
 */
@Injectable()
export class IcalSyncService {
  private readonly logger = new Logger(IcalSyncService.name);
  /** One sync per feed at a time in this process (cron/quote/button). */
  private readonly inFlight = new Map<number, Promise<IcalSyncSummary>>();

  constructor(
    @InjectRepository(IcalFeedEntity)
    private readonly feedRepository: Repository<IcalFeedEntity>,
    @InjectRepository(BlocksEntity)
    private readonly blocksRepository: Repository<BlocksEntity>,
    @InjectRepository(IcalConflictEntity)
    private readonly conflictRepository: Repository<IcalConflictEntity>,
    @InjectRepository(ReservationEntity)
    private readonly reservationRepository: Repository<ReservationEntity>,
    private readonly fetcher: IcalFetcher,
    private readonly notifier: IcalNotifierService,
    private readonly siteAudit: SiteAuditService,
  ) {}

  /** Download + parse only (nothing stored). Throws fetch/parse errors. */
  async fetchAndParse(
    url: string,
    options: {
      etag?: string | null;
      lastModified?: string | null;
      timeoutMs?: number;
      now?: Date;
    } = {},
  ): Promise<IcalFetchedFeed> {
    const result = await this.fetcher.fetch(url, {
      etag: options.etag ?? null,
      lastModified: options.lastModified ?? null,
      timeoutMs: options.timeoutMs ?? envs.ICAL_FETCH_TIMEOUT_MS,
      maxBytes: envs.ICAL_MAX_BYTES,
    });
    if (result.kind === "not_modified") {
      return result;
    }
    const window = horizonWindow(
      options.now ?? new Date(),
      ICAL_LIMITS.HORIZON_MONTHS,
      ICAL_PROPERTY_TIMEZONE,
    );
    const events = parseIcalEvents(result.body, {
      window,
      timeZone: ICAL_PROPERTY_TIMEZONE,
    });
    return {
      kind: "ok",
      events,
      etag: result.etag?.slice(0, 255) ?? null,
      lastModified: result.lastModified?.slice(0, 64) ?? null,
    };
  }

  /** Syncs one feed; concurrent calls for the same feed share the run. */
  syncFeed(
    feed: IcalFeedEntity,
    options: IcalSyncOptions = {},
  ): Promise<IcalSyncSummary> {
    const running = this.inFlight.get(feed.id);
    if (running) {
      return running;
    }
    const run = this.runSync(feed, options).finally(() => {
      this.inFlight.delete(feed.id);
    });
    this.inFlight.set(feed.id, run);
    return run;
  }

  private async runSync(
    feed: IcalFeedEntity,
    options: IcalSyncOptions,
  ): Promise<IcalSyncSummary> {
    const now = options.now ?? new Date();
    let fetched: IcalFetchedFeed;
    try {
      fetched =
        options.prefetched ??
        (await this.fetchAndParse(feed.url, {
          etag: feed.etag,
          lastModified: feed.last_modified,
          timeoutMs: options.timeoutMs,
          now,
        }));
    } catch (error) {
      return this.recordFailure(feed, error, now);
    }

    if (fetched.kind === "not_modified") {
      await this.feedRepository.update(feed.id, {
        status:
          feed.status === ICAL_FEED_STATUS.DISABLED
            ? feed.status
            : ICAL_FEED_STATUS.ACTIVE,
        last_synced_at: now,
        last_success_at: now,
        last_error: null,
        consecutive_failures: 0,
      });
      return {
        ...emptySummary(feed.id, ICAL_SYNC_OUTCOME.NOT_MODIFIED),
        events_count: feed.events_count,
      };
    }

    let counts: ApplyCounts | null;
    try {
      counts = await this.applyEvents(feed, fetched, now);
    } catch (error) {
      this.logger.error(
        `iCal feed ${feed.id} (${maskFeedUrl(feed.url)}) apply failed: ${errorMessage(error)}`,
      );
      return this.recordFailure(feed, error, now);
    }
    if (!counts) {
      return emptySummary(feed.id, ICAL_SYNC_OUTCOME.SKIPPED);
    }

    if (counts.inserted + counts.updated + counts.removed > 0) {
      await this.siteAudit.record({
        siteId: feed.site_id,
        action: SITE_AUDIT_ACTION.ICAL_SYNCED,
        actor: actors.system("ical_sync"),
        source: SITE_AUDIT_SOURCE.ICAL_SYNC,
        before: { external_events: counts.before },
        after: { external_events: fetched.events.length },
        metadata: {
          room_id: feed.room_id,
          feed_id: feed.id,
          inserted: counts.inserted,
          updated: counts.updated,
          removed: counts.removed,
        },
        always: true,
      });
    }

    let conflicts = 0;
    try {
      conflicts = await this.detectConflicts(feed, now);
    } catch (error) {
      this.logger.error(
        `iCal feed ${feed.id} conflict check failed: ${errorMessage(error)}`,
      );
    }

    return {
      feed_id: feed.id,
      outcome: ICAL_SYNC_OUTCOME.SYNCED,
      inserted: counts.inserted,
      updated: counts.updated,
      removed: counts.removed,
      events_count: fetched.events.length,
      conflicts,
      error: null,
    };
  }

  /**
   * Diff + write in one transaction. The feed row is locked first, so two
   * processes never apply the same feed at once; null when the feed was
   * deleted meanwhile (nothing written).
   */
  private applyEvents(
    feed: IcalFeedEntity,
    fetched: Extract<IcalFetchedFeed, { kind: "ok" }>,
    now: Date,
  ): Promise<ApplyCounts | null> {
    return this.feedRepository.manager.transaction(
      async (manager: EntityManager) => {
        const feeds = manager.getRepository(IcalFeedEntity);
        const locked = await feeds.findOne({
          where: { id: feed.id },
          lock: { mode: "pessimistic_write" },
        });
        if (!locked) {
          return null;
        }
        const blocks = manager.getRepository(BlocksEntity);
        const existing = await blocks.find({
          where: { ical_feed_id: feed.id, type: "external" },
          order: { id: "ASC" },
        });
        const diff = diffExternalBlocks(
          existing.map(block => ({
            id: block.id,
            external_uid: block.external_uid ?? null,
            start_date: toIsoDay(block.start_date),
            end_date: toIsoDay(block.end_date),
            summary: block.summary ?? null,
          })),
          fetched.events,
        );

        for (let index = 0; index < diff.insert.length; index += INSERT_CHUNK) {
          await blocks.insert(
            diff.insert.slice(index, index + INSERT_CHUNK).map(event => ({
              site_id: feed.site_id,
              room_id: feed.room_id,
              start_date: event.start_date,
              end_date: event.end_date,
              type: "external" as const,
              reference_id: feed.id,
              ical_feed_id: feed.id,
              external_uid: event.uid,
              summary: event.summary,
            })),
          );
        }
        for (const change of diff.update) {
          await blocks.update(change.id, {
            start_date: change.event.start_date,
            end_date: change.event.end_date,
            summary: change.event.summary,
          });
        }
        if (diff.remove.length > 0) {
          await blocks.softDelete({ id: In(diff.remove) });
        }

        await feeds.update(feed.id, {
          status:
            locked.status === ICAL_FEED_STATUS.DISABLED
              ? locked.status
              : ICAL_FEED_STATUS.ACTIVE,
          last_synced_at: now,
          last_success_at: now,
          last_error: null,
          consecutive_failures: 0,
          etag: fetched.etag,
          last_modified: fetched.lastModified,
          events_count: fetched.events.length,
        });

        return {
          inserted: diff.insert.length,
          updated: diff.update.length,
          removed: diff.remove.length,
          before: existing.length,
        };
      },
    );
  }

  private async recordFailure(
    feed: IcalFeedEntity,
    error: unknown,
    now: Date,
  ): Promise<IcalSyncSummary> {
    const message = icalErrorMessage(error);
    const failures = feed.consecutive_failures + 1;
    const toError =
      feed.status === ICAL_FEED_STATUS.ACTIVE &&
      failures >= ICAL_LIMITS.FAILURES_TO_ERROR;
    this.logger.warn(
      `iCal feed ${feed.id} (${maskFeedUrl(feed.url)}) failed ${failures}x: ${message}`,
    );
    try {
      await this.feedRepository.update(feed.id, {
        last_synced_at: now,
        last_error: message,
        consecutive_failures: failures,
        ...(toError ? { status: ICAL_FEED_STATUS.ERROR } : {}),
      });
    } catch (updateError) {
      this.logger.error(
        `iCal feed ${feed.id} failure not recorded: ${errorMessage(updateError)}`,
      );
    }
    if (toError) {
      await this.notifier.notifyFeedError({
        ...feed,
        status: ICAL_FEED_STATUS.ERROR,
        last_error: message,
        consecutive_failures: failures,
      });
    }
    return emptySummary(feed.id, ICAL_SYNC_OUTCOME.FAILED, message);
  }

  /**
   * External blocks of the feed overlapping a reservation that holds
   * inventory: recorded in ical_conflicts and emailed once. The
   * reservation is never touched.
   */
  async detectConflicts(feed: IcalFeedEntity, now: Date): Promise<number> {
    const blocks = await this.blocksRepository.find({
      where: { ical_feed_id: feed.id, type: "external" },
    });
    if (blocks.length === 0) {
      return 0;
    }
    const ranges = blocks.map(block => ({
      external_uid: block.external_uid ?? `block:${block.id}`,
      start_date: toIsoDay(block.start_date),
      end_date: toIsoDay(block.end_date),
    }));
    // ISO days compare as strings (no Math.min/max: they coerce to NaN).
    const starts = ranges.map(range => range.start_date).sort();
    const ends = ranges.map(range => range.end_date).sort();
    const minStart = starts.at(0) ?? "";
    const maxEnd = ends.at(-1) ?? "";

    const rows = await this.reservationRepository
      .createQueryBuilder("r")
      .where("r.site_id = :siteId", { siteId: feed.site_id })
      .andWhere("r.room_id = :roomId", { roomId: feed.room_id })
      .andWhere("r.checkin <= :maxEnd", { maxEnd })
      .andWhere("r.checkout > :minStart", { minStart })
      .andWhere("r.status != :cancelled", { cancelled: "cancelled" })
      .getMany();
    const reservations = rows
      .filter(
        row =>
          !isProviderReservation(row) &&
          isReservationBlockingInventory(row, now),
      )
      .map(row => ({
        id: row.id,
        checkin: toIsoDay(row.checkin),
        checkout: toIsoDay(row.checkout),
      }));
    const conflicts = findIcalConflicts(ranges, reservations);
    if (conflicts.length === 0) {
      return 0;
    }

    const known = await this.conflictRepository.find({
      where: { feed_id: feed.id },
    });
    const knownKeys = new Set(
      known.map(row => `${row.external_uid}|${row.reservation_id}`),
    );
    let created = 0;
    for (const conflict of conflicts) {
      const key = `${conflict.external_uid}|${conflict.reservation_id}`;
      if (knownKeys.has(key)) {
        continue;
      }
      knownKeys.add(key);
      try {
        await this.conflictRepository.insert({
          feed_id: feed.id,
          external_uid: conflict.external_uid,
          reservation_id: conflict.reservation_id,
          notified_at: null,
        });
      } catch {
        // Unique (feed, uid, reservation): another process recorded it.
        continue;
      }
      created += 1;
      this.logger.warn(
        `iCal feed ${feed.id} overlaps reservation ${conflict.reservation_id}`,
      );
      if (await this.notifier.notifyConflict(feed, conflict)) {
        await this.conflictRepository.update(
          {
            feed_id: feed.id,
            external_uid: conflict.external_uid,
            reservation_id: conflict.reservation_id,
          },
          { notified_at: now },
        );
      }
    }
    return created;
  }
}
