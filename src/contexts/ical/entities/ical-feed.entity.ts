import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";

import {
  ICAL_FEED_SOURCES,
  ICAL_FEED_STATUSES,
  type IcalFeedSource,
  type IcalFeedStatus,
} from "../domain/ical.constants";

/** External calendar imported into one room (plan iCal, "importación"). */
@Entity("ical_feeds")
@Index("idx_ical_feeds_site_room", ["site_id", "room_id"])
@Index("idx_ical_feeds_status_synced", ["status", "last_synced_at"])
export class IcalFeedEntity {
  @PrimaryGeneratedColumn({ type: "int" })
  id!: number;

  @Column({ type: "int" })
  site_id!: number;

  @Column({ type: "int" })
  room_id!: number;

  @Column({ type: "varchar", length: 100, nullable: true })
  label!: string | null;

  @Column({ type: "enum", enum: ICAL_FEED_SOURCES, default: "other" })
  source!: IcalFeedSource;

  /** Carries the channel token: never returned in full, never logged. */
  @Column({ type: "varchar", length: 2048 })
  url!: string;

  @Column({ type: "enum", enum: ICAL_FEED_STATUSES, default: "active" })
  status!: IcalFeedStatus;

  @Column({ type: "datetime", nullable: true })
  last_synced_at!: Date | null;

  @Column({ type: "datetime", nullable: true })
  last_success_at!: Date | null;

  @Column({ type: "varchar", length: 500, nullable: true })
  last_error!: string | null;

  @Column({ type: "int", default: 0 })
  consecutive_failures!: number;

  @Column({ type: "varchar", length: 255, nullable: true })
  etag!: string | null;

  @Column({ type: "varchar", length: 64, nullable: true })
  last_modified!: string | null;

  @Column({ type: "int", default: 0 })
  events_count!: number;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at!: Date;
}
