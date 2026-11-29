import { Column, Entity, PrimaryColumn, UpdateDateColumn } from "typeorm";

import { decimalTransformer } from "../../payments/entities/decimal.transformer";

const avgColumn = {
  type: "decimal" as const,
  precision: 3,
  scale: 2,
  nullable: true,
  transformer: decimalTransformer,
};

/**
 * Aggregate of the PUBLISHED reviews of a site, maintained on create / hide /
 * unhide (ReviewStatsService.recompute). The listing page reads ONE row by
 * primary key (never aggregates per view: Nov 2026 per-visit DB outage).
 */
@Entity("site_review_stats")
export class SiteReviewStatsEntity {
  @PrimaryColumn({ type: "int" })
  site_id!: number;

  @Column({ type: "int", default: 0 })
  review_count!: number;

  @Column(avgColumn)
  avg_overall?: number | null;

  @Column(avgColumn)
  avg_dog_treatment?: number | null;

  @Column(avgColumn)
  avg_dog_facilities?: number | null;

  @Column(avgColumn)
  avg_cleanliness?: number | null;

  @Column(avgColumn)
  avg_location?: number | null;

  @Column(avgColumn)
  avg_value?: number | null;

  @Column({ type: "datetime", nullable: true })
  last_review_at?: Date | null;

  @UpdateDateColumn()
  updated_at!: Date;
}
