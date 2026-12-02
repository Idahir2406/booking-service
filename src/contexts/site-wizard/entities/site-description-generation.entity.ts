import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from "typeorm";

export const DESCRIPTION_GENERATION_STATUS = {
  /** Counted by the limits while Claude answers (concurrent clicks). */
  PENDING: "pending",
  OK: "ok",
  FAILED: "failed",
} as const;

export type DescriptionGenerationStatus =
  (typeof DESCRIPTION_GENERATION_STATUS)[keyof typeof DESCRIPTION_GENERATION_STATUS];

/**
 * One Claude description generation attempt (wizard step 5). Rate limit
 * source (per site, per hour/day) and cost audit. No FK to v4p_jsites1 (the
 * legacy table is owned by PHP).
 */
@Entity("site_description_generations")
@Index("idx_site_description_generations_site_created", [
  "site_id",
  "created_at",
])
export class SiteDescriptionGenerationEntity {
  @PrimaryGeneratedColumn({ type: "int" })
  id!: number;

  @Column({ type: "int" })
  site_id!: number;

  @Column({ type: "int", nullable: true })
  user_id!: number | null;

  @Column({ type: "varchar", length: 16 })
  status!: DescriptionGenerationStatus;

  @Column({ type: "varchar", length: 64 })
  model!: string;

  @Column({ type: "varchar", length: 64, nullable: true })
  error!: string | null;

  @CreateDateColumn({ type: "datetime", precision: 3 })
  created_at!: Date;
}
