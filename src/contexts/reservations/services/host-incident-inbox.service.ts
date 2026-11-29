import type {
  AddIncidentAttachmentDto,
  AddIncidentMessageDto,
  HostIncidentAttachmentDto,
  HostIncidentInboxDto,
  HostIncidentInboxItemDto,
  HostIncidentListQueryDto,
  HostIncidentMessageDto,
  HostIncidentThreadDto,
  TravelerIncidentAttachmentDto,
  TravelerIncidentAttachmentFileDto,
} from "../dto/reservation-incident.dto";

import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository } from "typeorm";

import { HOST_INCIDENT_STATUS_FILTER_OPEN } from "../dto/reservation-incident.dto";
import { ReservationEntity } from "../entities/reservation.entity";
import { ReservationIncidentEntity } from "../entities/reservation-incident.entity";
import { ReservationIncidentAttachmentEntity } from "../entities/reservation-incident-attachment.entity";
import { ReservationIncidentMessageEntity } from "../entities/reservation-incident-message.entity";
import { latestIso } from "../utils/incident-admin.util";
import {
  INCIDENT_AUTHOR,
  INCIDENT_LIMITS,
  INCIDENT_TYPE,
  type IncidentAuthor,
  incidentRef,
  isHiddenFromHost,
  isOpenIncidentStatus,
  OPEN_INCIDENT_STATUSES,
  isVisibleToHost,
  isVisibleToTraveler,
} from "../utils/reservation-incident.util";
import { ReservationIncidentService } from "./reservation-incident.service";
import { incidentPreview } from "./traveler-incident-inbox.service";

/** Author labels as the host reads them. */
export const HOST_INCIDENT_AUTHOR_DISPLAY: Record<IncidentAuthor, string> = {
  [INCIDENT_AUTHOR.TRAVELER]: "Huésped",
  [INCIDENT_AUTHOR.ADMIN]: "Equipo V4P",
  [INCIDENT_AUTHOR.HOST]: "Tú",
};

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** DATE columns: TypeORM/mysql2 may return a Date or "YYYY-MM-DD". */
function isoDate(value: unknown): string | null {
  if (typeof value === "string" && value !== "") {
    return value.slice(0, 10);
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return null;
}

function nonEmpty(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === ""
    ? null
    : value.trim();
}

function reservationRef(id: number): string {
  return `#RES-${id}`;
}

/**
 * Host "Incidencias" tab (2026-11-27), booking and provider (claimed Nuitee
 * hotel) sites. site_id always comes from the PHP session
 * (web/php/booking_host_api.php). Visibility:
 * - incidents of the site's reservations except V4P-only ones (provider
 *   system incidents, is_internal);
 * - messages / attachments with visible_to_host (traveler + V4P by default,
 *   V4P may write traveler-only or internal notes);
 * - no traveler user id nor contact data (guest_name only, as in the host
 *   reservations list).
 * Writes go through ReservationIncidentService (locks, limits, emails).
 */
@Injectable()
export class HostIncidentInboxService {
  constructor(
    @InjectRepository(ReservationEntity)
    private readonly reservationRepository: Repository<ReservationEntity>,
    @InjectRepository(ReservationIncidentEntity)
    private readonly incidentRepository: Repository<ReservationIncidentEntity>,
    @InjectRepository(ReservationIncidentMessageEntity)
    private readonly messageRepository: Repository<ReservationIncidentMessageEntity>,
    @InjectRepository(ReservationIncidentAttachmentEntity)
    private readonly attachmentRepository: Repository<ReservationIncidentAttachmentEntity>,
    private readonly incidentService: ReservationIncidentService,
  ) {}

  /**
   * "Resumen" tab: open incidents the host sees (same visibility as
   * listForHost) + open host_cannot_host requests. Only ids/status/type are
   * read; no messages nor attachments.
   */
  async countOpenForHost(
    siteId: number,
  ): Promise<{ open_count: number; cannot_host_open: number }> {
    this.assertSiteId(siteId);
    const reservations = await this.reservationRepository.find({
      where: { site_id: siteId },
      select: { id: true },
    });
    if (reservations.length === 0) {
      return { open_count: 0, cannot_host_open: 0 };
    }
    const incidents = await this.incidentRepository.find({
      where: {
        reservation_id: In(reservations.map(row => row.id)),
        status: In([...OPEN_INCIDENT_STATUSES]),
      },
      select: {
        id: true,
        type: true,
        status: true,
        is_internal: true,
        description: true,
      },
    });
    const visible = incidents.filter(row => !isHiddenFromHost(row));
    return {
      open_count: visible.length,
      cannot_host_open: visible.filter(
        row => row.type === INCIDENT_TYPE.HOST_CANNOT_HOST,
      ).length,
    };
  }

  /** Incidents of the site, last activity first; open_count for the tab badge. */
  async listForHost(
    siteId: number,
    query: HostIncidentListQueryDto = {},
  ): Promise<HostIncidentInboxDto> {
    this.assertSiteId(siteId);
    const reservations = await this.reservationRepository.find({
      where: { site_id: siteId },
    });
    if (reservations.length === 0) {
      return { items: [], total: 0, open_count: 0 };
    }
    const byId = new Map(reservations.map(row => [row.id, row]));
    const allIncidents = await this.incidentRepository.find({
      where: { reservation_id: In([...byId.keys()]) },
    });
    const visible = allIncidents.filter(row => !isHiddenFromHost(row));
    const openCount = visible.filter(row =>
      isOpenIncidentStatus(row.status),
    ).length;
    const filter = query.status;
    const incidents = visible.filter(row => {
      if (filter === undefined) {
        return true;
      }
      if (filter === HOST_INCIDENT_STATUS_FILTER_OPEN) {
        return isOpenIncidentStatus(row.status);
      }
      return row.status === filter;
    });
    if (incidents.length === 0) {
      return { items: [], total: 0, open_count: openCount };
    }
    const ids = incidents.map(row => row.id);
    const [allMessages, allAttachments] = await Promise.all([
      this.messageRepository.find({
        where: { incident_id: In(ids) },
        order: { created_at: "ASC" },
      }),
      this.attachmentRepository.find({
        where: { incident_id: In(ids) },
        order: { created_at: "ASC" },
      }),
    ]);
    const messages = allMessages.filter(row => isVisibleToHost(row));
    const attachments = allAttachments.filter(row => isVisibleToHost(row));

    const items = incidents.map((incident): HostIncidentInboxItemDto => {
      const reservation = byId.get(incident.reservation_id);
      const ownMessages = messages.filter(
        row => row.incident_id === incident.id,
      );
      const ownAttachments = attachments.filter(
        row => row.incident_id === incident.id,
      );
      const last = ownMessages.at(-1) ?? null;
      const createdAt = iso(incident.created_at) ?? "";
      return {
        id: incident.id,
        incident_ref: incidentRef(incident.id),
        reservation_id: incident.reservation_id,
        reservation_ref: reservationRef(incident.reservation_id),
        type: incident.type,
        status: incident.status,
        is_open: isOpenIncidentStatus(incident.status),
        blocks_payout: Boolean(incident.blocks_payout),
        created_at: createdAt,
        updated_at: iso(incident.updated_at) ?? "",
        last_activity_at:
          latestIso(
            incident.created_at,
            incident.updated_at,
            last?.created_at,
            ownAttachments.at(-1)?.created_at,
          ) ?? createdAt,
        last_message_preview: incidentPreview(
          last ? last.body : incident.description,
        ),
        last_message_author: last ? last.author_type : null,
        message_count: ownMessages.length,
        attachment_count: ownAttachments.length,
        guest_name: nonEmpty(reservation?.guest_name),
        checkin: isoDate(reservation?.checkin),
        checkout: isoDate(reservation?.checkout),
      };
    });
    items.sort(
      (a, b) =>
        new Date(b.last_activity_at).getTime() -
          new Date(a.last_activity_at).getTime() || b.id - a.id,
    );
    return { items, total: items.length, open_count: openCount };
  }

  /** Full thread (403 other site, 404 missing or V4P-only). */
  async getThreadForHost(
    siteId: number,
    incidentId: number,
  ): Promise<HostIncidentThreadDto> {
    const { incident, reservation } = await this.loadOwned(siteId, incidentId);
    const [allMessages, allAttachments] = await Promise.all([
      this.messageRepository.find({
        where: { incident_id: incident.id },
        order: { created_at: "ASC" },
      }),
      this.attachmentRepository.find({
        where: { incident_id: incident.id },
        order: { created_at: "ASC" },
      }),
    ]);
    const messages = allMessages.filter(row => isVisibleToHost(row));
    const attachments = allAttachments.filter(row => isVisibleToHost(row));
    const open = isOpenIncidentStatus(incident.status);
    const hostUploads = allAttachments.filter(
      row => row.uploaded_by === INCIDENT_AUTHOR.HOST,
    ).length;
    const createdAt = iso(incident.created_at) ?? "";
    return {
      id: incident.id,
      incident_ref: incidentRef(incident.id),
      reservation_id: incident.reservation_id,
      reservation_ref: reservationRef(incident.reservation_id),
      type: incident.type,
      status: incident.status,
      is_open: open,
      description: incident.description,
      blocks_payout: Boolean(incident.blocks_payout),
      resolution_note: incident.resolution_note ?? null,
      resolved_at: iso(incident.resolved_at),
      created_at: createdAt,
      updated_at: iso(incident.updated_at) ?? "",
      last_activity_at:
        latestIso(
          incident.created_at,
          incident.updated_at,
          messages.at(-1)?.created_at,
          attachments.at(-1)?.created_at,
        ) ?? createdAt,
      guest_name: nonEmpty(reservation.guest_name),
      checkin: isoDate(reservation.checkin),
      checkout: isoDate(reservation.checkout),
      can_reply: open,
      can_attach: open && hostUploads < INCIDENT_LIMITS.MAX_ATTACHMENTS,
      messages: messages.map(
        (row): HostIncidentMessageDto => ({
          id: row.id,
          author_type: row.author_type,
          author_display: HOST_INCIDENT_AUTHOR_DISPLAY[row.author_type],
          body: row.body,
          created_at: iso(row.created_at) ?? "",
          shown_to_traveler:
            row.author_type === INCIDENT_AUTHOR.HOST
              ? isVisibleToTraveler(row)
              : null,
        }),
      ),
      attachments: attachments.map(row => this.toAttachmentDto(row)),
    };
  }

  /** Host reply (status never moves); returns the refreshed thread. */
  async addMessage(
    siteId: number,
    incidentId: number,
    dto: AddIncidentMessageDto,
  ): Promise<HostIncidentThreadDto> {
    await this.incidentService.addHostMessage(siteId, incidentId, dto);
    return this.getThreadForHost(siteId, incidentId);
  }

  async addAttachment(
    siteId: number,
    incidentId: number,
    dto: AddIncidentAttachmentDto,
  ): Promise<HostIncidentAttachmentDto> {
    const saved: TravelerIncidentAttachmentDto =
      await this.incidentService.addHostAttachment(siteId, incidentId, dto);
    return {
      ...saved,
      shown_to_traveler:
        saved.uploaded_by === INCIDENT_AUTHOR.HOST ? false : null,
    };
  }

  /** Metadata for the host proxy to stream the private file. */
  async getAttachmentFile(
    siteId: number,
    incidentId: number,
    attachmentId: number,
  ): Promise<TravelerIncidentAttachmentFileDto> {
    const { incident } = await this.loadOwned(siteId, incidentId);
    const attachment = await this.attachmentRepository.findOne({
      where: { id: attachmentId, incident_id: incident.id },
    });
    if (!attachment || !isVisibleToHost(attachment)) {
      throw new NotFoundException(
        `Attachment with id ${attachmentId} not found`,
      );
    }
    return {
      id: attachment.id,
      incident_id: incident.id,
      storage_key: attachment.storage_key,
      original_name: attachment.original_name,
      mime: attachment.mime,
      size_bytes: Number(attachment.size_bytes),
    };
  }

  private async loadOwned(
    siteId: number,
    incidentId: number,
  ): Promise<{
    incident: ReservationIncidentEntity;
    reservation: ReservationEntity;
  }> {
    this.assertSiteId(siteId);
    const incident = await this.incidentRepository.findOne({
      where: { id: incidentId },
    });
    if (!incident) {
      throw new NotFoundException(`Incident with id ${incidentId} not found`);
    }
    const reservation = await this.reservationRepository.findOne({
      where: { id: incident.reservation_id },
    });
    if (!reservation) {
      throw new NotFoundException(
        `Reservation with id ${incident.reservation_id} not found`,
      );
    }
    if (reservation.site_id !== siteId) {
      throw new ForbiddenException("Incident access denied");
    }
    if (isHiddenFromHost(incident)) {
      throw new NotFoundException(`Incident with id ${incidentId} not found`);
    }
    return { incident, reservation };
  }

  private toAttachmentDto(
    row: ReservationIncidentAttachmentEntity,
  ): HostIncidentAttachmentDto {
    return {
      id: row.id,
      original_name: row.original_name,
      mime: row.mime,
      size_bytes: Number(row.size_bytes),
      uploaded_by: row.uploaded_by,
      created_at: iso(row.created_at) ?? "",
      shown_to_traveler:
        row.uploaded_by === INCIDENT_AUTHOR.HOST
          ? isVisibleToTraveler(row)
          : null,
    };
  }

  private assertSiteId(siteId: number): void {
    if (!Number.isInteger(siteId) || siteId < 1) {
      throw new BadRequestException("Invalid site_id");
    }
  }
}
