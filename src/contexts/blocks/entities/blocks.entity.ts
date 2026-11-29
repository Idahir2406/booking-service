import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";

@Entity("blocks")
@Index("idx_blocks_site_room_dates", [
  "site_id",
  "room_id",
  "start_date",
  "end_date",
])
@Index("idx_blocks_ical_feed_uid", ["ical_feed_id", "external_uid"])
export class BlocksEntity {
  @PrimaryGeneratedColumn({ type: "int" })
  id!: number;

  @Column({ type: "int" })
  site_id!: number;

  @Column({ type: "int" })
  room_id!: number;

  @Column({ type: "date" })
  start_date!: string;

  @Column({ type: "date" })
  end_date!: string;

  /** `external`: imported from a host iCal feed (reference_id = feed id). */
  @Column({ type: "enum", enum: ["maintenance", "manual_block", "external"] })
  type!: "maintenance" | "manual_block" | "external";

  @Column({ type: "int" })
  reference_id!: number;

  /** iCal feed that created this block (type external only). */
  @Column({ type: "int", nullable: true })
  ical_feed_id?: number | null;

  /** VEVENT UID of the external event (type external only). */
  @Column({ type: "varchar", length: 255, nullable: true })
  external_uid?: string | null;

  /** VEVENT SUMMARY of the external event (internal only, never exported). */
  @Column({ type: "varchar", length: 255, nullable: true })
  summary?: string | null;

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at!: Date;

  @DeleteDateColumn()
  deleted_at!: Date;
}
