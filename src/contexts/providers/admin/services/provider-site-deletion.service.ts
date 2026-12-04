import type { EntityManager } from "typeorm";
import type { DeleteProviderSiteDto } from "../dto/provider-admin.dto";
import type { AdminActorRef } from "./provider-admin.service";

import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";

import { LegacyDbService } from "../../../shared/legacy-db/legacy-db.service";
import {
  LEGACY_CUSTOMER,
  LEGACY_TABLE,
  legacyTable,
} from "../../../shared/legacy-db/legacy-tables";
import { PROVIDER_NAME } from "../../domain/provider.types";
import {
  LEGACY_PROFILE_MODE,
  PROPERTY_ORIGIN,
  type PropertyOrigin,
  PROVIDER_ADMIN_ERROR,
  readContentExtras,
} from "../domain/provider-import";

const PROVIDER = PROVIDER_NAME.NUITEE;

/** Booking tables (no prefix) touched by the delete; checked for existence. */
export const DELETION_TABLE = {
  PROVIDER_PROPERTIES: "provider_properties",
  PROVIDER_OFFERS: "provider_offers",
  PROVIDER_HOST_INVITATIONS: "provider_host_invitations",
  RESERVATIONS: "reservations",
  ROOMS: "rooms",
  ROOM_EXTRAS: "room_extras",
  ROOM_BOARD_OPTIONS: "room_board_options",
  UNIT_PET_POLICIES: "unit_pet_policies",
  UNIT_PET_POLICY_ZONES: "unit_pet_policy_zones",
  AVAILABILITY: "availability",
  BLOCKS: "blocks",
  ICAL_FEEDS: "ical_feeds",
  ICAL_CONFLICTS: "ical_conflicts",
  SITE_SETTINGS: "site_settings",
  FAQ_ANSWERS: "faq_answers",
  SITE_DOG_SUPPLIES: "site_dog_supplies",
  SITE_ADDITIONAL_SERVICES: "site_additional_services",
  SITE_CLOSEST_SERVICES: "site_closest_services",
} as const;

/** v4p_jlinks.menuitem of the public profile URL (inc/global_links.php). */
const JLINKS_SITE_MENUITEM = "site";

const SITE_LOCK = "FOR UPDATE";
const IMAGE_COLUMN = /^image\d+$/;

interface SiteLockRow {
  id: number;
  name: string | null;
  profile_mode: string | null;
  user_id: number | string | null;
  image1?: string | null;
}

interface CountRow {
  total: number | string;
}

interface TableNameRow {
  name: string;
}

type ImageRow = Record<string, unknown>;

export interface DeleteProviderSiteResult {
  deleted: true;
  site_id: number;
  origin: PropertyOrigin;
  /** Case A: v4p_jsites1/v4p_jsites2 were deleted. Case B: always false. */
  site_deleted: boolean;
  /** Case B: profile_mode written back (null when it was not 'provider'). */
  restored_profile_mode: string | null;
  /** v4p_jsites2 image slots (images/jsites2/v4p-<file>, all variants). */
  photo_files: string[];
  /** v4p_jsites1.image1 (images/jsites1/v4p-<file>, all variants). */
  profile_image_files: string[];
  /** rooms.image1..5 of the deleted rooms (images/jrooms/<file>). */
  room_photo_files: string[];
  /** Deleted rows per physical table (only tables with > 0 rows). */
  deleted_rows: Record<string, number>;
}

/**
 * "Eliminar" of admino (Nuitee providers page). Case A (origin import): the
 * profile was created by the import, so every row that exists because of it
 * is deleted (site, content, rooms, wizard rows, links, favorites,
 * translations, invitations, provider link) as if the hotel had never been
 * imported. Case B (origin link): the profile existed before; only what the
 * link added is removed (provider rooms, invitations, provider link) and the
 * previous profile_mode is restored. Reservations are never deleted: a site
 * with reservations is refused (unpublish it instead). audit_log history and
 * v4p_juser_profiles accounts are kept on purpose.
 */
@Injectable()
export class ProviderSiteDeletionService {
  private readonly logger = new Logger(ProviderSiteDeletionService.name);

  constructor(private readonly legacyDb: LegacyDbService) {}

  async deleteSite(
    siteId: number,
    dto: DeleteProviderSiteDto,
    actor: AdminActorRef | null,
  ): Promise<DeleteProviderSiteResult> {
    if (!dto.confirm) {
      throw new BadRequestException({
        code: PROVIDER_ADMIN_ERROR.CONFIRMATION_REQUIRED,
        message: "Confirma la eliminación.",
      });
    }
    const result = await this.legacyDb.transaction(async manager => {
      const property = await this.lockProperty(manager, siteId);
      const origin = readContentExtras(property.content_snapshot).origin;
      const site = await this.lockSite(manager, siteId);
      const tables = await this.existingTables(manager);
      const work = new DeletionWork(this.legacyDb, manager, tables);
      return origin === PROPERTY_ORIGIN.IMPORT
        ? this.deleteImported(work, siteId, property, site, dto)
        : this.deleteLinked(work, siteId, property, site);
    });
    this.logger.log(
      `Deleted ${PROVIDER} site ${siteId} (origin ${result.origin}, site_deleted ${String(result.site_deleted)}; ${actor?.name ?? "admino"}): ${JSON.stringify(result.deleted_rows)}`,
    );
    return result;
  }

  /**
   * Deletes the given rooms of a site and their room-scoped rows inside the
   * caller's transaction (unlink of case B: rooms the link created and that
   * have no reservations). Returns rooms.image1..5 files (images/jrooms/).
   */
  async removeRooms(
    manager: EntityManager,
    siteId: number,
    roomIds: readonly number[],
  ): Promise<string[]> {
    if (roomIds.length === 0) {
      return [];
    }
    const tables = await this.existingTables(manager);
    const work = new DeletionWork(this.legacyDb, manager, tables);
    const where = "site_id = ? AND id IN (?)";
    const params = [siteId, [...roomIds]];
    const files = await this.roomPhotos(work, where, params);
    await this.deleteRooms(work, where, params);
    return files;
  }

  // ---------------------------------------------------------------- case A

  private async deleteImported(
    work: DeletionWork,
    siteId: number,
    property: PropertyRow,
    site: SiteLockRow | undefined,
    dto: DeleteProviderSiteDto,
  ): Promise<DeleteProviderSiteResult> {
    await this.assertNoReservations(work, siteId, property, null);
    if (site && isClaimed(site.user_id) && dto.confirm_claimed !== true) {
      throw new ConflictException({
        code: PROVIDER_ADMIN_ERROR.SITE_CLAIMED,
        message:
          "Un usuario del hotel ya reclamó esta ficha. Confirma para borrarla igualmente (su cuenta no se borra).",
      });
    }

    const sites2 = legacyTable(LEGACY_TABLE.SITES2);
    const sites1 = legacyTable(LEGACY_TABLE.SITES1);
    const photoRows = await work.select<ImageRow>(
      `SELECT * FROM \`${sites2}\` WHERE customer = ? AND idback = ?`,
      [LEGACY_CUSTOMER, siteId],
    );
    const photoFiles = imageFiles(photoRows);
    const profileImages = imageFiles(site ? [{ image1: site.image1 }] : []);
    const roomFiles = await this.roomPhotos(work, "site_id = ?", [siteId]);

    await this.deleteRooms(work, "site_id = ?", [siteId]);
    for (const table of [
      DELETION_TABLE.AVAILABILITY,
      DELETION_TABLE.BLOCKS,
      DELETION_TABLE.SITE_SETTINGS,
      DELETION_TABLE.FAQ_ANSWERS,
      DELETION_TABLE.SITE_DOG_SUPPLIES,
      DELETION_TABLE.SITE_ADDITIONAL_SERVICES,
      DELETION_TABLE.SITE_CLOSEST_SERVICES,
      DELETION_TABLE.PROVIDER_HOST_INVITATIONS,
    ]) {
      await work.delete(table, "site_id = ?", [siteId]);
    }
    // v4p_jfavorites.site_id has an FK to v4p_jsites1: before the site.
    await work.delete(legacyTable(LEGACY_TABLE.FAVORITES), "site_id = ?", [
      siteId,
    ]);
    await work.delete(
      legacyTable(LEGACY_TABLE.LINKS),
      "customer = ? AND menuitem = ? AND subkey = ?",
      [LEGACY_CUSTOMER, JLINKS_SITE_MENUITEM, siteId],
    );
    await work.delete(
      legacyTable(LEGACY_TABLE.TRANSLATIONS),
      "table_name IN (?, ?) AND identifier = ?",
      [sites1, sites2, String(siteId)],
    );
    await work.delete(
      legacyTable(LEGACY_TABLE.TRANSLATION_EVENTS),
      "table_name IN (?, ?) AND identifier = ?",
      [sites1, sites2, String(siteId)],
    );
    await work.delete(sites2, "customer = ? AND idback = ?", [
      LEGACY_CUSTOMER,
      siteId,
    ]);
    await work.delete(DELETION_TABLE.PROVIDER_PROPERTIES, "id = ?", [
      property.id,
    ]);
    await work.delete(sites1, "id = ? AND customer = ?", [
      siteId,
      LEGACY_CUSTOMER,
    ]);

    return {
      deleted: true,
      site_id: siteId,
      origin: PROPERTY_ORIGIN.IMPORT,
      site_deleted: true,
      restored_profile_mode: null,
      photo_files: photoFiles,
      profile_image_files: profileImages,
      room_photo_files: roomFiles,
      deleted_rows: work.counts(),
    };
  }

  // ---------------------------------------------------------------- case B

  private async deleteLinked(
    work: DeletionWork,
    siteId: number,
    property: PropertyRow,
    site: SiteLockRow | undefined,
  ): Promise<DeleteProviderSiteResult> {
    // The profile and its own (internal) reservations predate the link: only
    // provider reservations, or reservations on the provider rooms, block.
    await this.assertNoReservations(work, siteId, property, PROVIDER);

    const extras = readContentExtras(property.content_snapshot);
    let restored: string | null = null;
    if (site && site.profile_mode === LEGACY_PROFILE_MODE.PROVIDER) {
      restored = extras.previous_profile_mode;
      await work.execute(
        `UPDATE \`${legacyTable(LEGACY_TABLE.SITES1)}\`
         SET profile_mode = ? WHERE id = ? AND customer = ?`,
        [restored, siteId, LEGACY_CUSTOMER],
      );
    }

    // Rooms copied from the provider by the link (provider_room_id set).
    const providerRooms = "site_id = ? AND provider_room_id IS NOT NULL";
    const roomFiles = await this.roomPhotos(work, providerRooms, [siteId]);
    await this.deleteRooms(work, providerRooms, [siteId]);
    await work.delete(DELETION_TABLE.PROVIDER_HOST_INVITATIONS, "site_id = ?", [
      siteId,
    ]);
    await work.delete(DELETION_TABLE.PROVIDER_PROPERTIES, "id = ?", [
      property.id,
    ]);

    return {
      deleted: true,
      site_id: siteId,
      origin: PROPERTY_ORIGIN.LINK,
      site_deleted: false,
      restored_profile_mode: restored,
      photo_files: [],
      profile_image_files: [],
      room_photo_files: roomFiles,
      deleted_rows: work.counts(),
    };
  }

  // ---------------------------------------------------------------- helpers

  /**
   * has_reservations: any reservation of the site (source null) or of the
   * given source, any reservation on the rooms that would be deleted, and
   * any provider offer of the hotel (provider bookings in progress).
   */
  private async assertNoReservations(
    work: DeletionWork,
    siteId: number,
    property: PropertyRow,
    source: string | null,
  ): Promise<void> {
    let total = 0;
    if (work.has(DELETION_TABLE.RESERVATIONS)) {
      total +=
        source === null
          ? await work.count(DELETION_TABLE.RESERVATIONS, "site_id = ?", [
              siteId,
            ])
          : await work.count(
              DELETION_TABLE.RESERVATIONS,
              `site_id = ? AND (source = ? OR room_id IN (
                 SELECT id FROM \`${DELETION_TABLE.ROOMS}\`
                 WHERE site_id = ? AND provider_room_id IS NOT NULL))`,
              [siteId, source, siteId],
            );
    }
    if (work.has(DELETION_TABLE.PROVIDER_OFFERS)) {
      total += await work.count(
        DELETION_TABLE.PROVIDER_OFFERS,
        "provider = ? AND provider_hotel_id = ?",
        [property.provider, property.provider_hotel_id],
      );
    }
    if (total > 0) {
      throw new ConflictException({
        code: PROVIDER_ADMIN_ERROR.HAS_RESERVATIONS,
        message:
          "El alojamiento tiene reservas: no se puede eliminar. Despublícalo en su lugar.",
        reservations: total,
      });
    }
  }

  private async roomPhotos(
    work: DeletionWork,
    where: string,
    params: readonly unknown[],
  ): Promise<string[]> {
    if (!work.has(DELETION_TABLE.ROOMS)) {
      return [];
    }
    const rows = await work.select<ImageRow>(
      `SELECT image1, image2, image3, image4, image5
       FROM \`${DELETION_TABLE.ROOMS}\` WHERE ${where}`,
      params,
    );
    return imageFiles(rows);
  }

  /** Rooms + room-scoped rows (explicit: FK cascades may be missing). */
  private async deleteRooms(
    work: DeletionWork,
    where: string,
    params: readonly unknown[],
  ): Promise<void> {
    if (!work.has(DELETION_TABLE.ROOMS)) {
      return;
    }
    const rooms = `SELECT id FROM \`${DELETION_TABLE.ROOMS}\` WHERE ${where}`;
    const policies = `SELECT id FROM \`${DELETION_TABLE.UNIT_PET_POLICIES}\` WHERE room_id IN (${rooms})`;
    if (work.has(DELETION_TABLE.UNIT_PET_POLICIES)) {
      await work.delete(
        DELETION_TABLE.UNIT_PET_POLICY_ZONES,
        `policy_id IN (${policies})`,
        params,
      );
    }
    if (work.has(DELETION_TABLE.ICAL_FEEDS)) {
      await work.delete(
        DELETION_TABLE.ICAL_CONFLICTS,
        `feed_id IN (SELECT id FROM \`${DELETION_TABLE.ICAL_FEEDS}\` WHERE room_id IN (${rooms}))`,
        params,
      );
    }
    for (const table of [
      DELETION_TABLE.UNIT_PET_POLICIES,
      DELETION_TABLE.ROOM_EXTRAS,
      DELETION_TABLE.ROOM_BOARD_OPTIONS,
      DELETION_TABLE.ICAL_FEEDS,
      DELETION_TABLE.AVAILABILITY,
      DELETION_TABLE.BLOCKS,
    ]) {
      await work.delete(table, `room_id IN (${rooms})`, params);
    }
    await work.delete(DELETION_TABLE.ROOMS, where, params);
  }

  private async lockProperty(
    manager: EntityManager,
    siteId: number,
  ): Promise<PropertyRow> {
    const row = await this.legacyDb.queryOne<PropertyRow>(
      `SELECT id, provider, provider_hotel_id, site_id, content_snapshot
       FROM \`${DELETION_TABLE.PROVIDER_PROPERTIES}\`
       WHERE site_id = ? AND provider = ? ${SITE_LOCK}`,
      [siteId, PROVIDER],
      manager,
    );
    if (!row) {
      throw new NotFoundException({
        code: PROVIDER_ADMIN_ERROR.PROPERTY_NOT_FOUND,
        message: "Este alojamiento no está vinculado al proveedor.",
      });
    }
    return { ...row, content_snapshot: parseJson(row.content_snapshot) };
  }

  /** undefined = the jsites1 row is already gone (only the link remains). */
  private lockSite(
    manager: EntityManager,
    siteId: number,
  ): Promise<SiteLockRow | undefined> {
    return this.legacyDb.queryOne<SiteLockRow>(
      `SELECT id, name, profile_mode, user_id, image1
       FROM \`${legacyTable(LEGACY_TABLE.SITES1)}\`
       WHERE id = ? AND customer = ? ${SITE_LOCK}`,
      [siteId, LEGACY_CUSTOMER],
      manager,
    );
  }

  private async existingTables(manager: EntityManager): Promise<Set<string>> {
    const wanted = [
      ...Object.values(DELETION_TABLE),
      legacyTable(LEGACY_TABLE.FAVORITES),
      legacyTable(LEGACY_TABLE.LINKS),
      legacyTable(LEGACY_TABLE.TRANSLATION_EVENTS),
      legacyTable(LEGACY_TABLE.SITES1),
      legacyTable(LEGACY_TABLE.SITES2),
      legacyTable(LEGACY_TABLE.TRANSLATIONS),
    ];
    const rows = await this.legacyDb.query<TableNameRow>(
      `SELECT TABLE_NAME AS name FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`,
      [wanted],
      manager,
    );
    return new Set(rows.map(row => String(row.name)));
  }
}

interface PropertyRow {
  id: number;
  provider: string;
  provider_hotel_id: string;
  site_id: number;
  content_snapshot: unknown;
}

/** Runs the deletes of one transaction, skipping missing tables. */
class DeletionWork {
  private readonly deleted = new Map<string, number>();

  constructor(
    private readonly legacyDb: LegacyDbService,
    private readonly manager: EntityManager,
    private readonly tables: ReadonlySet<string>,
  ) {}

  has(table: string): boolean {
    return this.tables.has(table);
  }

  select<T>(sql: string, params: readonly unknown[]): Promise<T[]> {
    return this.legacyDb.query<T>(sql, params, this.manager);
  }

  async count(
    table: string,
    where: string,
    params: readonly unknown[],
  ): Promise<number> {
    const row = await this.legacyDb.queryOne<CountRow>(
      `SELECT COUNT(*) AS total FROM \`${table}\` WHERE ${where}`,
      params,
      this.manager,
    );
    return Number(row?.total ?? 0);
  }

  async execute(sql: string, params: readonly unknown[]): Promise<number> {
    const result: unknown = await this.legacyDb.query<unknown>(
      sql,
      params,
      this.manager,
    );
    return affectedRows(result);
  }

  async delete(
    table: string,
    where: string,
    params: readonly unknown[],
  ): Promise<void> {
    if (!this.has(table)) {
      return;
    }
    const total = await this.execute(
      `DELETE FROM \`${table}\` WHERE ${where}`,
      params,
    );
    if (total > 0) {
      this.deleted.set(table, (this.deleted.get(table) ?? 0) + total);
    }
  }

  counts(): Record<string, number> {
    return Object.fromEntries(this.deleted);
  }
}

function isClaimed(userId: number | string | null): boolean {
  return userId !== null && Number(userId) > 0;
}

/** Non-empty imageN values, in column order, deduplicated, base names only. */
export function imageFiles(rows: readonly ImageRow[]): string[] {
  const files: string[] = [];
  for (const row of rows) {
    const columns = Object.keys(row)
      .filter(column => IMAGE_COLUMN.test(column))
      .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
    for (const column of columns) {
      const value = row[column];
      const file = typeof value === "string" ? value.trim() : "";
      if (file !== "" && !files.includes(file)) {
        files.push(file);
      }
    }
  }
  return files;
}

/** mysql2 DELETE/UPDATE result (ResultSetHeader or [header, ...]). */
function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? (result[0] as unknown) : result;
  if (typeof header === "object" && header !== null) {
    const value = (header as { affectedRows?: unknown }).affectedRows;
    return typeof value === "number" ? value : Number(value ?? 0) || 0;
  }
  return 0;
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}
