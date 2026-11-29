import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";

import {
  InvalidAdminActorError,
  parseAdminActorHeaders,
} from "../../reservations/utils/incident-admin.util";
import { InternalApiKeyGuard } from "../../shared/guards/internal-api-key.guard";
import { REVIEW_ERROR, REVIEW_LIMITS } from "../domain/review.constants";
import {
  AdminReviewListQueryDto,
  CreateReviewDto,
  HostReviewListQueryDto,
  ModerateReviewDto,
  ReplyReviewDto,
  ReplyVisibilityDto,
  ReportReviewDto,
  ReviewPageQueryDto,
  ReviewSummariesQueryDto,
  UserReportReviewDto,
} from "../dto/review.dto";
import {
  type ModerationActor,
  ReviewsAdminService,
} from "../services/reviews-admin.service";
import { ReviewsService } from "../services/reviews.service";

/**
 * Traveler side (2026-11-27). Reached through web/php/booking_traveler_api.php,
 * which puts user_id from $_SESSION (never from the browser).
 */
@Controller({ path: "traveler", version: "1" })
@UseGuards(InternalApiKeyGuard)
export class TravelerReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  /** Stays reviewable today (window open, deadline + days_left). */
  @Get(":user_id/reviews/pending")
  pending(@Param("user_id", ParseIntPipe) userId: number) {
    return this.reviews.listPendingForTraveler(userId);
  }

  /** "Mis reseñas" (published and hidden, with the host reply). */
  @Get(":user_id/reviews")
  mine(@Param("user_id", ParseIntPipe) userId: number) {
    return this.reviews.listForTraveler(userId);
  }

  @Post(":user_id/reservations/:id/review")
  create(
    @Param("user_id", ParseIntPipe) userId: number,
    @Param("id", ParseIntPipe) reservationId: number,
    @Body() dto: CreateReviewDto,
  ) {
    return this.reviews.createForTraveler(userId, reservationId, dto);
  }
}

/**
 * Host "Reseñas" tab. Reached through web/php/booking_host_api.php: site_id
 * from the PHP session, booking and provider profiles (legacy → 403 there).
 * Ownership: review.site_id === site_id (403).
 */
@Controller({ path: "hosts", version: "1" })
@UseGuards(InternalApiKeyGuard)
export class HostReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Get("sites/:site_id/reviews")
  list(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Query() query: HostReviewListQueryDto,
  ) {
    return this.reviews.listForHost(
      siteId,
      query.filter,
      query.limit,
      query.offset,
    );
  }

  /** One public reply per review, not editable. */
  @Post("sites/:site_id/reviews/:review_id/reply")
  reply(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Param("review_id", ParseIntPipe) reviewId: number,
    @Body() dto: ReplyReviewDto,
  ) {
    return this.reviews.replyAsHost(siteId, reviewId, dto.body);
  }

  @Post("sites/:site_id/reviews/:review_id/report")
  report(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Param("review_id", ParseIntPipe) reviewId: number,
    @Body() dto: ReportReviewDto,
  ) {
    return this.reviews.reportAsHost(siteId, reviewId, dto.reason, dto.detail);
  }
}

function parseSiteIds(raw: string): number[] {
  const ids = [
    ...new Set(
      raw
        .split(",")
        .map(Number)
        .filter(id => Number.isInteger(id) && id > 0),
    ),
  ];
  if (ids.length === 0 || ids.length > REVIEW_LIMITS.SUMMARIES_MAX_SITES) {
    throw new BadRequestException(REVIEW_ERROR.INVALID_SITE_IDS);
  }
  return ids;
}

/**
 * Public read side, internal key only: called by the PHP listing page /
 * web/php/booking_reviews_api.php. Published reviews only.
 */
@Controller({ path: "reviews", version: "1" })
@UseGuards(InternalApiKeyGuard)
export class PublicReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  /** One primary-key read of site_review_stats. */
  @Get("sites/:site_id/summary")
  summary(@Param("site_id", ParseIntPipe) siteId: number) {
    return this.reviews.summary(siteId);
  }

  /** Search cards: summaries of up to 60 sites (sites without reviews omitted). */
  @Get("summaries")
  summaries(@Query() query: ReviewSummariesQueryDto) {
    return this.reviews.summaries(parseSiteIds(query.site_ids));
  }

  @Get("sites/:site_id")
  list(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Query() query: ReviewPageQueryDto,
  ) {
    return this.reviews.listPublic(siteId, query.limit, query.offset);
  }

  /** "Denunciar" by a logged-in user (PHP puts user_id from the session). */
  @Post(":review_id/reports")
  @HttpCode(HttpStatus.OK)
  report(
    @Param("review_id", ParseIntPipe) reviewId: number,
    @Body() dto: UserReportReviewDto,
  ) {
    return this.reviews.reportAsUser(
      dto.user_id,
      reviewId,
      dto.reason,
      dto.detail,
    );
  }
}

function actorFrom(headers: Record<string, unknown>): ModerationActor | null {
  try {
    const actor = parseAdminActorHeaders(headers);
    return actor ? { name: actor.name ?? (actor.id ? `#${actor.id}` : null) } : null;
  } catch (error) {
    if (error instanceof InvalidAdminActorError) {
      throw new BadRequestException(error.message);
    }
    throw error;
  }
}

/**
 * admino (web/admino/php/admOps_api.php): list (reported first), detail,
 * hide / unhide, dismiss reports, host reply visibility. Optional
 * x-actor-id / x-actor-name headers on mutations.
 */
@Controller({ path: "admin/reviews", version: "1" })
@UseGuards(InternalApiKeyGuard)
export class ReviewsAdminController {
  constructor(private readonly admin: ReviewsAdminService) {}

  @Get()
  list(@Query() query: AdminReviewListQueryDto) {
    return this.admin.list(query);
  }

  @Get(":review_id")
  detail(@Param("review_id", ParseIntPipe) reviewId: number) {
    return this.admin.detail(reviewId);
  }

  @Post(":review_id/hide")
  @HttpCode(HttpStatus.OK)
  hide(
    @Param("review_id", ParseIntPipe) reviewId: number,
    @Body() dto: ModerateReviewDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.admin.hide(reviewId, dto.note, actorFrom(headers));
  }

  @Post(":review_id/unhide")
  @HttpCode(HttpStatus.OK)
  unhide(
    @Param("review_id", ParseIntPipe) reviewId: number,
    @Body() dto: ModerateReviewDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.admin.unhide(reviewId, dto.note, actorFrom(headers));
  }

  @Post(":review_id/reports/dismiss")
  @HttpCode(HttpStatus.OK)
  dismiss(
    @Param("review_id", ParseIntPipe) reviewId: number,
    @Body() dto: ModerateReviewDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.admin.dismissReports(reviewId, dto.note, actorFrom(headers));
  }

  @Post(":review_id/reply-visibility")
  @HttpCode(HttpStatus.OK)
  replyVisibility(
    @Param("review_id", ParseIntPipe) reviewId: number,
    @Body() dto: ReplyVisibilityDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.admin.setReplyVisibility(
      reviewId,
      dto.visibility,
      dto.note,
      actorFrom(headers),
    );
  }
}
