import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository } from "typeorm";

import { REVIEW_STATUS } from "../domain/review.constants";
import { SiteReviewEntity } from "../entities/site-review.entity";
import { SiteReviewStatsEntity } from "../entities/site-review-stats.entity";
import { computeReviewStats } from "../utils/review-rules.util";

/**
 * site_review_stats maintenance. Recomputed from the published reviews of
 * ONE site on every create / hide / unhide (idempotent, self-healing; a site
 * has few reviews). Reads are one primary-key row per site.
 */
@Injectable()
export class ReviewStatsService {
  constructor(
    @InjectRepository(SiteReviewEntity)
    private readonly reviewRepository: Repository<SiteReviewEntity>,
    @InjectRepository(SiteReviewStatsEntity)
    private readonly statsRepository: Repository<SiteReviewStatsEntity>,
  ) {}

  async recompute(siteId: number): Promise<SiteReviewStatsEntity> {
    const published = await this.reviewRepository.find({
      where: { site_id: siteId, status: REVIEW_STATUS.PUBLISHED },
      select: {
        id: true,
        created_at: true,
        rating_overall: true,
        rating_dog_treatment: true,
        rating_dog_facilities: true,
        rating_cleanliness: true,
        rating_location: true,
        rating_value: true,
      },
    });
    const values = computeReviewStats(published);
    const lastReviewAt = published.reduce<Date | null>((latest, row) => {
      const created = new Date(row.created_at);
      return latest === null || created > latest ? created : latest;
    }, null);
    const existing = await this.statsRepository.findOne({
      where: { site_id: siteId },
    });
    const row = this.statsRepository.create({
      ...existing,
      site_id: siteId,
      ...values,
      last_review_at: lastReviewAt,
    });
    return this.statsRepository.save(row);
  }

  get(siteId: number): Promise<SiteReviewStatsEntity | null> {
    return this.statsRepository.findOne({ where: { site_id: siteId } });
  }

  async many(siteIds: readonly number[]): Promise<SiteReviewStatsEntity[]> {
    if (siteIds.length === 0) {
      return [];
    }
    return this.statsRepository.find({
      where: { site_id: In([...siteIds]) },
    });
  }
}
