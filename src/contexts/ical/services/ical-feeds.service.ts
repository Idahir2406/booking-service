import type { Actor } from "../../payments/domain/audit-actor";

import { randomBytes } from "node:crypto";

import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, IsNull, Repository } from "typeorm";

import { BlocksEntity } from "../../blocks/entities/blocks.entity";
import { RoomEntity } from "../../rooms/entities/room.entity";
import { envs } from "../../shared/configs/envs";
import { SiteAuditService } from "../../site-history/services/site-audit.service";
import {
  SITE_AUDIT_ACTION,
  SITE_AUDIT_SOURCE,
  type SiteAuditAction,
} from "../../site-history/utils/site-change.util";
import {
  isProviderMode,
  PROVIDER_MANAGED_CODE,
  PROVIDER_MANAGED_MESSAGE,
} from "../../site-wizard/utils/provider-managed.utils";
import {
  ICAL_ERROR_CODE,
  ICAL_FEED_STATUS,
  ICAL_LIMITS,
  type IcalFeedSource,
  type IcalFeedStatus,
} from "../domain/ical.constants";
import { IcalUrlError, maskFeedUrl, parseFeedUrl } from "../domain/ical-url";
import { IcalFeedEntity } from "../entities/ical-feed.entity";
import { IcalNotifierService } from "./ical-notifier.service";
import {
  icalErrorMessage,
  type IcalFetchedFeed,
  IcalSyncService,
  type IcalSyncSummary,
} from "./ical-sync.service";

/** Feed as shown to the host: the URL only masked. */
export interface IcalFeedView {
  id: number;
  room_id: number;
  label: string | null;
  source: IcalFeedSource;
  status: IcalFeedStatus;
  url_masked: string;
  last_synced_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  events_count: number;
  created_at: string | null;
}

export interface IcalExportLink {
  room_id: number;
  /** Path on this API, e.g. /v1/ical/rooms/12/<token>.ics */
  export_path: string;
  /** Absolute URL when ICAL_EXPORT_BASE_URL is set, else null. */
  export_url: string | null;
}

export interface IcalRoomView extends IcalExportLink {
  room_name: string;
  is_active: boolean;
  feeds: IcalFeedView[];
}

export interface IcalFeedWithSync {
  feed: IcalFeedView;
  sync: IcalSyncSummary;
}

export interface IcalFeedDeleted {
  id: number;
  deleted: true;
  blocks_removed: number;
}

export interface AddIcalFeedInput {
  url: string;
  source: IcalFeedSource;
  label?: string | null;
}

export interface UpdateIcalFeedInput {
  label?: string | null;
  status?: IcalFeedStatus;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function cleanLabel(label: string | null | undefined): string | null {
  const trimmed = (label ?? "").replaceAll(/\s+/g, " ").trim();
  return trimmed === "" ? null : trimmed.slice(0, ICAL_LIMITS.MAX_LABEL_LENGTH);
}

export function toFeedView(feed: IcalFeedEntity): IcalFeedView {
  return {
    id: feed.id,
    room_id: feed.room_id,
    label: feed.label ?? null,
    source: feed.source,
    status: feed.status,
    url_masked: maskFeedUrl(feed.url),
    last_synced_at: iso(feed.last_synced_at),
    last_success_at: iso(feed.last_success_at),
    last_error: feed.last_error ?? null,
    consecutive_failures: Number(feed.consecutive_failures),
    events_count: Number(feed.events_count),
    created_at: iso(feed.created_at),
  };
}

export function exportLink(roomId: number, token: string): IcalExportLink {
  const exportPath = `/v1/ical/rooms/${roomId}/${token}.ics`;
  const base = envs.ICAL_EXPORT_BASE_URL?.replace(/\/+$/, "");
  return {
    room_id: roomId,
    export_path: exportPath,
    export_url: base ? `${base}${exportPath}` : null,
  };
}

export function newExportToken(): string {
  return randomBytes(32).toString("base64url");
}

function auditableFeed(feed: IcalFeedEntity | null) {
  if (!feed) {
    return {};
  }
  return {
    room_id: feed.room_id,
    label: feed.label ?? null,
    source: feed.source,
    status: feed.status,
    url: maskFeedUrl(feed.url),
  };
}

/**
 * Host "Calendario" tab (internal API, X-Internal-Key): export link and
 * imported calendars per room. Every route checks that the room / feed
 * belongs to the site; provider sites answer 409 provider_managed.
 */
@Injectable()
export class IcalFeedsService {
  constructor(
    @InjectRepository(IcalFeedEntity)
    private readonly feedRepository: Repository<IcalFeedEntity>,
    @InjectRepository(BlocksEntity)
    private readonly blocksRepository: Repository<BlocksEntity>,
    @InjectRepository(RoomEntity)
    private readonly roomRepository: Repository<RoomEntity>,
    private readonly syncService: IcalSyncService,
    private readonly notifier: IcalNotifierService,
    private readonly siteAudit: SiteAuditService,
  ) {}

  async listRooms(siteId: number): Promise<IcalRoomView[]> {
    await this.assertManageable(siteId);
    const rooms = await this.roomRepository
      .createQueryBuilder("r")
      .addSelect("r.ical_export_token")
      .where("r.site_id = :siteId", { siteId })
      .andWhere("r.provider_room_id IS NULL")
      .orderBy("r.sort_order", "ASC")
      .addOrderBy("r.id", "ASC")
      .getMany();
    if (rooms.length === 0) {
      return [];
    }
    const feeds = await this.feedRepository.find({
      where: { site_id: siteId, room_id: In(rooms.map(room => room.id)) },
      order: { id: "ASC" },
    });
    const views: IcalRoomView[] = [];
    for (const room of rooms) {
      const token =
        room.ical_export_token ?? (await this.ensureExportToken(room.id));
      views.push({
        ...exportLink(room.id, token),
        room_name: room.name,
        is_active: room.is_active,
        feeds: feeds
          .filter(feed => feed.room_id === room.id)
          .map(feed => toFeedView(feed)),
      });
    }
    return views;
  }

  /**
   * Validates the URL, downloads + parses it once (nothing saved when it is
   * not a readable iCal), then saves the feed and applies that first sync.
   */
  async addFeed(
    siteId: number,
    roomId: number,
    input: AddIcalFeedInput,
    actor: Actor | null,
    now: Date = new Date(),
  ): Promise<IcalFeedWithSync> {
    await this.assertManageable(siteId);
    await this.findRoom(siteId, roomId);

    let url: string;
    try {
      url = parseFeedUrl(input.url).toString();
    } catch (error) {
      throw new UnprocessableEntityException({
        code: ICAL_ERROR_CODE.INVALID_URL,
        message:
          error instanceof IcalUrlError
            ? error.message
            : "La URL del calendario no es válida.",
      });
    }

    const existing = await this.feedRepository.find({
      where: { site_id: siteId, room_id: roomId },
    });
    if (existing.length >= ICAL_LIMITS.MAX_FEEDS_PER_ROOM) {
      throw new ConflictException({
        code: ICAL_ERROR_CODE.FEED_LIMIT,
        message: `Cada habitación admite como máximo ${ICAL_LIMITS.MAX_FEEDS_PER_ROOM} calendarios.`,
      });
    }
    if (existing.some(feed => feed.url === url)) {
      throw new ConflictException({
        code: ICAL_ERROR_CODE.FEED_DUPLICATE,
        message: "Ese calendario ya está añadido a esta habitación.",
      });
    }

    let fetched: IcalFetchedFeed;
    try {
      fetched = await this.syncService.fetchAndParse(url, { now });
    } catch (error) {
      throw new UnprocessableEntityException({
        code: ICAL_ERROR_CODE.UNREADABLE,
        message: icalErrorMessage(error),
      });
    }

    const feed = await this.feedRepository.save(
      this.feedRepository.create({
        site_id: siteId,
        room_id: roomId,
        label: cleanLabel(input.label),
        source: input.source,
        url,
        status: ICAL_FEED_STATUS.ACTIVE,
        consecutive_failures: 0,
        events_count: 0,
      }),
    );
    await this.audit(
      SITE_AUDIT_ACTION.ICAL_FEED_ADDED,
      actor,
      siteId,
      {},
      auditableFeed(feed),
      { room_id: roomId, feed_id: feed.id },
    );

    const sync = await this.syncService.syncFeed(feed, {
      now,
      prefetched: fetched,
    });
    return { feed: toFeedView(await this.reload(feed)), sync };
  }

  async updateFeed(
    siteId: number,
    feedId: number,
    input: UpdateIcalFeedInput,
    actor: Actor | null,
  ): Promise<IcalFeedView> {
    await this.assertManageable(siteId);
    const before = await this.findFeed(siteId, feedId);
    const changes: Partial<IcalFeedEntity> = {};
    if (input.label !== undefined) {
      changes.label = cleanLabel(input.label);
    }
    if (input.status !== undefined && input.status !== before.status) {
      changes.status = input.status;
      if (input.status === ICAL_FEED_STATUS.ACTIVE) {
        // Re-enabled by the host: fresh retry count, synced at next tick.
        changes.consecutive_failures = 0;
        changes.last_synced_at = null;
      }
    }
    if (Object.keys(changes).length > 0) {
      await this.feedRepository.update(feedId, changes);
    }
    const after = await this.reload(before);
    await this.audit(
      SITE_AUDIT_ACTION.ICAL_FEED_UPDATED,
      actor,
      siteId,
      auditableFeed(before),
      auditableFeed(after),
      { room_id: after.room_id, feed_id: feedId },
    );
    return toFeedView(after);
  }

  /** Deletes the feed and soft-deletes its external blocks. */
  async deleteFeed(
    siteId: number,
    feedId: number,
    actor: Actor | null,
  ): Promise<IcalFeedDeleted> {
    await this.assertManageable(siteId);
    const feed = await this.findFeed(siteId, feedId);
    const removed = await this.feedRepository.manager.transaction(
      async manager => {
        const result = await manager
          .getRepository(BlocksEntity)
          .softDelete({ ical_feed_id: feedId, type: "external" });
        await manager.getRepository(IcalFeedEntity).delete(feedId);
        return result.affected ?? 0;
      },
    );
    await this.audit(
      SITE_AUDIT_ACTION.ICAL_FEED_DELETED,
      actor,
      siteId,
      auditableFeed(feed),
      {},
      { room_id: feed.room_id, feed_id: feedId, blocks_removed: removed },
      true,
    );
    return { id: feedId, deleted: true, blocks_removed: removed };
  }

  /** "Sincronizar ahora": at most once per minute per feed. */
  async syncNow(
    siteId: number,
    feedId: number,
    now: Date = new Date(),
  ): Promise<IcalFeedWithSync> {
    await this.assertManageable(siteId);
    const feed = await this.findFeed(siteId, feedId);
    if (feed.last_synced_at) {
      const elapsed = now.getTime() - new Date(feed.last_synced_at).getTime();
      if (elapsed >= 0 && elapsed < ICAL_LIMITS.MANUAL_SYNC_MIN_INTERVAL_MS) {
        const retryAfter = Math.ceil(
          (ICAL_LIMITS.MANUAL_SYNC_MIN_INTERVAL_MS - elapsed) / 1000,
        );
        throw new HttpException(
          {
            code: ICAL_ERROR_CODE.SYNC_TOO_SOON,
            message: `Espera ${retryAfter} s antes de volver a sincronizar.`,
            retry_after_seconds: retryAfter,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
    const sync = await this.syncService.syncFeed(feed, { now });
    return { feed: toFeedView(await this.reload(feed)), sync };
  }

  /** New export token: the previous URL stops working (404). */
  async rotateExportToken(
    siteId: number,
    roomId: number,
    actor: Actor | null,
  ): Promise<IcalExportLink> {
    await this.assertManageable(siteId);
    await this.findRoom(siteId, roomId);
    const token = newExportToken();
    await this.roomRepository.update(
      { id: roomId, site_id: siteId },
      { ical_export_token: token },
    );
    await this.audit(
      SITE_AUDIT_ACTION.ICAL_EXPORT_ROTATED,
      actor,
      siteId,
      {},
      {},
      { room_id: roomId },
      true,
    );
    return exportLink(roomId, token);
  }

  /** 404 unknown site, 409 provider_managed for provider profiles. */
  async assertManageable(siteId: number): Promise<void> {
    const site = await this.notifier.loadSite(siteId);
    if (!site) {
      throw new NotFoundException("Alojamiento no encontrado.");
    }
    if (isProviderMode(site.profile_mode)) {
      throw new ConflictException({
        code: PROVIDER_MANAGED_CODE,
        message: PROVIDER_MANAGED_MESSAGE,
      });
    }
  }

  private async findRoom(siteId: number, roomId: number): Promise<RoomEntity> {
    const room = await this.roomRepository.findOne({
      where: { id: roomId, site_id: siteId },
    });
    if (!room) {
      throw new NotFoundException("Habitación no encontrada.");
    }
    if (room.provider_room_id) {
      throw new ConflictException({
        code: PROVIDER_MANAGED_CODE,
        message: PROVIDER_MANAGED_MESSAGE,
      });
    }
    return room;
  }

  private async findFeed(
    siteId: number,
    feedId: number,
  ): Promise<IcalFeedEntity> {
    const feed = await this.feedRepository.findOne({
      where: { id: feedId, site_id: siteId },
    });
    if (!feed) {
      throw new NotFoundException("Calendario no encontrado.");
    }
    return feed;
  }

  private async reload(feed: IcalFeedEntity): Promise<IcalFeedEntity> {
    return (
      (await this.feedRepository.findOne({ where: { id: feed.id } })) ?? feed
    );
  }

  /** Lazily creates the export token (only when the room has none). */
  private async ensureExportToken(roomId: number): Promise<string> {
    await this.roomRepository.update(
      { id: roomId, ical_export_token: IsNull() },
      { ical_export_token: newExportToken() },
    );
    const row = await this.roomRepository
      .createQueryBuilder("r")
      .addSelect("r.ical_export_token")
      .where("r.id = :roomId", { roomId })
      .getOne();
    if (!row?.ical_export_token) {
      throw new NotFoundException("Habitación no encontrada.");
    }
    return row.ical_export_token;
  }

  private async audit(
    action: SiteAuditAction,
    actor: Actor | null,
    siteId: number,
    before: unknown,
    after: unknown,
    metadata: Record<string, unknown>,
    always = false,
  ): Promise<void> {
    if (!actor) {
      return;
    }
    await this.siteAudit.record({
      siteId,
      action,
      actor,
      source: SITE_AUDIT_SOURCE.PANEL,
      before,
      after,
      metadata,
      always,
    });
  }
}
