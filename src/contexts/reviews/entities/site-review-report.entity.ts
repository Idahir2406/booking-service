import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from "typeorm";

import {
  REVIEW_REPORT_REASONS,
  REVIEW_REPORT_STATUS,
  type ReviewReporter,
  type ReviewReportReason,
  type ReviewReportStatus,
} from "../domain/review.constants";

/** "Denunciar": host of the site or any logged-in user flags a review for V4P. */
@Entity("site_review_reports")
@Index("idx_site_review_reports_review", ["review_id", "status"])
export class SiteReviewReportEntity {
  @PrimaryGeneratedColumn({ type: "int" })
  id!: number;

  @Column({ type: "int" })
  review_id!: number;

  @Column({ type: "enum", enum: ["host", "user"] })
  reporter_type!: ReviewReporter;

  /** Host report: site of the PHP session. */
  @Column({ type: "int", nullable: true })
  reporter_site_id?: number | null;

  /** Logged-in user (host user or traveler). */
  @Column({ type: "int", nullable: true })
  reporter_user_id?: number | null;

  @Column({ type: "enum", enum: REVIEW_REPORT_REASONS })
  reason!: ReviewReportReason;

  @Column({ type: "text", nullable: true })
  detail?: string | null;

  @Column({
    type: "enum",
    enum: ["open", "actioned", "dismissed"],
    default: REVIEW_REPORT_STATUS.OPEN,
  })
  status!: ReviewReportStatus;

  @Column({ type: "datetime", nullable: true })
  resolved_at?: Date | null;

  @Column({ type: "varchar", length: 120, nullable: true })
  resolved_by?: string | null;

  @CreateDateColumn()
  created_at!: Date;
}
