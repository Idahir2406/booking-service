import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository } from "typeorm";

import { envs } from "../../shared/configs/envs";
import { ICAL_FEED_STATUS, ICAL_LIMITS } from "../domain/ical.constants";
import { IcalFeedEntity } from "../entities/ical-feed.entity";
import {
  ICAL_SYNC_OUTCOME,
  IcalSyncService,
  type IcalSyncSummary,
} from "./ical-sync.service";

export interface IcalCronSummary {
  feeds: number;
  synced: number;
  not_modified: number;
  failed: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms).unref();
  });
}

/**
 * iCal import cron (every 15 min) and the pre-checkout sync. The cron never
 * overlaps itself (in-process flag, PROVIDER_CRONS pattern) and walks the
 * due feeds oldest first, a few at a time (staggered, not all at once).
 * ICAL_SYNC_ENABLED=false turns the cron off (e.g. a second instance).
 */
@Injectable()
export class IcalCronsService {
  private readonly logger = new Logger(IcalCronsService.name);
  private running = false;

  constructor(
    @InjectRepository(IcalFeedEntity)
    private readonly feedRepository: Repository<IcalFeedEntity>,
    private readonly syncService: IcalSyncService,
  ) {}

  /** Runs `task` unless disabled or the previous tick is still running. */
  async guarded<T>(task: () => Promise<T>): Promise<T | null> {
    if (!envs.ICAL_SYNC_ENABLED) {
      return null;
    }
    if (this.running) {
      this.logger.warn("iCal sync cron still running; tick skipped");
      return null;
    }
    this.running = true;
    try {
      return await task();
    } catch (error) {
      this.logger.error(`iCal sync cron failed: ${errorMessage(error)}`);
      return null;
    } finally {
      this.running = false;
    }
  }

  @Cron("*/15 * * * *")
  syncDueCron(): Promise<IcalCronSummary | null> {
    return this.guarded(() => this.syncDue());
  }

  /** Active feeds not synced in ~15 min; feeds in error retried hourly. */
  findDueFeeds(now: Date = new Date()): Promise<IcalFeedEntity[]> {
    const activeBefore = new Date(
      now.getTime() - ICAL_LIMITS.CRON_ACTIVE_INTERVAL_MS,
    );
    const errorBefore = new Date(
      now.getTime() - ICAL_LIMITS.CRON_ERROR_INTERVAL_MS,
    );
    return this.feedRepository
      .createQueryBuilder("f")
      .where(
        `(
          (f.status = :active AND (f.last_synced_at IS NULL OR f.last_synced_at < :activeBefore))
          OR (f.status = :error AND (f.last_synced_at IS NULL OR f.last_synced_at < :errorBefore))
        )`,
        {
          active: ICAL_FEED_STATUS.ACTIVE,
          error: ICAL_FEED_STATUS.ERROR,
          activeBefore,
          errorBefore,
        },
      )
      .orderBy("f.last_synced_at", "ASC")
      .addOrderBy("f.id", "ASC")
      .take(ICAL_LIMITS.CRON_BATCH)
      .getMany();
  }

  async syncDue(now: Date = new Date()): Promise<IcalCronSummary> {
    const feeds = await this.findDueFeeds(now);
    const summary: IcalCronSummary = {
      feeds: feeds.length,
      synced: 0,
      not_modified: 0,
      failed: 0,
    };
    const queue = [...feeds];
    const worker = async (): Promise<void> => {
      for (let feed = queue.shift(); feed; feed = queue.shift()) {
        let result: IcalSyncSummary;
        try {
          result = await this.syncService.syncFeed(feed);
        } catch (error) {
          summary.failed += 1;
          this.logger.error(
            `iCal feed ${feed.id} sync crashed: ${errorMessage(error)}`,
          );
          continue;
        }
        switch (result.outcome) {
          case ICAL_SYNC_OUTCOME.SYNCED: {
            summary.synced += 1;

            break;
          }
          case ICAL_SYNC_OUTCOME.NOT_MODIFIED: {
            summary.not_modified += 1;

            break;
          }
          case ICAL_SYNC_OUTCOME.FAILED: {
            summary.failed += 1;

            break;
          }
          // No default
        }
      }
    };
    await Promise.all(
      Array.from({ length: ICAL_LIMITS.CRON_CONCURRENCY }, () => worker()),
    );
    return summary;
  }

  /**
   * Right before charging (quote of a v4p room): feeds of the room whose
   * last sync is older than 10 min are synced now, waiting at most 5 s.
   * Never throws: on failure/timeout the quote goes on with what we have.
   */
  async syncRoomIfStale(
    siteId: number,
    roomId: number,
    now: Date = new Date(),
  ): Promise<void> {
    try {
      const feeds = await this.feedRepository.find({
        where: {
          site_id: siteId,
          room_id: roomId,
          status: In([ICAL_FEED_STATUS.ACTIVE, ICAL_FEED_STATUS.ERROR]),
        },
      });
      const staleBefore = now.getTime() - ICAL_LIMITS.PRE_CHECKOUT_STALE_MS;
      const stale = feeds.filter(
        feed =>
          !feed.last_synced_at ||
          new Date(feed.last_synced_at).getTime() < staleBefore,
      );
      if (stale.length === 0) {
        return;
      }
      await Promise.race([
        Promise.allSettled(
          stale.map(feed =>
            this.syncService.syncFeed(feed, {
              timeoutMs: ICAL_LIMITS.PRE_CHECKOUT_TIMEOUT_MS,
              now,
            }),
          ),
        ),
        delay(ICAL_LIMITS.PRE_CHECKOUT_TIMEOUT_MS),
      ]);
    } catch (error) {
      this.logger.warn(
        `Pre-checkout iCal sync of room ${roomId} skipped: ${errorMessage(error)}`,
      );
    }
  }
}
