import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from "typeorm";

/**
 * Review emails sent for a reservation (invitation once, reminder once).
 * Written by ReviewCronsService only.
 */
@Entity("review_requests")
@Index("idx_review_requests_site", ["site_id"])
export class ReviewRequestEntity {
  @PrimaryColumn({ type: "int" })
  reservation_id!: number;

  @Column({ type: "int" })
  site_id!: number;

  @Column({ type: "int" })
  user_id!: number;

  @Column({ type: "datetime", nullable: true })
  invited_at?: Date | null;

  @Column({ type: "datetime", nullable: true })
  reminded_at?: Date | null;

  @CreateDateColumn()
  created_at!: Date;
}
