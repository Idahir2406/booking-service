import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from "typeorm";

/**
 * Imported event overlapping a v4p reservation. The reservation is never
 * touched; the row only makes the host/admin email go out once.
 */
@Entity("ical_conflicts")
@Index(
  "uq_ical_conflicts_feed_uid_reservation",
  ["feed_id", "external_uid", "reservation_id"],
  { unique: true },
)
export class IcalConflictEntity {
  @PrimaryGeneratedColumn({ type: "int" })
  id!: number;

  @Column({ type: "int" })
  feed_id!: number;

  @Column({ type: "varchar", length: 255 })
  external_uid!: string;

  @Column({ type: "int" })
  reservation_id!: number;

  @Column({ type: "datetime", nullable: true })
  notified_at!: Date | null;

  @CreateDateColumn()
  created_at!: Date;
}
