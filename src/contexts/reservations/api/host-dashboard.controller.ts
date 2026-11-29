import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Query,
  UseGuards,
} from "@nestjs/common";

import { InternalApiKeyGuard } from "../../shared/guards/internal-api-key.guard";
import { HostDashboardService } from "../services/host-dashboard.service";
import type {
  HostDashboard,
  HostStats,
} from "../utils/host-dashboard.util";

/**
 * Host "Resumen" and "Estadísticas" tabs (2026-11-27). Internal only:
 * reached through web/php/booking_host_api.php (actions dashboard / stats),
 * which takes site_id from the PHP session. Booking and provider sites;
 * legacy → 403 booking_mode_required.
 */
@Controller({
  path: "hosts",
  version: "1",
})
@UseGuards(InternalApiKeyGuard)
export class HostDashboardController {
  constructor(private readonly dashboard: HostDashboardService) {}

  /** ?month=YYYY-MM (optional, default current month, Europe/Madrid). */
  @Get("sites/:site_id/dashboard")
  getDashboard(
    @Param("site_id", ParseIntPipe) siteId: number,
    // string on purpose: the global ValidationPipe (implicit conversion).
    @Query("month") month?: string,
  ): Promise<HostDashboard> {
    return this.dashboard.getDashboard(siteId, month);
  }

  /** ?months=1..12 (optional, default 12): visits, leads, reservations. */
  @Get("sites/:site_id/stats")
  getStats(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Query("months") months?: string,
  ): Promise<HostStats> {
    return this.dashboard.getStats(siteId, months);
  }
}
