import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from "typeorm";

import {
  INCIDENT_AUTHORS,
  type IncidentAuthor,
} from "../utils/reservation-incident.util";

/** F-PV7a: incident chat (traveler, V4P and, since 2026-11-27, the host). */
@Entity("reservation_incident_messages")
@Index("idx_incident_messages_incident", ["incident_id"])
export class ReservationIncidentMessageEntity {
  @PrimaryGeneratedColumn({ type: "int" })
  id!: number;

  @Column({ type: "int" })
  incident_id!: number;

  @Column({ type: "enum", enum: INCIDENT_AUTHORS })
  author_type!: IncidentAuthor;

  @Column({ type: "text" })
  body!: string;

  /**
   * Audience (2026-11-27). traveler/admin messages default to both sides;
   * host messages are written with visible_to_traveler = false until V4P
   * relays them ("Mostrar al viajero").
   */
  @Column({ type: "boolean", default: true })
  visible_to_traveler!: boolean;

  @Column({ type: "boolean", default: true })
  visible_to_host!: boolean;

  @CreateDateColumn({ type: "datetime", precision: 6 })
  created_at!: Date;
}
