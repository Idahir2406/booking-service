import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";

import {
  INVITATION_STATUS,
  type InvitationStatus,
} from "../domain/provider-claim";

/**
 * Single-use activation link sent to the hotel behind an imported provider
 * profile (plan provider-host-claim). Only sha256(token) is stored.
 */
@Entity("provider_host_invitations")
@Index("idx_provider_host_invitations_site", ["site_id", "status"])
@Index("idx_provider_host_invitations_status", ["status", "expires_at"])
export class ProviderHostInvitationEntity {
  @PrimaryGeneratedColumn({ type: "int" })
  id!: number;

  /** v4p_jsites1.id */
  @Column({ type: "int" })
  site_id!: number;

  @Column({ type: "varchar", length: 255 })
  email!: string;

  @Index("uq_provider_host_invitations_token", { unique: true })
  @Column({ type: "char", length: 64 })
  token_hash!: string;

  @Column({
    type: "enum",
    enum: Object.values(INVITATION_STATUS),
    default: INVITATION_STATUS.INVITED,
  })
  status!: InvitationStatus;

  @Column({ type: "datetime" })
  expires_at!: Date;

  @Column({ type: "datetime", nullable: true })
  used_at!: Date | null;

  /** v4p_juser_profiles.id of the host that claimed the profile. */
  @Column({ type: "int", nullable: true })
  claimed_user_id!: number | null;

  @Column({ type: "int", default: 0 })
  reminders_sent!: number;

  @Column({ type: "datetime", nullable: true })
  last_sent_at!: Date | null;

  @Column({ type: "datetime", nullable: true })
  submitted_at!: Date | null;

  @Column({ type: "datetime", nullable: true })
  reviewed_at!: Date | null;

  @Column({ type: "text", nullable: true })
  reject_reason!: string | null;

  @Column({ type: "varchar", length: 120, nullable: true })
  invited_by!: string | null;

  @CreateDateColumn({ type: "datetime", precision: 6 })
  created_at!: Date;

  @UpdateDateColumn({ type: "datetime", precision: 6 })
  updated_at!: Date;
}
