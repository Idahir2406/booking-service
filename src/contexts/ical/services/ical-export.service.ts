import { createHash, timingSafeEqual } from "node:crypto";

import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";

import { AvailabilityEntity } from "../../availability/entities/availability.entity";
import { BlocksEntity } from "../../blocks/entities/blocks.entity";
import { ReservationEntity } from "../../reservations/entities/reservation.entity";
import { isProviderReservation } from "../../reservations/utils/provider-reservation.util";
import { isReservationBlockingInventory } from "../../reservations/utils/reservation-policy.util";
import { RoomEntity } from "../../rooms/entities/room.entity";
import { ICAL_LIMITS, ICAL_PROPERTY_TIMEZONE } from "../domain/ical.constants";
import { horizonWindow, toIsoDay } from "../domain/ical-dates";
import { buildRoomCalendar } from "../domain/ical-export";

export interface RoomCalendarFile {
  body: string;
  etag: string;
}

/** 32 random bytes as base64url. */
export const EXPORT_TOKEN_PATTERN = /^[\w-]{43}$/;

function sameToken(expected: string, provided: string): boolean {
  const left = createHash("sha256").update(expected).digest();
  const right = createHash("sha256").update(provided).digest();
  return timingSafeEqual(left, right);
}

/**
 * Export side: public .ics of a room (today .. +18 months) with v4p
 * reservations holding nights, manual/maintenance blocks and closed nights.
 * Never the `external` blocks (no echo back to the channel they came from)
 * and never guest data.
 */
@Injectable()
export class IcalExportService {
  constructor(
    @InjectRepository(RoomEntity)
    private readonly roomRepository: Repository<RoomEntity>,
    @InjectRepository(ReservationEntity)
    private readonly reservationRepository: Repository<ReservationEntity>,
    @InjectRepository(BlocksEntity)
    private readonly blocksRepository: Repository<BlocksEntity>,
    @InjectRepository(AvailabilityEntity)
    private readonly availabilityRepository: Repository<AvailabilityEntity>,
  ) {}

  /** null = unknown room or wrong token (the controller answers 404). */
  async renderRoom(
    roomId: number,
    token: string,
    now: Date = new Date(),
  ): Promise<RoomCalendarFile | null> {
    if (!EXPORT_TOKEN_PATTERN.test(token)) {
      return null;
    }
    const room = await this.roomRepository
      .createQueryBuilder("r")
      .addSelect("r.ical_export_token")
      .where("r.id = :roomId", { roomId })
      .getOne();
    if (
      !room?.ical_export_token ||
      (room.provider_room_id ?? null) !== null ||
      !sameToken(room.ical_export_token, token)
    ) {
      return null;
    }

    const window = horizonWindow(
      now,
      ICAL_LIMITS.HORIZON_MONTHS,
      ICAL_PROPERTY_TIMEZONE,
    );

    const reservationRows = await this.reservationRepository
      .createQueryBuilder("r")
      .where("r.site_id = :siteId", { siteId: room.site_id })
      .andWhere("r.room_id = :roomId", { roomId: room.id })
      .andWhere("r.checkin <= :to", { to: window.to })
      .andWhere("r.checkout > :from", { from: window.from })
      .andWhere("r.status != :cancelled", { cancelled: "cancelled" })
      .getMany();
    const reservations = reservationRows
      .filter(
        row =>
          !isProviderReservation(row) &&
          isReservationBlockingInventory(row, now),
      )
      .map(row => ({
        id: row.id,
        checkin: toIsoDay(row.checkin),
        checkout: toIsoDay(row.checkout),
        updated_at: row.updated_at,
      }));

    const blockRows = await this.blocksRepository
      .createQueryBuilder("b")
      .where("b.site_id = :siteId", { siteId: room.site_id })
      .andWhere("b.room_id = :roomId", { roomId: room.id })
      .andWhere("b.type IN (:...types)", {
        types: ["maintenance", "manual_block"],
      })
      .andWhere("b.start_date <= :to", { to: window.to })
      .andWhere("b.end_date >= :from", { from: window.from })
      .getMany();
    const blocks = blockRows
      .filter(row => row.type !== "external")
      .map(row => ({
        id: row.id,
        start_date: toIsoDay(row.start_date),
        end_date: toIsoDay(row.end_date),
        updated_at: row.updated_at,
      }));

    const closedRows = await this.availabilityRepository
      .createQueryBuilder("a")
      .where("a.site_id = :siteId", { siteId: room.site_id })
      .andWhere("a.room_id = :roomId", { roomId: room.id })
      .andWhere("a.is_available = :closed", { closed: false })
      .andWhere("a.date >= :from", { from: window.from })
      .andWhere("a.date <= :to", { to: window.to })
      .getMany();
    let closedStamp: Date | null = null;
    for (const row of closedRows) {
      const stamp = row.updated_at instanceof Date ? row.updated_at : null;
      if (stamp && (!closedStamp || stamp > closedStamp)) {
        closedStamp = stamp;
      }
    }

    const body = buildRoomCalendar({
      roomId: room.id,
      window,
      reservations,
      blocks,
      closedDays: closedRows.map(row => toIsoDay(row.date)),
      closedStamp,
    });
    const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
    return { body, etag };
  }
}
