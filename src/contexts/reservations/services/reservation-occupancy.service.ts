import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";

import { AvailabilityService } from "../../availability/services/availability.service";
import { BlocksService } from "../../blocks/services/blocks.service";
import { addDays } from "../../ical/domain/ical-dates";
import { LEGACY_PROFILE_MODE } from "../../providers/admin/domain/provider-import";
import {
  mergeSiteNights,
  PROVIDER_AVAILABILITY_ERROR,
  PROVIDER_AVAILABILITY_MAX_NIGHTS,
  type ProviderNightCell,
  type ProviderSiteAvailability,
} from "../../providers/domain/provider-night-availability";
import { ProviderNightAvailabilityService } from "../../providers/services/provider-night-availability.service";
import { RoomsService } from "../../rooms/services/rooms.service";
import { envs } from "../../shared/configs/envs";
import { MysqlService } from "../../shared/services/mysql.service";
import {
  buildSiteOccupancy,
  parseOccupancyRange,
  type SiteOccupancy,
} from "../utils/reservation-occupancy.util";
import { getNightDatesUtc } from "../utils/reservation-policy.util";
import { ReservationService } from "./reservation.service";

/** Furthest first night the public picker may ask about (days from today). */
export const PUBLIC_PROVIDER_NIGHTS_HORIZON_DAYS = 365;

export interface PublicRoomProviderNights {
  room_id: number;
  from: string;
  to: string;
  adults: number;
  checked_at: string | null;
  provider_error: boolean;
  nights: ProviderNightCell[];
}

export interface PublicSiteProviderNights {
  site_id: number;
  from: string;
  to: string;
  adults: number;
  checked_at: string | null;
  provider_error: boolean;
  nights: ProviderNightCell[];
}

interface SiteProfileModeRow {
  profile_mode: string | null;
}

/**
 * Read-only occupancy calendar of the host panel (GET
 * reservations/by-site/:site_id/occupancy). Reuses the host listing
 * (find_active_by_site_and_range = blocking reservations), blocks and
 * availability; provider sites (profile_mode = provider) only get their v4p
 * reservations: Nuitee availability is live, never copied or queried here.
 */
@Injectable()
export class ReservationOccupancyService {
  constructor(
    private readonly reservationService: ReservationService,
    private readonly roomsService: RoomsService,
    private readonly blocksService: BlocksService,
    private readonly availabilityService: AvailabilityService,
    private readonly mysqlService: MysqlService,
    private readonly providerNights: ProviderNightAvailabilityService,
  ) {}

  async getSiteOccupancy(
    siteId: number,
    from: unknown,
    to: unknown,
  ): Promise<SiteOccupancy> {
    const range = parseOccupancyRange(from, to);
    if (!range.ok) {
      throw new BadRequestException(range.error);
    }
    const providerSite = await this.isProviderSite(siteId);
    const [rooms, reservations, blocks, availability] = await Promise.all([
      this.roomsService.findBySite(siteId),
      this.reservationService.find_active_by_site_and_range(
        siteId,
        range.from,
        range.to,
      ),
      providerSite
        ? Promise.resolve([])
        : this.blocksService.find_by_site_and_range(
            siteId,
            range.from,
            range.to,
          ),
      providerSite
        ? Promise.resolve([])
        : this.availabilityService.findBySiteAndIsoRange(
            siteId,
            range.from,
            range.to,
          ),
    ]);

    return buildSiteOccupancy({
      site_id: siteId,
      from: range.from,
      to: range.to,
      provider_site: providerSite,
      rooms: rooms.map(room => ({
        id: room.id,
        name: room.name,
        is_active: room.is_active,
      })),
      reservations,
      blocks,
      availability,
    });
  }

  /**
   * Live provider availability per room and night (weekly view of the host
   * calendar, max PROVIDER_AVAILABILITY_MAX_NIGHTS). v4p sites answer
   * provider_site false with no rooms.
   */
  async getProviderAvailability(
    siteId: number,
    from: unknown,
    to: unknown,
  ): Promise<ProviderSiteAvailability> {
    const range = parseOccupancyRange(from, to);
    if (!range.ok) {
      throw new BadRequestException(range.error);
    }
    if (range.nights > PROVIDER_AVAILABILITY_MAX_NIGHTS) {
      throw new BadRequestException(PROVIDER_AVAILABILITY_ERROR.TOO_LONG);
    }
    const nights = getNightDatesUtc(range.from, addDays(range.to, 1));
    const result = await this.providerNights.forSite(siteId, nights);
    return { site_id: siteId, from: range.from, to: range.to, ...result };
  }

  /**
   * /reservar date picker of a provider room: PROVIDER_AVAILABILITY_MAX_NIGHTS
   * nights from `from` (today or later). No guest data.
   */
  async getPublicRoomProviderNights(
    roomId: number,
    from: unknown,
  ): Promise<PublicRoomProviderNights> {
    const room = await this.roomsService.findOne(roomId);
    if (!room.is_active || !room.provider_room_id) {
      throw new NotFoundException(`room with id ${roomId} not found`);
    }
    const today = new Date().toISOString().slice(0, 10);
    const requested = parseOccupancyRange(from, from);
    if (!requested.ok) {
      throw new BadRequestException(requested.error);
    }
    // ISO days compare as strings: the later of the two.
    const start = [requested.from, today].sort().at(-1) ?? today;
    if (start > addDays(today, PUBLIC_PROVIDER_NIGHTS_HORIZON_DAYS)) {
      throw new BadRequestException(PROVIDER_AVAILABILITY_ERROR.TOO_LONG);
    }
    const to = addDays(start, PROVIDER_AVAILABILITY_MAX_NIGHTS - 1);
    const nights = getNightDatesUtc(start, addDays(to, 1));
    const result = await this.providerNights.forSite(room.site_id, nights, {
      roomId,
    });
    return {
      room_id: roomId,
      from: start,
      to,
      adults: result.adults,
      checked_at: result.checked_at,
      provider_error: result.provider_error,
      nights: result.rooms.find(row => row.room_id === roomId)?.nights ?? [],
    };
  }

  /**
   * /reservar step 1 picker of a provider site before a room is chosen:
   * same searches and cache as the room picker (one 1-night search per
   * night returns every room), merged per night (any room with an offer).
   */
  async getPublicSiteProviderNights(
    siteId: number,
    from: unknown,
  ): Promise<PublicSiteProviderNights> {
    const today = new Date().toISOString().slice(0, 10);
    const requested = parseOccupancyRange(from, from);
    if (!requested.ok) {
      throw new BadRequestException(requested.error);
    }
    const start = [requested.from, today].sort().at(-1) ?? today;
    if (start > addDays(today, PUBLIC_PROVIDER_NIGHTS_HORIZON_DAYS)) {
      throw new BadRequestException(PROVIDER_AVAILABILITY_ERROR.TOO_LONG);
    }
    const to = addDays(start, PROVIDER_AVAILABILITY_MAX_NIGHTS - 1);
    const nights = getNightDatesUtc(start, addDays(to, 1));
    const result = await this.providerNights.forSite(siteId, nights, {
      activeOnly: true,
    });
    if (!result.provider_site) {
      throw new NotFoundException(`provider site ${siteId} not found`);
    }
    return {
      site_id: siteId,
      from: start,
      to,
      adults: result.adults,
      checked_at: result.checked_at,
      provider_error: result.provider_error,
      nights: mergeSiteNights(nights, result.rooms),
    };
  }

  private async isProviderSite(siteId: number): Promise<boolean> {
    const row = await this.mysqlService.queryOne<SiteProfileModeRow>(
      `SELECT profile_mode FROM ${envs.DB_PREFIX}sites1 WHERE id = ?`,
      [siteId],
    );
    return row?.profile_mode === LEGACY_PROFILE_MODE.PROVIDER;
  }
}
