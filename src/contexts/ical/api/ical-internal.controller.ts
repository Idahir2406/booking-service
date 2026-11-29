import type { Actor } from "../../payments/domain/audit-actor";

import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  UseGuards,
} from "@nestjs/common";

import { InternalApiKeyGuard } from "../../shared/guards/internal-api-key.guard";
import { siteActorFromHeaders } from "../../site-history/utils/site-audit-input.util";
import { CreateIcalFeedDto, UpdateIcalFeedDto } from "../dto/ical-feed.dto";
import {
  type IcalExportLink,
  type IcalFeedDeleted,
  IcalFeedsService,
  type IcalFeedView,
  type IcalFeedWithSync,
  type IcalRoomView,
} from "../services/ical-feeds.service";

/** Host panel (admino x-actor-* headers -> admin) or null when invalid. */
function actorOf(
  headers: Record<string, unknown>,
  siteId: number,
): Actor | null {
  try {
    return siteActorFromHeaders(headers, siteId);
  } catch {
    return null;
  }
}

/**
 * "Calendario" tab of the host profile (internal, X-Internal-Key): reached
 * via web/php/booking_host_api.php with the site from the PHP session.
 */
@Controller({
  path: "ical/sites/:siteId",
  version: "1",
})
@UseGuards(InternalApiKeyGuard)
export class IcalInternalController {
  constructor(private readonly feedsService: IcalFeedsService) {}

  @Get("rooms")
  listRooms(
    @Param("siteId", ParseIntPipe) siteId: number,
  ): Promise<IcalRoomView[]> {
    return this.feedsService.listRooms(siteId);
  }

  @Post("rooms/:roomId/feeds")
  addFeed(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Param("roomId", ParseIntPipe) roomId: number,
    @Body() dto: CreateIcalFeedDto,
    @Headers() headers: Record<string, unknown>,
  ): Promise<IcalFeedWithSync> {
    return this.feedsService.addFeed(
      siteId,
      roomId,
      { url: dto.url, source: dto.source, label: dto.label ?? null },
      actorOf(headers, siteId),
    );
  }

  @Patch("feeds/:feedId")
  updateFeed(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Param("feedId", ParseIntPipe) feedId: number,
    @Body() dto: UpdateIcalFeedDto,
    @Headers() headers: Record<string, unknown>,
  ): Promise<IcalFeedView> {
    return this.feedsService.updateFeed(
      siteId,
      feedId,
      { label: dto.label, status: dto.status },
      actorOf(headers, siteId),
    );
  }

  @Delete("feeds/:feedId")
  deleteFeed(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Param("feedId", ParseIntPipe) feedId: number,
    @Headers() headers: Record<string, unknown>,
  ): Promise<IcalFeedDeleted> {
    return this.feedsService.deleteFeed(
      siteId,
      feedId,
      actorOf(headers, siteId),
    );
  }

  @Post("feeds/:feedId/sync")
  @HttpCode(HttpStatus.OK)
  syncFeed(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Param("feedId", ParseIntPipe) feedId: number,
  ): Promise<IcalFeedWithSync> {
    return this.feedsService.syncNow(siteId, feedId);
  }

  @Post("rooms/:roomId/export-token/rotate")
  @HttpCode(HttpStatus.OK)
  rotateExportToken(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Param("roomId", ParseIntPipe) roomId: number,
    @Headers() headers: Record<string, unknown>,
  ): Promise<IcalExportLink> {
    return this.feedsService.rotateExportToken(
      siteId,
      roomId,
      actorOf(headers, siteId),
    );
  }
}
