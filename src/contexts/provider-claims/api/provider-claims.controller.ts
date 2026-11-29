import {
  Body,
  Controller,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from "@nestjs/common";

import { InternalApiKeyGuard } from "../../shared/guards/internal-api-key.guard";
import { ProviderClaimsService } from "../services/provider-claims.service";

/**
 * Hotel side of the claim (plan provider-host-claim). Only caller: the PHP
 * web (usactivate_api.php / host wizard) with X-Internal-Key. The raw token
 * travels in the body, never in the URL.
 */
@Controller({
  path: "provider-claims",
  version: "1",
})
@UseGuards(InternalApiKeyGuard)
export class ProviderClaimsController {
  constructor(private readonly claims: ProviderClaimsService) {}

  @Post("verify")
  @HttpCode(200)
  verify(@Body() body: unknown) {
    return this.claims.verify(body);
  }

  @Post("claim")
  @HttpCode(200)
  claim(@Body() body: unknown) {
    return this.claims.claim(body);
  }

  @Post("request-new")
  @HttpCode(200)
  requestNew(@Body() body: unknown) {
    return this.claims.requestNew(body);
  }

  @Post("sites/:siteId/submit")
  @HttpCode(200)
  submit(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() body: unknown,
  ) {
    return this.claims.submit(siteId, body);
  }

  @Post("sites/:siteId/notify-content-change")
  @HttpCode(200)
  notifyContentChange(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() body: unknown,
  ) {
    return this.claims.notifyContentChange(siteId, body);
  }
}
