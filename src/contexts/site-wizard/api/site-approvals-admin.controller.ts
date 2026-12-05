import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";

import {
  InvalidAdminActorError,
  parseAdminActorHeaders,
} from "@/contexts/reservations/utils/incident-admin.util";
import { InternalApiKeyGuard } from "@/contexts/shared/guards/internal-api-key.guard";

import {
  type ReviewActorRef,
  SiteApprovalsService,
} from "../services/site-approvals.service";

function actorFrom(headers: Record<string, unknown>): ReviewActorRef | null {
  try {
    const actor = parseAdminActorHeaders(headers);
    return actor?.name ? { name: actor.name } : null;
  } catch (error) {
    if (error instanceof InvalidAdminActorError) {
      throw new BadRequestException(error.message);
    }
    throw error;
  }
}

/**
 * Unified admin review queue (admino > REVISIÓN DE ALOJAMIENTOS). Caller:
 * web/admino/php/admOps_api.php (X-Internal-Key + optional x-actor-name).
 * Approve / reject here only apply to own-host (booking) listings; provider
 * hotels keep admin/providers/nuitee/sites/:siteId/review/*.
 */
@Controller({
  path: "admin/site-reviews",
  version: "1",
})
@UseGuards(InternalApiKeyGuard)
export class SiteApprovalsAdminController {
  constructor(private readonly approvals: SiteApprovalsService) {}

  /** ?status=pending|rejected|approved|all (default pending), ?site_id= */
  @Get()
  queue(@Query() query: Record<string, unknown>) {
    return this.approvals.queue(query);
  }

  @Get(":siteId")
  detail(@Param("siteId", ParseIntPipe) siteId: number) {
    return this.approvals.detail(siteId);
  }

  @Post(":siteId/approve")
  @HttpCode(200)
  approve(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.approvals.approve(siteId, actorFrom(headers));
  }

  @Post(":siteId/reject")
  @HttpCode(200)
  reject(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() body: unknown,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.approvals.reject(siteId, body, actorFrom(headers));
  }
}
