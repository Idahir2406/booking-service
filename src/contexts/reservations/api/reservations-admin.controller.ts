import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Query,
  UseGuards,
} from "@nestjs/common";

import { InternalApiKeyGuard } from "../../shared/guards/internal-api-key.guard";
import { AdminReservationListQueryDto } from "../dto/admin-reservation-list.dto";
import { ReservationHistoryService } from "../services/reservation-history.service";
import { ReservationsAdminListService } from "../services/reservations-admin-list.service";

/** V4P read routes on reservations (admino proxy only, X-Internal-Key). */
@Controller({
  path: "admin/reservations",
  version: "1",
})
@UseGuards(InternalApiKeyGuard)
export class ReservationsAdminController {
  constructor(
    private readonly historyService: ReservationHistoryService,
    private readonly listService: ReservationsAdminListService,
  ) {}

  /** Every reservation of the portal, newest first (filters + per-status counters). */
  @Get()
  list(@Query() query: AdminReservationListQueryDto) {
    return this.listService.list(query);
  }

  /** Activity history with notes and admin names. */
  @Get(":id/history")
  history(@Param("id", ParseIntPipe) id: number) {
    return this.historyService.getForAdmin(id);
  }
}
