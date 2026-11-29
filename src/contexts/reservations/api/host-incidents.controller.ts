import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";

import { InternalApiKeyGuard } from "../../shared/guards/internal-api-key.guard";
import {
  AddIncidentAttachmentDto,
  AddIncidentMessageDto,
  HostIncidentListQueryDto,
} from "../dto/reservation-incident.dto";
import { HostIncidentInboxService } from "../services/host-incident-inbox.service";

/**
 * Host "Incidencias" tab (2026-11-27). Internal only: reached through
 * web/php/booking_host_api.php, which takes site_id from the PHP session and
 * allows it for booking and provider profiles (legacy → 403 there).
 * Ownership: incident.reservation.site_id === site_id (403), V4P-only
 * incidents → 404. The host reply never changes the status.
 */
@Controller({
  path: "hosts",
  version: "1",
})
@UseGuards(InternalApiKeyGuard)
export class HostIncidentsController {
  constructor(private readonly hostInbox: HostIncidentInboxService) {}

  /** ?status=open|received|in_review|needs_info|resolved (optional). */
  @Get("sites/:site_id/incidents")
  list(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Query() query: HostIncidentListQueryDto,
  ) {
    return this.hostInbox.listForHost(siteId, query);
  }

  @Get("sites/:site_id/incidents/:incident_id")
  thread(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Param("incident_id", ParseIntPipe) incidentId: number,
  ) {
    return this.hostInbox.getThreadForHost(siteId, incidentId);
  }

  /** Any open status (resolved → 409 incident_closed); V4P relays it to the traveler. */
  @Post("sites/:site_id/incidents/:incident_id/messages")
  addMessage(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Param("incident_id", ParseIntPipe) incidentId: number,
    @Body() dto: AddIncidentMessageDto,
  ) {
    return this.hostInbox.addMessage(siteId, incidentId, dto);
  }

  /** Metadata of a file the host proxy already stored privately. */
  @Post("sites/:site_id/incidents/:incident_id/attachments")
  addAttachment(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Param("incident_id", ParseIntPipe) incidentId: number,
    @Body() dto: AddIncidentAttachmentDto,
  ) {
    return this.hostInbox.addAttachment(siteId, incidentId, dto);
  }

  /** For the host proxy only: storage key after the ownership check. */
  @Get("sites/:site_id/incidents/:incident_id/attachments/:attachment_id")
  getAttachment(
    @Param("site_id", ParseIntPipe) siteId: number,
    @Param("incident_id", ParseIntPipe) incidentId: number,
    @Param("attachment_id", ParseIntPipe) attachmentId: number,
  ) {
    return this.hostInbox.getAttachmentFile(siteId, incidentId, attachmentId);
  }
}
