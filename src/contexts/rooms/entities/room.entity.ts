import type { SiteUnitEntity } from "@/contexts/site-unit/entities/site-unit.entity";

import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";

import { RoomBoardOptionEntity } from "./room-board-option.entity";
import { RoomExtraEntity } from "./room-extra.entity";

/** Provider room content copied at import (read-only for the host). */
export interface ProviderRoomBedType {
  quantity: number | null;
  bed_type: string | null;
  bed_size: string | null;
}

export interface ProviderRoomSnapshot {
  provider: string;
  name: string | null;
  description: string | null;
  max_adults: number | null;
  max_children: number | null;
  max_occupancy: number | null;
  bed_types: ProviderRoomBedType[];
  /** Human size ("25 m2"), null when unknown. */
  size: string | null;
  amenities: string[];
  /** Main photo first (hd when given), max ~20. */
  photo_urls: string[];
  /**
   * rooms.description holds a V4P paraphrase (Claude) of `description`: the
   * provider sync keeps it instead of restoring the provider text.
   */
  description_rewritten?: boolean;
}

@Entity("rooms")
@Index("idx_rooms_site_id", ["site_id"])
@Index("uq_rooms_site_provider_room", ["site_id", "provider_room_id"], {
  unique: true,
})
@Index("uq_rooms_ical_export_token", ["ical_export_token"], { unique: true })
export class RoomEntity {
  @PrimaryGeneratedColumn({ type: "int" })
  id!: number;

  @Column({ type: "int" })
  site_id!: number;

  // Unit type (catalog); null until the host classifies the unit
  @Column({ type: "int", nullable: true })
  site_unit_id!: number | null;

  @ManyToOne("SiteUnitEntity", { onDelete: "SET NULL", nullable: true })
  @JoinColumn({ name: "site_unit_id" })
  site_unit!: SiteUnitEntity | null;

  @Column({ type: "text" })
  name!: string;

  @Column({ type: "text", nullable: true })
  description?: string | null;

  @Column({ type: "decimal", precision: 10, scale: 2 })
  price_per_night!: number;

  @Column({ type: "int" })
  max_guests!: number;

  /** How many of max_guests may be children (0 = no children). */
  @Column({ type: "smallint", default: 0 })
  max_children!: number;

  @Column({ type: "int", default: 0 })
  max_pets!: number;

  @Column({ type: "smallint", default: 0 })
  bathrooms!: number;

  @Column({ type: "boolean", default: true })
  is_active!: boolean;

  @Column({ type: "int", default: 0 })
  sort_order!: number;

  @Column({ type: "text", nullable: true })
  image1?: string;

  @Column({ type: "text", nullable: true })
  image2?: string;

  @Column({ type: "text", nullable: true })
  image3?: string;

  @Column({ type: "text", nullable: true })
  image4?: string;

  @Column({ type: "text", nullable: true })
  image5?: string;

  /**
   * External provider room id (Nuitee `data.rooms[].id`, as string). null =
   * a room created in v4p. Unique per site.
   */
  @Column({ type: "varchar", length: 64, nullable: true })
  provider_room_id?: string | null;

  @Column({ type: "json", nullable: true })
  provider_room_json?: ProviderRoomSnapshot | null;

  @Column({ type: "datetime", nullable: true })
  provider_synced_at?: Date | null;

  /** Fields the host edited (the provider sync never overwrites them). */
  @Column({ type: "json", nullable: true })
  host_edited_fields?: string[] | null;

  /**
   * Secret of the public iCal export URL (43 chars base64url). Never
   * selected by default so room payloads can not leak it; regenerable.
   */
  @Column({
    type: "char",
    length: 43,
    nullable: true,
    select: false,
  })
  ical_export_token?: string | null;

  @OneToMany(() => RoomBoardOptionEntity, option => option.room)
  board_options!: RoomBoardOptionEntity[];

  @OneToMany(() => RoomExtraEntity, extra => extra.room)
  extras!: RoomExtraEntity[];

  @CreateDateColumn()
  created_at!: Date;

  @UpdateDateColumn()
  updated_at!: Date;
}
