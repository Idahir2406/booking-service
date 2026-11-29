import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";

import {
  REVIEW_STATUS,
  REVIEW_STATUSES,
  type ReviewModerationAction,
  type ReviewStatus,
} from "../domain/review.constants";

/** One V4P moderation step (append-only audit inside the review row). */
export interface ReviewModerationLogEntry {
  action: ReviewModerationAction;
  at: string;
  by: string | null;
  note: string | null;
}

/**
 * One review per reservation (uq_site_reviews_reservation). Author name and
 * dog summary are frozen at creation (first name + initial only, never the
 * email / phone). Public read: (site_id, status, id) index.
 */
@Entity("site_reviews")
@Index("uq_site_reviews_reservation", ["reservation_id"], { unique: true })
@Index("idx_site_reviews_site_status", ["site_id", "status", "id"])
@Index("idx_site_reviews_user", ["user_id"])
@Index("idx_site_reviews_reports", ["reports_open", "last_reported_at"])
export class SiteReviewEntity {
  @PrimaryGeneratedColumn({ type: "int" })
  id!: number;

  @Column({ type: "int" })
  reservation_id!: number;

  @Column({ type: "int" })
  site_id!: number;

  /** Traveler (reservation.user_id). */
  @Column({ type: "int" })
  user_id!: number;

  /** reservation.source at creation (internal / nuitee...). */
  @Column({ type: "varchar", length: 16 })
  source!: string;

  @Column({ type: "date" })
  checkin!: string;

  @Column({ type: "date" })
  checkout!: string;

  @Column({ type: "tinyint" })
  rating_overall!: number;

  @Column({ type: "tinyint" })
  rating_dog_treatment!: number;

  @Column({ type: "tinyint" })
  rating_dog_facilities!: number;

  @Column({ type: "tinyint" })
  rating_cleanliness!: number;

  @Column({ type: "tinyint" })
  rating_location!: number;

  @Column({ type: "tinyint" })
  rating_value!: number;

  @Column({ type: "varchar", length: 120, nullable: true })
  title?: string | null;

  @Column({ type: "text" })
  body!: string;

  /** "María G." (frozen). */
  @Column({ type: "varchar", length: 80 })
  author_display!: string;

  /** "Viajó con 1 perro mediano" (frozen from the reservation snapshot). */
  @Column({ type: "varchar", length: 160, nullable: true })
  dog_summary?: string | null;

  @Column({
    type: "enum",
    enum: REVIEW_STATUSES,
    default: REVIEW_STATUS.PUBLISHED,
  })
  status!: ReviewStatus;

  @Column({ type: "text", nullable: true })
  host_reply?: string | null;

  @Column({ type: "datetime", nullable: true })
  host_replied_at?: Date | null;

  /** V4P hid the reply (abusive); the host cannot reply again. */
  @Column({ type: "tinyint", default: 0 })
  host_reply_hidden!: number;

  /** Reports still waiting for V4P (status open). */
  @Column({ type: "int", default: 0 })
  reports_open!: number;

  @Column({ type: "datetime", nullable: true })
  last_reported_at?: Date | null;

  @Column({ type: "datetime", nullable: true })
  hidden_at?: Date | null;

  @Column({ type: "varchar", length: 120, nullable: true })
  hidden_by?: string | null;

  @Column({ type: "text", nullable: true })
  hidden_note?: string | null;

  @Column({ type: "json", nullable: true })
  moderation_log?: ReviewModerationLogEntry[] | null;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at!: Date;
}
