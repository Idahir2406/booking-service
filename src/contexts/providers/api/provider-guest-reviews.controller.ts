import {
  Controller,
  Get,
  NotFoundException,
  Param,
  ParseIntPipe,
  UseGuards,
} from "@nestjs/common";

import { InternalApiKeyGuard } from "../../shared/guards/internal-api-key.guard";
import {
  ProviderGuestReviewsService,
  type ProviderGuestReviewsView,
} from "../services/provider-guest-reviews.service";

/**
 * Live guest reviews of a provider site, called by
 * web/php/provider_reviews_api.php with X-Internal-Key. Read-only, nothing
 * stored. Non-provider sites answer 404.
 */
@Controller({
  path: "provider-reviews",
  version: "1",
})
@UseGuards(InternalApiKeyGuard)
export class ProviderGuestReviewsController {
  constructor(private readonly service: ProviderGuestReviewsService) {}

  @Get("sites/:siteId")
  async forSite(@Param("siteId", ParseIntPipe) siteId: number) {
    const view = await this.service.forSite(siteId);
    if (!view) {
      throw new NotFoundException("site_not_provider");
    }
    return toResponse(view);
  }
}

function toResponse(view: ProviderGuestReviewsView) {
  return {
    source: view.source,
    total: view.items.length,
    items: view.items.map(item => ({
      average_score: item.averageScore,
      name: item.name,
      country: item.country,
      traveler_type: item.travelerType,
      date: item.date,
      headline: item.headline,
      language: item.language,
      pros: item.pros,
      cons: item.cons,
      source: item.source,
    })),
  };
}
