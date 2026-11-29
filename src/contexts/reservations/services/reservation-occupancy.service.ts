import { BadRequestException, Injectable } from "@nestjs/common";

import { AvailabilityService } from "../../availability/services/availability.service";
import { BlocksService } from "../../blocks/services/blocks.service";
import { LEGACY_PROFILE_MODE } from "../../providers/admin/domain/provider-import";
import { RoomsService } from "../../rooms/services/rooms.service";
import { envs } from "../../shared/configs/envs";
import { MysqlService } from "../../shared/services/mysql.service";
import {
  buildSiteOccupancy,
  parseOccupancyRange,
  type SiteOccupancy,
} from "../utils/reservation-occupancy.util";
import { ReservationService } from "./reservation.service";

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

  private async isProviderSite(siteId: number): Promise<boolean> {
    const row = await this.mysqlService.queryOne<SiteProfileModeRow>(
      `SELECT profile_mode FROM ${envs.DB_PREFIX}sites1 WHERE id = ?`,
      [siteId],
    );
    return row?.profile_mode === LEGACY_PROFILE_MODE.PROVIDER;
  }
}
