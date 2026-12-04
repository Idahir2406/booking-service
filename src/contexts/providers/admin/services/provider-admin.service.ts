import type {
  ProviderHotel,
  ProviderHotelSummary,
} from "../../domain/provider.types";
import type { RoomImportResult } from "../../services/provider-room-import.service";
import type {
  DuplicateCandidate,
  DuplicateMatch,
  GeoPoint,
} from "../domain/duplicate-detection";
import type {
  ImagesImportedDto,
  ImportProviderHotelDto,
  LinkProviderHotelDto,
  RoomImagesImportedDto,
  SearchProviderHotelsQueryDto,
  UnlinkProviderSiteDto,
  UpdateProviderPetsDto,
  UpdateProviderStatusDto,
} from "../dto/provider-admin.dto";

import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { EntityManager, In, IsNull, Not, Repository } from "typeorm";

import {
  type InvitationSummary,
  latestBySite,
  toInvitationSummary,
} from "../../../provider-claims/domain/provider-claim";
import { ProviderHostInvitationEntity } from "../../../provider-claims/entities/provider-host-invitation.entity";
import { RoomEntity } from "../../../rooms/entities/room.entity";
import { LegacyDbService } from "../../../shared/legacy-db/legacy-db.service";
import {
  LEGACY_CUSTOMER,
  LEGACY_TABLE,
  legacyTableSql,
} from "../../../shared/legacy-db/legacy-tables";
import {
  escapeHtmlText,
  htmlToPlainText,
  sanitizeRichText,
} from "../../../site-wizard/utils/site-content.utils";
import {
  SHORT_DESCRIPTION_MAX,
  truncatePlain,
} from "../../domain/content-rewrite";
import {
  CONTENT_REWRITER,
  type ContentRewriter,
  type ContentRewriteResult,
  type ContentRewriteStatus,
  skippedRewrite,
  toRewriteSnapshot,
} from "../../domain/content-rewriter.port";
import {
  ProviderError,
  ProviderNotFoundError,
} from "../../domain/provider.errors";
import { PROVIDER_NAME } from "../../domain/provider.types";
import { ROOM_IMPORT_MODE } from "../../domain/provider-room-import";
import {
  PROVIDER_PROPERTY_STATUS,
  ProviderPropertyEntity,
  type ProviderPropertyStatus,
} from "../../entities/provider-property.entity";
import { AccommodationProviderRegistry } from "../../services/accommodation-provider.registry";
import { ProviderRoomImportService } from "../../services/provider-room-import.service";
import {
  boundingBox,
  DUPLICATE_LIMITS,
  findDuplicates,
  haversineMeters,
  parseLegacyCoordinate,
  toGeoPoint,
} from "../domain/duplicate-detection";
import {
  derivePetsAllowed,
  filterPetFriendly,
  petsSearchFilter,
} from "../domain/pet-facilities";
import {
  buildContentSnapshot,
  canActivate,
  formatCoordinate,
  IMPORT_ELIGIBILITY,
  importEligibility,
  initialPetsSnapshot,
  LEGACY_PROFILE_MODE,
  type PetsSnapshot,
  PROPERTY_ORIGIN,
  PROVIDER_ADMIN_ERROR,
  readContentExtras,
  readPetsSnapshot,
  slugify,
  toPreviousProfileMode,
  uniqueSlug,
} from "../domain/provider-import";
import {
  checkLinkDistance,
  descriptionGaps,
  isEmptyLegacyText,
  isLinkableProfileMode,
  LINK_FILL_TABLE,
  LINK_MAX_DISTANCE_M,
  type LegacyDerivedColumns,
  type LinkCurrentValues,
  type LinkFill,
  type LinkProviderValues,
  mergeAppendedImages,
  planLinkFillRevert,
  planLinkGapFill,
  readAppendedImages,
  readLinkFills,
  readPreviousDerived,
} from "../domain/provider-link";
import { PetFacilityResolver } from "./pet-facility.resolver";
import { ProviderSiteDeletionService } from "./provider-site-deletion.service";

const PROVIDER = PROVIDER_NAME.NUITEE;
const SEARCH_DEFAULT_LIMIT = 25;
const SEARCH_DEFAULT_RADIUS_M = 5000;
const MAX_DUPLICATE_CANDIDATES = 5000;
const SUGGESTED_POBLACIONES = 5;
const POBLACION_SEARCH_RADIUS_DEG = 0.5;
const CONTENT_ROW_LOCK = "FOR UPDATE";

export interface AdminActorRef {
  name: string | null;
}

interface SiteCoordRow {
  id: number;
  name: string | null;
  geolat: string | null;
  geolng: string | null;
  active: string | null;
  profile_mode: string | null;
}

interface SiteRow {
  id: number;
  name: string | null;
  alias_l1: string | null;
  active: string | null;
  profile_mode: string | null;
  premium: number | null;
  user_id: number | null;
}

interface PoblacionRow {
  id: number;
  poblacion: string | null;
  alias_poblacion: string | null;
  id_provincia: number;
  provincia: string | null;
  poblalat?: string | number | null;
  poblalng?: string | number | null;
}

interface CountRow {
  total: number | string;
}

/** Fillable columns of the profile + the jsites2 row id (null = no row). */
interface LinkValuesRow extends LinkCurrentValues {
  sites2_id: number | null;
}

interface LinkRoomsCleanup {
  deleted: number;
  deactivated: number;
  photo_files: string[];
}

const SAFE_COLUMN = /^[a-z0-9_]+$/;

export interface SearchHotelView {
  id: string;
  name: string;
  address: ProviderHotelSummary["address"];
  latitude: number | null;
  longitude: number | null;
  star_rating: number | null;
  pets_allowed: boolean | null;
  main_photo_url: string | null;
  linked_site_id: number | null;
  duplicates: DuplicateMatch[];
}

export interface SuggestedPoblacion {
  id: number;
  poblacion: string;
  id_provincia: number;
  provincia: string;
  distance_km: number;
}

export interface ProviderSiteView {
  site_id: number;
  site_name: string | null;
  site_alias: string | null;
  site_active: boolean;
  profile_mode: string | null;
  provider: string;
  provider_hotel_id: string;
  status: ProviderPropertyStatus;
  origin: string;
  previous_profile_mode: string;
  pets: PetsSnapshot | null;
  can_activate: boolean;
  images_total: number;
  images_imported_at: string | null;
  images_imported_count: number;
  last_synced_at: string | null;
  updated_at: string | null;
  /** Hotel invitation (latest one), null = never invited. */
  invitation: InvitationSummary | null;
  /** Post-publish dog policy change waiting for V4P review. */
  pets_changes_pending: boolean;
  /** v4p_jsites1.user_id is set (a host account owns the profile). */
  claimed: boolean;
  /** v4p rooms of the site (provider rooms + any own room). */
  rooms_count: number;
  /** Case B: jsites2 photo files appended from the provider (idempotency). */
  appended_images: string[];
}

export interface ProviderSiteRoomView {
  id: number;
  name: string;
  is_active: boolean;
  price_per_night: number;
  max_guests: number;
  provider_room_id: string | null;
  /** Remote provider photos (web downloads them to images/jrooms/). */
  photo_urls: string[];
  /** image1..image5 already set (non-empty, in order). */
  images: string[];
  image1: string | null;
  image2: string | null;
  image3: string | null;
  image4: string | null;
  image5: string | null;
  host_edited_fields: string[];
  provider_synced_at: string | null;
}

export interface ProviderSiteDetailView extends ProviderSiteView {
  /** Remote provider photos (admino downloads them, web owns the files). */
  images: { url: string; url_hd: string | null; caption: string | null }[];
  hotel_name: string | null;
  rooms: ProviderSiteRoomView[];
}

/**
 * Admin side of external providers (plan phase 2): search provider hotels,
 * detect duplicates, import (case A) or link (case B) a v4p_jsites1 profile,
 * review pets and publish. Only admino calls it (X-Internal-Key via
 * web/admino/php/admOps_api.php).
 */
@Injectable()
export class ProviderAdminService {
  private readonly logger = new Logger(ProviderAdminService.name);

  constructor(
    @InjectRepository(ProviderPropertyEntity)
    private readonly propertyRepository: Repository<ProviderPropertyEntity>,
    private readonly registry: AccommodationProviderRegistry,
    private readonly legacyDb: LegacyDbService,
    private readonly petFacilities: PetFacilityResolver,
    // Last so existing unit tests keep their positional fakes.
    @InjectRepository(ProviderHostInvitationEntity)
    private readonly invitationRepository?: Repository<ProviderHostInvitationEntity>,
    @Optional()
    private readonly roomImport?: ProviderRoomImportService,
    @Optional()
    @Inject(CONTENT_REWRITER)
    private readonly rewriter?: ContentRewriter,
    @Optional()
    private readonly deletion?: ProviderSiteDeletionService,
  ) {}

  // ---------------------------------------------------------------- search

  async searchHotels(query: SearchProviderHotelsQueryDto): Promise<{
    hotels: SearchHotelView[];
    total: number | null;
    limit: number;
    offset: number;
    /** Rows the provider returned before the local pets post-filter (paging). */
    provider_count: number;
    pets_only: boolean;
    pets_filter_applied: boolean;
    pets_facility_ids: number[];
  }> {
    const hasCoords = query.lat !== undefined && query.lng !== undefined;
    const city = (query.city ?? "").trim();
    const country = (query.country ?? "").trim().toUpperCase();
    // Solo el país es obligatorio (por defecto ES). Ciudad, coordenadas y nombre son filtros opcionales.
    if (country === "") {
      throw new BadRequestException({
        code: PROVIDER_ADMIN_ERROR.INVALID_SEARCH,
        message: "Indica el país.",
      });
    }
    const limit = query.limit ?? SEARCH_DEFAULT_LIMIT;
    const offset = query.offset ?? 0;
    const petsOnly = query.pets_only ?? true;
    const petsResolution = petsOnly ? await this.petFacilities.resolve() : null;
    const petIds = petsResolution?.ids ?? [];
    const petsFilter = petsSearchFilter(petIds);
    const result = await this.callProvider(() =>
      this.registry.get(PROVIDER).searchHotels({
        countryCode: country === "" ? undefined : country,
        cityName: hasCoords || city === "" ? undefined : city,
        latitude: hasCoords ? query.lat : undefined,
        longitude: hasCoords ? query.lng : undefined,
        radius: hasCoords
          ? (query.radius ?? SEARCH_DEFAULT_RADIUS_M)
          : undefined,
        limit,
        offset,
        hotelName: (query.hotel_name ?? "").trim() || undefined,
        ...petsFilter,
      }),
    );

    // Post-filter: rows whose facility list is known and lacks every pets id.
    const found = petsOnly
      ? filterPetFriendly(result.hotels, petIds)
      : result.hotels;
    const linked = await this.linkedSitesByHotel(found.map(hotel => hotel.id));
    const excluded = await this.linkedSiteIds();
    const candidates = await this.duplicateCandidates(found);
    const hotels = found.map(hotel => ({
      id: hotel.id,
      name: hotel.name,
      address: hotel.address,
      latitude: hotel.latitude,
      longitude: hotel.longitude,
      star_rating: hotel.starRating,
      pets_allowed: derivePetsAllowed(hotel, petIds),
      main_photo_url: hotel.mainPhotoUrl,
      linked_site_id: linked.get(hotel.id) ?? null,
      duplicates: linked.has(hotel.id)
        ? []
        : findDuplicates(hotel, candidates, excluded),
    }));
    return {
      hotels,
      total: result.total,
      limit,
      offset,
      provider_count: result.hotels.length,
      pets_only: petsOnly,
      pets_filter_applied: petsOnly && petIds.length > 0,
      pets_facility_ids: petIds,
    };
  }

  async getHotel(hotelId: string): Promise<{
    hotel: ProviderHotel;
    linked_site_id: number | null;
    duplicates: DuplicateMatch[];
    eligibility: string;
    suggested_poblaciones: SuggestedPoblacion[];
  }> {
    const hotel = await this.fetchHotel(hotelId);
    const linked = await this.linkedSitesByHotel([hotel.id]);
    const linkedSiteId = linked.get(hotel.id) ?? null;
    const duplicates =
      linkedSiteId === null
        ? findDuplicates(
            hotel,
            await this.duplicateCandidates([hotel]),
            await this.linkedSiteIds(),
          )
        : [];
    return {
      hotel,
      linked_site_id: linkedSiteId,
      duplicates,
      eligibility: importEligibility(hotel),
      suggested_poblaciones: await this.suggestPoblaciones(hotel),
    };
  }

  // ---------------------------------------------------------------- import (A)

  async importHotel(
    dto: ImportProviderHotelDto,
    actor: AdminActorRef | null,
  ): Promise<{
    imported: boolean;
    site_id: number | null;
    alias: string | null;
    status: ProviderPropertyStatus | null;
    duplicates: DuplicateMatch[];
    needs_pets_review: boolean;
    images_pending: number;
    /** Rooms copied from the provider (null = not attempted / failed). */
    rooms?: RoomImportResult | null;
    /** Claude paraphrase of the descriptions (absent = not attempted). */
    rewrite_status?: ContentRewriteStatus;
  }> {
    await this.assertHotelFree(dto.hotel_id);
    const hotel = await this.fetchHotel(dto.hotel_id);
    const eligibility = this.assertEligible(hotel, dto.force_pets_review);

    const duplicates = findDuplicates(
      hotel,
      await this.duplicateCandidates([hotel]),
      await this.linkedSiteIds(),
    );
    if (duplicates.length > 0 && dto.ignore_duplicates !== true) {
      // Not an error: the admin chooses link (case B) or import anyway.
      return {
        imported: false,
        site_id: null,
        alias: null,
        status: null,
        duplicates,
        needs_pets_review: eligibility !== IMPORT_ELIGIBILITY.OK,
        images_pending: 0,
      };
    }

    const poblacion = await this.findPoblacion(dto.id_poblacion);
    if (
      dto.id_provincia !== undefined &&
      dto.id_provincia !== Number(poblacion.id_provincia)
    ) {
      throw new BadRequestException({
        code: PROVIDER_ADMIN_ERROR.PROVINCIA_MISMATCH,
        message: "La población no pertenece a esa provincia.",
      });
    }

    // Outside the transaction (slow external call); never throws.
    const rewrite = await this.rewriteContent(hotel, { includeHotel: true });
    const now = new Date();
    const result = await this.legacyDb.transaction(async manager => {
      // Re-check inside the transaction (two admins importing at once).
      await this.assertHotelFree(dto.hotel_id, manager);
      const alias = await this.freeAlias(
        slugify((dto.alias ?? "").trim() || hotel.name),
        manager,
      );
      const siteId = await this.insertSite(manager, {
        hotel,
        alias,
        poblacion,
        tipsite: dto.tipsite ?? "",
      });
      await this.insertContent(manager, siteId, hotel, rewrite);
      await this.removeDelisted(manager, hotel.id, siteId);
      await manager.getRepository(ProviderPropertyEntity).insert({
        provider: PROVIDER,
        provider_hotel_id: hotel.id,
        site_id: siteId,
        status: PROVIDER_PROPERTY_STATUS.DRAFT,
        pets_snapshot: initialPetsSnapshot(hotel),
        content_snapshot: buildContentSnapshot(hotel, {
          origin: PROPERTY_ORIGIN.IMPORT,
          previous_profile_mode: LEGACY_PROFILE_MODE.LEGACY,
          linked_at: now.toISOString(),
          linked_by: actor?.name ?? null,
          v4p_rewrite: toRewriteSnapshot(rewrite, now),
        }),
        last_synced_at: now,
      });
      return { siteId, alias };
    });

    this.logger.log(
      `Imported ${PROVIDER} hotel ${hotel.id} as site ${result.siteId} (${actor?.name ?? "admino"})`,
    );
    const rooms = await this.importRoomsSafely(result.siteId, {
      hotel,
      tipsite: dto.tipsite ?? null,
      rewrittenDescriptions: rewrite.roomDescriptions,
    });
    return {
      rewrite_status: rewrite.status,
      imported: true,
      site_id: result.siteId,
      alias: result.alias,
      status: PROVIDER_PROPERTY_STATUS.DRAFT,
      duplicates,
      needs_pets_review: true,
      images_pending: hotel.images.length,
      rooms,
    };
  }

  // ---------------------------------------------------------------- link (B)

  async linkHotel(
    dto: LinkProviderHotelDto,
    actor: AdminActorRef | null,
  ): Promise<{
    linked: boolean;
    requires_confirmation: boolean;
    future_internal_reservations: number;
    site_id: number;
    status: ProviderPropertyStatus | null;
    previous_profile_mode: string | null;
    rooms?: RoomImportResult | null;
    /** Claude paraphrase of the descriptions (absent = not attempted). */
    rewrite_status?: ContentRewriteStatus;
    /** Empty V4P columns filled with provider data (never overwritten). */
    filled_fields?: string[];
    /** Profile <-> hotel distance (null = profile without coordinates). */
    distance_m?: number | null;
  }> {
    const site = await this.findSite(dto.site_id);
    this.assertLinkableMode(site.profile_mode);
    await this.assertSiteFree(site.id);
    await this.assertHotelFree(dto.hotel_id);
    const hotel = await this.fetchHotel(dto.hotel_id);
    this.assertEligible(hotel, dto.force_pets_review);
    const current = await this.linkValues(site.id);
    const distance = this.assertLinkDistance(current, hotel);

    const futureInternal = await this.countFutureReservations(
      site.id,
      "internal",
    );
    if (futureInternal > 0 && dto.confirm !== true) {
      return {
        linked: false,
        requires_confirmation: true,
        future_internal_reservations: futureInternal,
        site_id: site.id,
        status: null,
        previous_profile_mode: site.profile_mode,
      };
    }

    // Case B keeps the site texts (SEO): the hotel description is paraphrased
    // only when a V4P description is empty (gap fill), and rooms only when
    // they will be created (the site has none yet).
    const hasRooms = await this.siteHasRooms(site.id);
    const gaps = descriptionGaps(current);
    const fillsText =
      (gaps.short || gaps.long) && !isEmptyLegacyText(hotel.description);
    const rewrite =
      hasRooms && !fillsText
        ? skippedRewrite("site_has_rooms")
        : await this.rewriteContent(hotel, {
            includeHotel: fillsText,
            includeRooms: !hasRooms,
          });
    const now = new Date();
    const linked = await this.legacyDb.transaction(async manager => {
      const locked = await this.lockSite(manager, site.id);
      this.assertLinkableMode(locked.profile_mode);
      await this.assertSiteFree(site.id, manager);
      await this.assertHotelFree(hotel.id, manager);
      const previousMode = toPreviousProfileMode(locked.profile_mode);
      // Gap fill on the locked values (never overwrites a V4P value).
      const lockedValues = await this.linkValues(site.id, manager);
      const fills = planLinkGapFill(
        lockedValues,
        this.linkProviderValues(hotel, rewrite),
      );
      await this.writeLinkFills(manager, site.id, lockedValues.sites2_id, fills);
      const previousDerived = hasRooms
        ? undefined
        : await this.legacyDerived(manager, site.id);
      await this.legacyDb.query(
        `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES1)}
         SET profile_mode = ? WHERE id = ? AND customer = ?`,
        [LEGACY_PROFILE_MODE.PROVIDER, site.id, LEGACY_CUSTOMER],
        manager,
      );
      await this.removeDelisted(manager, hotel.id, site.id);
      await manager.getRepository(ProviderPropertyEntity).insert({
        provider: PROVIDER,
        provider_hotel_id: hotel.id,
        site_id: site.id,
        status: PROVIDER_PROPERTY_STATUS.DRAFT,
        pets_snapshot: initialPetsSnapshot(hotel),
        content_snapshot: buildContentSnapshot(hotel, {
          origin: PROPERTY_ORIGIN.LINK,
          previous_profile_mode: previousMode,
          linked_at: now.toISOString(),
          linked_by: actor?.name ?? null,
          v4p_rewrite: toRewriteSnapshot(rewrite, now),
          v4p_filled: fills,
          v4p_appended_images: [],
          ...(previousDerived ? { v4p_previous_derived: previousDerived } : {}),
        }),
        last_synced_at: now,
      });
      return { previousMode, fills };
    });

    this.logger.log(
      `Linked ${PROVIDER} hotel ${hotel.id} to site ${site.id} (was ${linked.previousMode}; ${futureInternal} future internal reservations; distance ${distance.distance_m ?? "?"} m; filled ${linked.fills.map(fill => fill.column).join(",") || "-"})`,
    );
    // Case B: rooms only when the site has none (never mixed with own rooms;
    // the import plan skips sites with their own rooms).
    const rooms = await this.importRoomsSafely(site.id, {
      hotel,
      rewrittenDescriptions: rewrite.roomDescriptions,
    });
    return {
      rooms,
      rewrite_status: rewrite.status,
      linked: true,
      requires_confirmation: false,
      future_internal_reservations: futureInternal,
      site_id: site.id,
      status: PROVIDER_PROPERTY_STATUS.DRAFT,
      previous_profile_mode: linked.previousMode,
      filled_fields: linked.fills.map(fill => fill.column),
      distance_m: distance.distance_m,
    };
  }

  private assertLinkableMode(mode: string | null): void {
    if (!isLinkableProfileMode(mode)) {
      throw new ConflictException({
        code: PROVIDER_ADMIN_ERROR.SITE_NOT_LEGACY,
        message: `Solo se pueden vincular fichas en modo legacy (esta está en modo ${mode}).`,
      });
    }
  }

  private assertLinkDistance(
    current: LinkCurrentValues,
    hotel: ProviderHotel,
  ): ReturnType<typeof checkLinkDistance> {
    const distance = checkLinkDistance(current, hotel);
    if (!distance.allowed) {
      const km = Math.round((distance.distance_m ?? 0) / 100) / 10;
      throw new UnprocessableEntityException({
        code: PROVIDER_ADMIN_ERROR.SITE_TOO_FAR,
        message: `La ficha está a ${km} km del hotel (máximo ${LINK_MAX_DISTANCE_M / 1000} km): no parece el mismo alojamiento.`,
        distance_m: distance.distance_m,
      });
    }
    return distance;
  }

  /** geolat/geolng (jsites1) + descriptions of the first jsites2 row. */
  private async linkValues(
    siteId: number,
    manager?: EntityManager,
  ): Promise<LinkValuesRow> {
    const lock = manager ? ` ${CONTENT_ROW_LOCK}` : "";
    const site = await this.legacyDb.queryOne<{
      geolat: string | null;
      geolng: string | null;
    }>(
      `SELECT geolat, geolng FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE id = ? AND customer = ?${lock}`,
      [siteId, LEGACY_CUSTOMER],
      manager,
    );
    const content = await this.legacyDb.queryOne<{
      id: number;
      description1_l1: string | null;
      description2_l1: string | null;
    }>(
      `SELECT id, description1_l1, description2_l1
       FROM ${legacyTableSql(LEGACY_TABLE.SITES2)}
       WHERE customer = ? AND idback = ? ORDER BY id ASC LIMIT 1${lock}`,
      [LEGACY_CUSTOMER, siteId],
      manager,
    );
    return {
      geolat: site?.geolat ?? null,
      geolng: site?.geolng ?? null,
      description1_l1: content?.description1_l1 ?? null,
      description2_l1: content?.description2_l1 ?? null,
      sites2_id: content ? Number(content.id) : null,
    };
  }

  /** Provider values mapped exactly like case A (insertSite/insertContent). */
  private linkProviderValues(
    hotel: ProviderHotel,
    rewrite: ContentRewriteResult,
  ): LinkProviderValues {
    const hasText = !isEmptyLegacyText(hotel.description);
    const short =
      rewrite.shortDescription ??
      truncatePlain(htmlToPlainText(hotel.description), SHORT_DESCRIPTION_MAX);
    const long = rewrite.longDescription ?? sanitizeRichText(hotel.description);
    const point = toGeoPoint(hotel.latitude, hotel.longitude);
    return {
      geolat: point ? formatCoordinate(point.latitude) : null,
      geolng: point ? formatCoordinate(point.longitude) : null,
      description1_l1: hasText && short !== "" ? escapeHtmlText(short) : null,
      description2_l1: hasText && long !== "" ? long : null,
    };
  }

  /** Writes planned fills (jsites2 row created when the profile has none). */
  private async writeLinkFills(
    manager: EntityManager,
    siteId: number,
    sites2Id: number | null,
    fills: readonly LinkFill[],
  ): Promise<void> {
    const byTable = (table: string) =>
      fills.filter(
        fill => fill.table === table && SAFE_COLUMN.test(fill.column),
      );
    const sites1 = byTable(LINK_FILL_TABLE.SITES1);
    if (sites1.length > 0) {
      await this.legacyDb.query(
        `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES1)}
         SET ${sites1.map(fill => `\`${fill.column}\` = ?`).join(", ")}
         WHERE id = ? AND customer = ?`,
        [...sites1.map(fill => fill.value), siteId, LEGACY_CUSTOMER],
        manager,
      );
    }
    const sites2 = byTable(LINK_FILL_TABLE.SITES2);
    if (sites2.length === 0) {
      return;
    }
    if (sites2Id === null) {
      await this.legacyDb.query(
        `INSERT INTO ${legacyTableSql(LEGACY_TABLE.SITES2)}
           (customer, idback, ${sites2.map(fill => `\`${fill.column}\``).join(", ")})
         VALUES (?, ?, ${sites2.map(() => "?").join(", ")})`,
        [LEGACY_CUSTOMER, siteId, ...sites2.map(fill => fill.value)],
        manager,
      );
      return;
    }
    await this.legacyDb.query(
      `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES2)}
       SET ${sites2.map(fill => `\`${fill.column}\` = ?`).join(", ")}
       WHERE id = ? AND customer = ?`,
      [...sites2.map(fill => fill.value), sites2Id, LEGACY_CUSTOMER],
      manager,
    );
  }

  /** jsites1 precio/capacity/rooms/baños (the room import rewrites them). */
  private async legacyDerived(
    manager: EntityManager,
    siteId: number,
  ): Promise<LegacyDerivedColumns | undefined> {
    const row = await this.legacyDb.queryOne<Record<string, unknown>>(
      `SELECT precio, capacity, rooms, \`baños\` AS banos
       FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE id = ? AND customer = ?`,
      [siteId, LEGACY_CUSTOMER],
      manager,
    );
    if (!row) {
      return undefined;
    }
    const text = (value: unknown): string =>
      value === null || value === undefined ? "" : String(value);
    return {
      precio: text(row.precio),
      capacity: text(row.capacity),
      rooms: text(row.rooms),
      banos: text(row.banos),
    };
  }

  // ---------------------------------------------------------------- sites

  async listSites(status?: string): Promise<ProviderSiteView[]> {
    const properties = await this.propertyRepository.find({
      where: {
        provider: PROVIDER,
        ...(status ? { status: status as ProviderPropertyStatus } : {}),
      },
      order: { updated_at: "DESC" },
      take: 500,
    });
    const siteIds = properties.map(row => row.site_id);
    const sites = await this.sitesById(siteIds);
    const invitations = await this.latestInvitations(siteIds);
    const roomCounts = await this.roomCounts(siteIds);
    return properties.map(row =>
      this.toSiteView(
        row,
        sites.get(row.site_id) ?? null,
        invitations.get(Number(row.site_id)) ?? null,
        roomCounts.get(Number(row.site_id)) ?? 0,
      ),
    );
  }

  async getSite(siteId: number): Promise<ProviderSiteDetailView> {
    const property = await this.findProperty(siteId);
    const sites = await this.sitesById([siteId]);
    const invitations = await this.latestInvitations([siteId]);
    const rooms = await this.siteRooms(siteId);
    const view = this.toSiteView(
      property,
      sites.get(siteId) ?? null,
      invitations.get(siteId) ?? null,
      rooms.length,
    );
    const content = property.content_snapshot as Partial<ProviderHotel> | null;
    const images = Array.isArray(content?.images) ? content.images : [];
    return {
      ...view,
      hotel_name: typeof content?.name === "string" ? content.name : null,
      images: images
        .filter(image => typeof image.url === "string" && image.url !== "")
        .map(image => ({
          url: image.url,
          url_hd: image.urlHd ?? null,
          caption: image.caption ?? null,
        })),
      rooms,
    };
  }

  // ---------------------------------------------------------------- rooms

  /** Admin re-run of the room import (idempotent, existing sites). */
  async importRooms(siteId: number): Promise<RoomImportResult> {
    await this.findProperty(siteId);
    if (!this.roomImport) {
      throw new ServiceUnavailableException("room import unavailable");
    }
    const importer = this.roomImport;
    return this.callProvider(() =>
      importer.importForSite(siteId, { mode: ROOM_IMPORT_MODE.IMPORT }),
    );
  }

  /** web downloaded the room photos: file names -> image1..image5. */
  async markRoomImagesImported(
    siteId: number,
    roomId: number,
    dto: RoomImagesImportedDto,
  ): Promise<ProviderSiteDetailView> {
    await this.findProperty(siteId);
    const repository =
      this.propertyRepository.manager.getRepository(RoomEntity);
    const room = await repository.findOne({
      where: { id: roomId, site_id: siteId },
    });
    if (!room) {
      throw new NotFoundException(`room ${roomId} not found in site ${siteId}`);
    }
    const files = dto.files.map(file => file.trim());
    const slot = (index: number): string | undefined => {
      const file = files[index];
      return file === undefined || file === ""
        ? (null as unknown as undefined)
        : file;
    };
    await repository.update(roomId, {
      image1: slot(0),
      image2: slot(1),
      image3: slot(2),
      image4: slot(3),
      image5: slot(4),
    });
    return this.getSite(siteId);
  }

  private async importRoomsSafely(
    siteId: number,
    options: {
      hotel: ProviderHotel;
      tipsite?: string | null;
      rewrittenDescriptions?: ReadonlyMap<string, string>;
    },
  ): Promise<RoomImportResult | null> {
    if (!this.roomImport) {
      return null;
    }
    try {
      return await this.roomImport.importForSite(siteId, {
        mode: ROOM_IMPORT_MODE.IMPORT,
        hotel: options.hotel,
        tipsite: options.tipsite ?? null,
        rewrittenDescriptions: options.rewrittenDescriptions,
      });
    } catch (error) {
      // The profile is linked anyway: the admin re-runs rooms/import.
      this.logger.error(
        `Room import failed for site ${siteId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async roomCounts(
    siteIds: readonly number[],
  ): Promise<Map<number, number>> {
    const map = new Map<number, number>();
    if (siteIds.length === 0) {
      return map;
    }
    const rows = await this.propertyRepository.manager
      .getRepository(RoomEntity)
      .createQueryBuilder("r")
      .select("r.site_id", "site_id")
      .addSelect("COUNT(*)", "total")
      .where("r.site_id IN (:...ids)", { ids: [...siteIds] })
      .groupBy("r.site_id")
      .getRawMany();
    for (const row of rows) {
      map.set(Number(row.site_id), Number(row.total));
    }
    return map;
  }

  private async siteRooms(siteId: number): Promise<ProviderSiteRoomView[]> {
    const rooms = await this.propertyRepository.manager
      .getRepository(RoomEntity)
      .find({
        where: { site_id: siteId },
        order: { sort_order: "ASC", id: "ASC" },
      });
    return rooms.map(room => ({
      id: room.id,
      name: room.name,
      is_active: Boolean(room.is_active),
      price_per_night: Number(room.price_per_night),
      max_guests: Number(room.max_guests),
      provider_room_id: room.provider_room_id ?? null,
      photo_urls: room.provider_room_json?.photo_urls ?? [],
      images: [
        room.image1,
        room.image2,
        room.image3,
        room.image4,
        room.image5,
      ].filter(
        (file): file is string => typeof file === "string" && file !== "",
      ),
      image1: room.image1 || null,
      image2: room.image2 || null,
      image3: room.image3 || null,
      image4: room.image4 || null,
      image5: room.image5 || null,
      host_edited_fields: room.host_edited_fields ?? [],
      provider_synced_at: toIso(room.provider_synced_at ?? null),
    }));
  }

  async updateStatus(
    siteId: number,
    dto: UpdateProviderStatusDto,
    actor: AdminActorRef | null,
  ): Promise<ProviderSiteView> {
    await this.legacyDb.transaction(manager =>
      this.applyStatus(manager, siteId, dto.status),
    );
    this.logger.log(
      `Provider site ${siteId} -> ${dto.status} (${actor?.name ?? "admino"})`,
    );
    return this.getSite(siteId);
  }

  /**
   * Status change inside the caller's transaction (also used by the hotel
   * claim approval, provider-claims). Same gates for every caller: provider
   * mode, and pets reviewed + allowed before publishing.
   */
  async applyStatus(
    manager: EntityManager,
    siteId: number,
    status: ProviderPropertyStatus,
  ): Promise<void> {
    const property = await this.findProperty(siteId, manager);
    const site = await this.lockSite(manager, siteId);
    if (site.profile_mode !== LEGACY_PROFILE_MODE.PROVIDER) {
      throw new ConflictException({
        code: PROVIDER_ADMIN_ERROR.NOT_IN_PROVIDER_MODE,
        message: "El alojamiento ya no está vinculado al proveedor.",
      });
    }
    if (
      status === PROVIDER_PROPERTY_STATUS.ACTIVE &&
      !canActivate(readPetsSnapshot(property.pets_snapshot))
    ) {
      throw new UnprocessableEntityException({
        code: PROVIDER_ADMIN_ERROR.PETS_REVIEW_REQUIRED,
        message:
          "Revisa y guarda la política de perros (admitidos) antes de publicar.",
      });
    }
    const origin = readContentExtras(property.content_snapshot).origin;
    // Case A owns its profile: publishing shows it, delisting hides it.
    // Case B profiles keep their own visibility (they existed before).
    if (origin === PROPERTY_ORIGIN.IMPORT) {
      if (status === PROVIDER_PROPERTY_STATUS.ACTIVE) {
        await this.setSiteActive(manager, siteId, true);
      } else if (status === PROVIDER_PROPERTY_STATUS.DELISTED) {
        await this.setSiteActive(manager, siteId, false);
      }
    }
    await manager
      .getRepository(ProviderPropertyEntity)
      .update(property.id, { status });
  }

  async updatePets(
    siteId: number,
    dto: UpdateProviderPetsDto,
    actor: AdminActorRef | null,
  ): Promise<ProviderSiteView> {
    const text = htmlToPlainText(dto.text);
    if (dto.reviewed && dto.allowed && text.length < 10) {
      throw new BadRequestException({
        code: PROVIDER_ADMIN_ERROR.PETS_POLICY_UNREADABLE,
        message: "Escribe la política de perros que verá el viajero.",
      });
    }
    await this.legacyDb.transaction(async manager => {
      const property = await this.findProperty(siteId, manager);
      const previous =
        readPetsSnapshot(property.pets_snapshot) ??
        initialPetsSnapshot({
          petsAllowed: null,
          petPolicy: {
            allowed: null,
            fee: null,
            feeAmountCents: null,
            feeCurrency: null,
            feeBasis: null,
            weightLimit: null,
            terms: null,
            text: null,
          },
        });
      const next: PetsSnapshot = {
        ...previous,
        petsAllowed: dto.allowed,
        petPolicy: {
          allowed: dto.allowed,
          fee: dto.fee ?? null,
          feeAmountCents: dto.fee_amount_cents ?? null,
          feeCurrency: dto.fee_currency ? dto.fee_currency.toUpperCase() : null,
          feeBasis: emptyToNull(dto.fee_basis),
          weightLimit: emptyToNull(dto.weight_limit),
          terms: emptyToNull(dto.terms ? htmlToPlainText(dto.terms) : null),
          text: text === "" ? null : text,
        },
        reviewed: dto.reviewed,
        reviewed_at: dto.reviewed ? new Date().toISOString() : null,
        reviewed_by: dto.reviewed ? (actor?.name ?? "admino") : null,
      };
      const changes: Partial<ProviderPropertyEntity> = { pets_snapshot: next };
      // Never keep selling a hotel whose pets policy no longer allows dogs.
      if (
        property.status === PROVIDER_PROPERTY_STATUS.ACTIVE &&
        !canActivate(next)
      ) {
        changes.status = PROVIDER_PROPERTY_STATUS.PAUSED;
      }
      await manager
        .getRepository(ProviderPropertyEntity)
        .update(property.id, changes);
    });
    return this.getSite(siteId);
  }

  async unlink(
    siteId: number,
    dto: UnlinkProviderSiteDto,
    actor: AdminActorRef | null,
  ): Promise<{
    unlinked: boolean;
    requires_confirmation: boolean;
    future_provider_reservations: number;
    restored_profile_mode: string | null;
    /** Case B: filled columns cleared (still equal to the provider value). */
    reverted_fields?: string[];
    /** Case B: jsites2 files appended from the provider (web removes them). */
    v4p_appended_images?: string[];
    /** Case B: rooms created by the link deleted / deactivated (reservations). */
    rooms_deleted?: number;
    rooms_deactivated?: number;
    /** rooms.image1..5 of the deleted rooms (web deletes images/jrooms/). */
    room_photo_files?: string[];
  }> {
    const property = await this.findProperty(siteId);
    const futureProvider = await this.countFutureReservations(
      siteId,
      property.provider,
    );
    if (futureProvider > 0 && dto.confirm !== true) {
      return {
        unlinked: false,
        requires_confirmation: true,
        future_provider_reservations: futureProvider,
        restored_profile_mode: null,
      };
    }
    const extras = readContentExtras(property.content_snapshot);
    const restored = extras.previous_profile_mode;
    const result = await this.legacyDb.transaction(async manager => {
      const site = await this.lockSite(manager, siteId);
      if (site.profile_mode === LEGACY_PROFILE_MODE.PROVIDER) {
        await this.legacyDb.query(
          `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES1)}
           SET profile_mode = ? WHERE id = ? AND customer = ?`,
          [restored, siteId, LEGACY_CUSTOMER],
          manager,
        );
      }
      // An imported profile has no host behind it: hide it.
      if (extras.origin === PROPERTY_ORIGIN.IMPORT) {
        await this.setSiteActive(manager, siteId, false);
        await manager
          .getRepository(ProviderPropertyEntity)
          .update(property.id, { status: PROVIDER_PROPERTY_STATUS.DELISTED });
        return null;
      }
      // Case B: undo what the link added to the existing profile.
      const fresh = await this.findProperty(siteId, manager);
      const snapshot = fresh.content_snapshot;
      const reverted = await this.revertLinkFills(
        manager,
        siteId,
        readLinkFills(snapshot),
      );
      const appended = readAppendedImages(snapshot);
      const rooms = await this.cleanupLinkRooms(
        manager,
        siteId,
        readPreviousDerived(snapshot),
      );
      const content =
        typeof snapshot === "object" && snapshot !== null
          ? (snapshot as Record<string, unknown>)
          : {};
      await manager.getRepository(ProviderPropertyEntity).update(fresh.id, {
        status: PROVIDER_PROPERTY_STATUS.DELISTED,
        // Cleared so a second unlink does not repeat the revert.
        content_snapshot: {
          ...content,
          v4p_filled: [],
          v4p_appended_images: [],
          v4p_unlinked_at: new Date().toISOString(),
          v4p_unlink_reverted: reverted,
          v4p_unlink_removed_images: appended,
        },
      });
      return { reverted, appended, rooms };
    });
    this.logger.log(
      `Unlinked provider site ${siteId} -> ${restored} (${actor?.name ?? "admino"}; ${futureProvider} future provider reservations${result ? `; reverted ${result.reverted.join(",") || "-"}; rooms -${result.rooms.deleted} off ${result.rooms.deactivated}; images ${result.appended.length}` : ""})`,
    );
    return {
      unlinked: true,
      requires_confirmation: false,
      future_provider_reservations: futureProvider,
      restored_profile_mode: restored,
      ...(result
        ? {
            reverted_fields: result.reverted,
            v4p_appended_images: result.appended,
            rooms_deleted: result.rooms.deleted,
            rooms_deactivated: result.rooms.deactivated,
            room_photo_files: result.rooms.photo_files,
          }
        : {}),
    };
  }

  /** Clears filled columns whose value is still the one the link wrote. */
  private async revertLinkFills(
    manager: EntityManager,
    siteId: number,
    fills: readonly LinkFill[],
  ): Promise<string[]> {
    if (fills.length === 0) {
      return [];
    }
    const values = await this.linkValues(siteId, manager);
    const current: Record<string, unknown> = {
      [`${LINK_FILL_TABLE.SITES1}.geolat`]: values.geolat,
      [`${LINK_FILL_TABLE.SITES1}.geolng`]: values.geolng,
      [`${LINK_FILL_TABLE.SITES2}.description1_l1`]: values.description1_l1,
      [`${LINK_FILL_TABLE.SITES2}.description2_l1`]: values.description2_l1,
    };
    const reverts = planLinkFillRevert(fills, current).filter(
      fill => fill.table !== LINK_FILL_TABLE.SITES2 || values.sites2_id !== null,
    );
    await this.writeLinkFills(manager, siteId, values.sites2_id, reverts);
    return reverts.map(fill => fill.column);
  }

  /**
   * Rooms the link created (provider_room_id set; case B only imports rooms
   * when the site had none): deleted when they have no reservations, else
   * deactivated (money history is never deleted). Then jsites1
   * precio/capacity/rooms/baños: the stored pre-link values when no active
   * room remains, else recomputed like the room import.
   */
  private async cleanupLinkRooms(
    manager: EntityManager,
    siteId: number,
    previousDerived: LegacyDerivedColumns | null,
  ): Promise<LinkRoomsCleanup> {
    const repository = manager.getRepository(RoomEntity);
    const rooms = await repository.find({
      where: { site_id: siteId, provider_room_id: Not(IsNull()) },
      select: { id: true },
    });
    const out: LinkRoomsCleanup = {
      deleted: 0,
      deactivated: 0,
      photo_files: [],
    };
    if (rooms.length === 0) {
      return out;
    }
    const ids = rooms.map(room => Number(room.id));
    const booked = await this.legacyDb.query<{ room_id: number }>(
      `SELECT DISTINCT room_id FROM reservations
       WHERE site_id = ? AND room_id IN (?)`,
      [siteId, ids],
      manager,
    );
    const bookedIds = new Set(booked.map(row => Number(row.room_id)));
    const free = this.deletion ? ids.filter(id => !bookedIds.has(id)) : [];
    const keep = ids.filter(id => !free.includes(id));
    if (free.length > 0 && this.deletion) {
      out.photo_files = await this.deletion.removeRooms(manager, siteId, free);
      out.deleted = free.length;
    }
    if (keep.length > 0) {
      await repository.update({ id: In(keep) }, { is_active: false });
      out.deactivated = keep.length;
    }
    const active = await repository.count({
      where: { site_id: siteId, is_active: true },
    });
    if (previousDerived && active === 0) {
      await this.legacyDb.query(
        `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES1)}
         SET \`precio\` = ?, \`capacity\` = ?, \`rooms\` = ?, \`baños\` = ?
         WHERE id = ? AND customer = ?`,
        [
          previousDerived.precio,
          previousDerived.capacity,
          previousDerived.rooms,
          previousDerived.banos,
          siteId,
          LEGACY_CUSTOMER,
        ],
        manager,
      );
    } else if (this.roomImport) {
      await this.roomImport.syncLegacyDerivedColumns(manager, siteId);
    }
    return out;
  }

  async markImagesImported(
    siteId: number,
    dto: ImagesImportedDto,
  ): Promise<ProviderSiteView> {
    const property = await this.findProperty(siteId);
    const content =
      typeof property.content_snapshot === "object" &&
      property.content_snapshot !== null
        ? (property.content_snapshot as Record<string, unknown>)
        : {};
    // Case B append mode: the appended file names (removed on unlink).
    const appended =
      dto.files && dto.files.length > 0
        ? mergeAppendedImages(readAppendedImages(content), dto.files)
        : null;
    await this.propertyRepository.update(property.id, {
      content_snapshot: {
        ...content,
        images_imported_at: new Date().toISOString(),
        images_imported_count: appended ? appended.length : dto.count,
        ...(appended ? { v4p_appended_images: appended } : {}),
      },
    });
    return this.getSite(siteId);
  }

  // ---------------------------------------------------------------- helpers

  private async callProvider<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      if (error instanceof ProviderNotFoundError) {
        throw new NotFoundException({
          code: PROVIDER_ADMIN_ERROR.PROVIDER_HOTEL_NOT_FOUND,
          message: "El proveedor no tiene ese hotel.",
        });
      }
      if (error instanceof ProviderError) {
        this.logger.warn(
          `Provider admin call failed: ${error.name} ${error.code} ${error.message}`,
        );
        throw new ServiceUnavailableException({
          code: PROVIDER_ADMIN_ERROR.PROVIDER_UNAVAILABLE,
          message: "El proveedor no responde. Inténtalo más tarde.",
        });
      }
      throw error;
    }
  }

  private fetchHotel(hotelId: string): Promise<ProviderHotel> {
    return this.callProvider(() =>
      this.registry.get(PROVIDER).getHotel(hotelId),
    );
  }

  private assertEligible(
    hotel: ProviderHotel,
    forcePetsReview: boolean | undefined,
  ): string {
    const eligibility = importEligibility(hotel);
    if (eligibility === IMPORT_ELIGIBILITY.PETS_NOT_ALLOWED) {
      throw new UnprocessableEntityException({
        code: PROVIDER_ADMIN_ERROR.PETS_NOT_ALLOWED,
        message: "El proveedor indica que el hotel no admite mascotas.",
      });
    }
    if (
      eligibility === IMPORT_ELIGIBILITY.NEEDS_PETS_REVIEW &&
      forcePetsReview !== true
    ) {
      throw new UnprocessableEntityException({
        code: PROVIDER_ADMIN_ERROR.PETS_POLICY_UNREADABLE,
        message:
          "El hotel no tiene una política de mascotas legible. Marca la revisión manual para importarlo.",
      });
    }
    return eligibility;
  }

  /** Active links (delisted rows do not count). */
  private async linkedSitesByHotel(
    hotelIds: readonly string[],
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (hotelIds.length === 0) {
      return map;
    }
    const rows = await this.propertyRepository
      .createQueryBuilder("p")
      .select(["p.provider_hotel_id", "p.site_id"])
      .where("p.provider = :provider", { provider: PROVIDER })
      .andWhere("p.provider_hotel_id IN (:...ids)", { ids: [...hotelIds] })
      .andWhere("p.status <> :delisted", {
        delisted: PROVIDER_PROPERTY_STATUS.DELISTED,
      })
      .getMany();
    for (const row of rows) {
      map.set(row.provider_hotel_id, row.site_id);
    }
    return map;
  }

  private async linkedSiteIds(): Promise<Set<number>> {
    const rows = await this.propertyRepository.find({
      select: { site_id: true },
      where: { status: Not(PROVIDER_PROPERTY_STATUS.DELISTED) },
    });
    return new Set(rows.map(row => Number(row.site_id)));
  }

  /** jsites1 rows with coordinates around the given hotels (any status). */
  private async duplicateCandidates(
    hotels: readonly { latitude: number | null; longitude: number | null }[],
  ): Promise<DuplicateCandidate[]> {
    const points = hotels
      .map(hotel => toGeoPoint(hotel.latitude, hotel.longitude))
      .filter((point): point is GeoPoint => point !== null);
    const box = boundingBox(points, DUPLICATE_LIMITS.MAX_DISTANCE_M);
    if (!box) {
      return [];
    }
    // geolat/geolng are TEXT: only plain decimals are cast (others skipped).
    const rows = await this.legacyDb.query<SiteCoordRow>(
      `SELECT id, name, geolat, geolng, active, profile_mode
       FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE customer = ?
         AND geolat REGEXP '^-?[0-9]{1,3}([.][0-9]+)?$'
         AND geolng REGEXP '^-?[0-9]{1,3}([.][0-9]+)?$'
         AND CAST(geolat AS DECIMAL(12,8)) BETWEEN ? AND ?
         AND CAST(geolng AS DECIMAL(12,8)) BETWEEN ? AND ?
       LIMIT ${MAX_DUPLICATE_CANDIDATES}`,
      [LEGACY_CUSTOMER, box.minLat, box.maxLat, box.minLng, box.maxLng],
    );
    const candidates: DuplicateCandidate[] = [];
    for (const row of rows) {
      const latitude = parseLegacyCoordinate(row.geolat);
      const longitude = parseLegacyCoordinate(row.geolng);
      if (latitude === null || longitude === null) {
        continue;
      }
      candidates.push({
        siteId: Number(row.id),
        name: String(row.name ?? ""),
        latitude,
        longitude,
        active: isActiveFlag(row.active),
        profileMode: String(row.profile_mode ?? LEGACY_PROFILE_MODE.LEGACY),
      });
    }
    return candidates;
  }

  /** Nearest poblaciones to the hotel (helps the admin pick id_poblacion). */
  private async suggestPoblaciones(
    hotel: ProviderHotel,
  ): Promise<SuggestedPoblacion[]> {
    const origin = toGeoPoint(hotel.latitude, hotel.longitude);
    if (!origin) {
      return [];
    }
    const lat = origin.latitude;
    const lng = origin.longitude;
    const rows = await this.legacyDb.query<PoblacionRow>(
      `SELECT p.id, p.poblacion, p.id_provincia, p.poblalat, p.poblalng,
              pr.provincia
       FROM ${legacyTableSql(LEGACY_TABLE.POBLACIONES)} p
       LEFT JOIN ${legacyTableSql(LEGACY_TABLE.PROVINCIAS)} pr ON pr.id = p.id_provincia
       WHERE p.poblalat BETWEEN ? AND ? AND p.poblalng BETWEEN ? AND ?
       LIMIT 500`,
      [
        lat - POBLACION_SEARCH_RADIUS_DEG,
        lat + POBLACION_SEARCH_RADIUS_DEG,
        lng - POBLACION_SEARCH_RADIUS_DEG,
        lng + POBLACION_SEARCH_RADIUS_DEG,
      ],
    );
    return rows
      .map(row => ({
        row,
        distance: haversineMeters(
          { latitude: lat, longitude: lng },
          {
            latitude: Number(row.poblalat),
            longitude: Number(row.poblalng),
          },
        ),
      }))
      .filter(item => Number.isFinite(item.distance))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, SUGGESTED_POBLACIONES)
      .map(({ row, distance }) => ({
        id: Number(row.id),
        poblacion: String(row.poblacion ?? ""),
        id_provincia: Number(row.id_provincia),
        provincia: String(row.provincia ?? ""),
        distance_km: Math.round(distance / 100) / 10,
      }));
  }

  private async findPoblacion(id: number): Promise<PoblacionRow> {
    const row = await this.legacyDb.queryOne<PoblacionRow>(
      `SELECT p.id, p.poblacion, p.alias_poblacion, p.id_provincia, pr.provincia
       FROM ${legacyTableSql(LEGACY_TABLE.POBLACIONES)} p
       LEFT JOIN ${legacyTableSql(LEGACY_TABLE.PROVINCIAS)} pr ON pr.id = p.id_provincia
       WHERE p.id = ?`,
      [id],
    );
    if (!row) {
      throw new BadRequestException({
        code: PROVIDER_ADMIN_ERROR.POBLACION_NOT_FOUND,
        message: "La población no existe.",
      });
    }
    return row;
  }

  private async findSite(siteId: number): Promise<SiteRow> {
    const row = await this.legacyDb.queryOne<SiteRow>(
      `SELECT id, name, alias_l1, active, profile_mode, premium, user_id
       FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE id = ? AND customer = ?`,
      [siteId, LEGACY_CUSTOMER],
    );
    if (!row) {
      throw new NotFoundException({
        code: PROVIDER_ADMIN_ERROR.SITE_NOT_FOUND,
        message: "El alojamiento no existe.",
      });
    }
    return row;
  }

  private async lockSite(
    manager: EntityManager,
    siteId: number,
  ): Promise<SiteRow> {
    const row = await this.legacyDb.queryOne<SiteRow>(
      `SELECT id, name, alias_l1, active, profile_mode, premium, user_id
       FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE id = ? AND customer = ? ${CONTENT_ROW_LOCK}`,
      [siteId, LEGACY_CUSTOMER],
      manager,
    );
    if (!row) {
      throw new NotFoundException({
        code: PROVIDER_ADMIN_ERROR.SITE_NOT_FOUND,
        message: "El alojamiento no existe.",
      });
    }
    return row;
  }

  private async sitesById(
    ids: readonly number[],
  ): Promise<Map<number, SiteRow>> {
    const map = new Map<number, SiteRow>();
    if (ids.length === 0) {
      return map;
    }
    const rows = await this.legacyDb.query<SiteRow>(
      `SELECT id, name, alias_l1, active, profile_mode, premium, user_id
       FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE customer = ? AND id IN (?)`,
      [LEGACY_CUSTOMER, [...ids]],
    );
    for (const row of rows) {
      map.set(Number(row.id), row);
    }
    return map;
  }

  private async findProperty(
    siteId: number,
    manager?: EntityManager,
  ): Promise<ProviderPropertyEntity> {
    const repository = manager
      ? manager.getRepository(ProviderPropertyEntity)
      : this.propertyRepository;
    const property = await repository.findOne({
      where: { site_id: siteId, provider: PROVIDER },
    });
    if (!property) {
      throw new NotFoundException({
        code: PROVIDER_ADMIN_ERROR.PROPERTY_NOT_FOUND,
        message: "Este alojamiento no está vinculado al proveedor.",
      });
    }
    return property;
  }

  private async assertHotelFree(
    hotelId: string,
    manager?: EntityManager,
  ): Promise<void> {
    const repository = manager
      ? manager.getRepository(ProviderPropertyEntity)
      : this.propertyRepository;
    const existing = await repository.findOne({
      where: {
        provider: PROVIDER,
        provider_hotel_id: hotelId,
        status: Not(PROVIDER_PROPERTY_STATUS.DELISTED),
      },
    });
    if (existing) {
      throw new ConflictException({
        code: PROVIDER_ADMIN_ERROR.HOTEL_ALREADY_LINKED,
        message: `Este hotel ya está vinculado al alojamiento #${existing.site_id}.`,
        site_id: existing.site_id,
      });
    }
  }

  private async assertSiteFree(
    siteId: number,
    manager?: EntityManager,
  ): Promise<void> {
    const repository = manager
      ? manager.getRepository(ProviderPropertyEntity)
      : this.propertyRepository;
    const existing = await repository.findOne({
      where: {
        site_id: siteId,
        status: Not(PROVIDER_PROPERTY_STATUS.DELISTED),
      },
    });
    if (existing) {
      throw new ConflictException({
        code: PROVIDER_ADMIN_ERROR.SITE_ALREADY_LINKED,
        message: "Este alojamiento ya está vinculado a un hotel del proveedor.",
      });
    }
  }

  /** Delisted rows keep the unique keys busy: drop them before relinking. */
  private async removeDelisted(
    manager: EntityManager,
    hotelId: string,
    siteId: number,
  ): Promise<void> {
    const repository = manager.getRepository(ProviderPropertyEntity);
    await repository.delete({
      provider: PROVIDER,
      provider_hotel_id: hotelId,
      status: PROVIDER_PROPERTY_STATUS.DELISTED,
    });
    await repository.delete({
      site_id: siteId,
      status: PROVIDER_PROPERTY_STATUS.DELISTED,
    });
  }

  private async countFutureReservations(
    siteId: number,
    source: string,
  ): Promise<number> {
    const row = await this.legacyDb.queryOne<CountRow>(
      `SELECT COUNT(*) AS total FROM reservations
       WHERE site_id = ? AND source = ? AND checkin >= CURDATE()
         AND status IN ('pending', 'confirmed')`,
      [siteId, source],
    );
    return Number(row?.total ?? 0);
  }

  private async freeAlias(
    base: string,
    manager: EntityManager,
  ): Promise<string> {
    const rows = await this.legacyDb.query<{ alias_l1: string | null }>(
      `SELECT alias_l1 FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE customer = ? AND (alias_l1 = ? OR alias_l1 LIKE ?)`,
      [LEGACY_CUSTOMER, base, `${base.slice(0, 70)}-%`],
      manager,
    );
    return uniqueSlug(
      base,
      new Set(rows.map(row => String(row.alias_l1 ?? ""))),
    );
  }

  /**
   * New jsites1 profile (case A). Same NOT NULL columns as the host signup
   * (web/php/usregister_sendMail.php); inactive until published, no host
   * account (user_id NULL, accepted 'N'), premium 1 so all photos show,
   * reserva 'N' so neither the contact form nor /reservar appear.
   */
  private async insertSite(
    manager: EntityManager,
    input: {
      hotel: ProviderHotel;
      alias: string;
      poblacion: PoblacionRow;
      tipsite: string;
    },
  ): Promise<number> {
    const { hotel, alias, poblacion } = input;
    const result = await this.legacyDb.query<unknown>(
      `INSERT INTO ${legacyTableSql(LEGACY_TABLE.SITES1)} (
         customer, idback, name, fechainscr, active, premium, alias_l1,
         id_poblacion, poblacio, alias_poblacio, provincia, id_provincia,
         email, email2, telefono, destacado, id_club4patas, precio,
         tipsite, tipdest, tiprent, tipspec, tipserv,
         contador, contador_form, contador_web, contador_res, contador_tel,
         reserva, web, geolat, geolng, accepted, whatsapp_phone, capacity,
         rooms, tipenv, user_id, indexable, profile_mode
       ) VALUES (
         ?, 1, ?, CURDATE(), 'N', 1, ?,
         ?, ?, ?, ?, ?,
         '', '', '', 'N', 0, '',
         ?, '', '', '', '',
         0, 0, 0, 0, 0,
         'N', '', ?, ?, 'N', '', '0',
         '0', '', NULL, 1, ?
       )`,
      [
        LEGACY_CUSTOMER,
        hotel.name.slice(0, 250),
        alias,
        Number(poblacion.id),
        String(poblacion.poblacion ?? ""),
        String(poblacion.alias_poblacion ?? ""),
        String(poblacion.provincia ?? ""),
        Number(poblacion.id_provincia),
        input.tipsite,
        formatCoordinate(hotel.latitude),
        formatCoordinate(hotel.longitude),
        LEGACY_PROFILE_MODE.PROVIDER,
      ],
      manager,
    );
    const insertId = Number(
      (result as unknown as { insertId?: number }).insertId ?? 0,
    );
    if (insertId > 0) {
      return insertId;
    }
    const row = await this.legacyDb.queryOne<{ id: number }>(
      "SELECT LAST_INSERT_ID() AS id",
      [],
      manager,
    );
    const id = Number(row?.id ?? 0);
    if (id <= 0) {
      throw new Error("jsites1 insert returned no id");
    }
    return id;
  }

  /**
   * Claude paraphrase (Spanish) of the hotel and/or room descriptions. Never
   * throws: without a rewriter or on failure the original text is used.
   */
  private async rewriteContent(
    hotel: ProviderHotel,
    options: { includeHotel: boolean; includeRooms?: boolean },
  ): Promise<ContentRewriteResult> {
    if (!this.rewriter) {
      return skippedRewrite("not_configured");
    }
    const result = await this.rewriter.rewrite({
      hotelName: hotel.name,
      city: hotel.address.city,
      hotelDescription: options.includeHotel ? hotel.description : null,
      rooms:
        options.includeRooms === false
          ? []
          : hotel.rooms.map(room => ({
              id: room.id,
              name: room.name,
              description: room.description,
            })),
    });
    this.logger.log(
      `Content rewrite ${result.status} for ${PROVIDER} hotel ${hotel.id}${result.error ? ` (${result.error})` : ""}`,
    );
    return result;
  }

  private async siteHasRooms(siteId: number): Promise<boolean> {
    const counts = await this.roomCounts([siteId]);
    return (counts.get(siteId) ?? 0) > 0;
  }

  /**
   * jsites2 descriptions (short = plain text, long = whitelisted HTML). The
   * Claude paraphrase wins when present; else the provider text.
   */
  private async insertContent(
    manager: EntityManager,
    siteId: number,
    hotel: ProviderHotel,
    rewrite?: ContentRewriteResult,
  ): Promise<void> {
    const short =
      rewrite?.shortDescription ??
      truncatePlain(htmlToPlainText(hotel.description), SHORT_DESCRIPTION_MAX);
    const long =
      rewrite?.longDescription ?? sanitizeRichText(hotel.description);
    await this.legacyDb.query(
      `INSERT INTO ${legacyTableSql(LEGACY_TABLE.SITES2)}
         (customer, idback, description1_l1, description2_l1)
       VALUES (?, ?, ?, ?)`,
      [LEGACY_CUSTOMER, siteId, escapeHtmlText(short), long],
      manager,
    );
  }

  private async setSiteActive(
    manager: EntityManager,
    siteId: number,
    active: boolean,
  ): Promise<void> {
    await this.legacyDb.query(
      `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES1)}
       SET active = ? WHERE id = ? AND customer = ?`,
      [active ? "S" : "N", siteId, LEGACY_CUSTOMER],
      manager,
    );
  }

  private async latestInvitations(
    siteIds: readonly number[],
  ): Promise<Map<number, ProviderHostInvitationEntity>> {
    if (siteIds.length === 0 || !this.invitationRepository) {
      return new Map();
    }
    const rows = await this.invitationRepository.find({
      where: { site_id: In([...new Set(siteIds.map(Number))]) },
      order: { id: "DESC" },
    });
    return latestBySite(rows);
  }

  private toSiteView(
    property: ProviderPropertyEntity,
    site: SiteRow | null,
    invitation: ProviderHostInvitationEntity | null,
    roomsCount = 0,
  ): ProviderSiteView {
    const pets = readPetsSnapshot(property.pets_snapshot);
    const extras = readContentExtras(property.content_snapshot);
    const content = property.content_snapshot as Partial<ProviderHotel> | null;
    return {
      site_id: Number(property.site_id),
      site_name: site?.name ?? null,
      site_alias: site?.alias_l1 ?? null,
      site_active: isActiveFlag(site?.active ?? null),
      profile_mode: site?.profile_mode ?? null,
      provider: property.provider,
      provider_hotel_id: property.provider_hotel_id,
      status: property.status,
      origin: extras.origin,
      previous_profile_mode: extras.previous_profile_mode,
      pets,
      can_activate: canActivate(pets),
      images_total: Array.isArray(content?.images) ? content.images.length : 0,
      images_imported_at: extras.images_imported_at,
      images_imported_count: extras.images_imported_count,
      last_synced_at: toIso(property.last_synced_at ?? null),
      updated_at: toIso(property.updated_at),
      invitation: toInvitationSummary(invitation),
      pets_changes_pending: Boolean(property.pets_changes_pending),
      claimed:
        site?.user_id !== null &&
        site?.user_id !== undefined &&
        Number(site.user_id) > 0,
      rooms_count: roomsCount,
      appended_images: readAppendedImages(property.content_snapshot),
    };
  }
}

function isActiveFlag(value: string | null): boolean {
  return value === "S" || value === "s";
}

function emptyToNull(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
