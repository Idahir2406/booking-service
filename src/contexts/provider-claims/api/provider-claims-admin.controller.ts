import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from "@nestjs/common";

import {
  InvalidAdminActorError,
  parseAdminActorHeaders,
} from "../../reservations/utils/incident-admin.util";
import { InternalApiKeyGuard } from "../../shared/guards/internal-api-key.guard";
import {
  type ClaimActorRef,
  ProviderInvitationsService,
} from "../services/provider-invitations.service";

function actorFrom(headers: Record<string, unknown>): ClaimActorRef | null {
  try {
    const actor = parseAdminActorHeaders(headers);
    return actor ? { name: actor.name } : null;
  } catch (error) {
    if (error instanceof InvalidAdminActorError) {
      throw new BadRequestException(error.message);
    }
    throw error;
  }
}

/**
 * Hotel invitation + review of imported provider profiles (plan
 * provider-host-claim). Same prefix and caller as ProviderAdminController:
 * web/admino/php/admOps_api.php (X-Internal-Key + optional x-actor-*).
 */
@Controller({
  path: "admin/providers/nuitee",
  version: "1",
})
@UseGuards(InternalApiKeyGuard)
export class ProviderClaimsAdminController {
  constructor(private readonly invitations: ProviderInvitationsService) {}

  @Post("sites/:siteId/invitation")
  @HttpCode(200)
  invite(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() body: unknown,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.invitations.invite(siteId, body, actorFrom(headers));
  }

  @Post("sites/:siteId/invitation/resend")
  @HttpCode(200)
  resend(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() body: unknown,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.invitations.resend(siteId, body, actorFrom(headers));
  }

  @Post("sites/:siteId/invitation/revoke")
  @HttpCode(200)
  revoke(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.invitations.revoke(siteId, actorFrom(headers));
  }

  @Post("sites/:siteId/review/approve")
  @HttpCode(200)
  approve(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.invitations.approve(siteId, actorFrom(headers));
  }

  @Post("sites/:siteId/review/reject")
  @HttpCode(200)
  reject(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() body: unknown,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.invitations.reject(siteId, body, actorFrom(headers));
  }
}
