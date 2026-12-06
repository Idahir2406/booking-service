import type {
  ProviderHotel,
  ProviderRateOffer,
} from "../domain/provider.types";
import type {
  CatalogUnit,
  ExistingRoom,
  ImportSkipReason,
  RoomImportMode,
} from "../domain/provider-room-import";

import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { EntityManager, Not, Repository } from "typeorm";

import { PlatformSettingsService } from "../../payments/services/platform-settings.service";
import { RoomEntity } from "../../rooms/entities/room.entity";
import { RoomsService } from "../../rooms/services/rooms.service";
import { envs } from "../../shared/configs/envs";
import { LegacyDbService } from "../../shared/legacy-db/legacy-db.service";
import {
  LEGACY_CUSTOMER,
  LEGACY_TABLE,
  legacyTableSql,
} from "../../shared/legacy-db/legacy-tables";
import { SiteUnitEntity } from "../../site-unit/entities/site-unit.entity";
import { SiteSettingsEntity } from "../../site-wizard/entities/site-settings.entity";
import { roomMaxPetsFor } from "../../site-wizard/utils/dog-policy.utils";
import { computeLegacyDerivedColumns } from "../../site-wizard/utils/site-units.utils";
import { ProviderError } from "../domain/provider.errors";
import { computeSellPrice } from "../domain/provider-pricing";
import {
  DEFAULT_ROOM_MAX_PETS,
  planRoomImport,
  ROOM_ONLY_BOARD_CODE,
} from "../domain/provider-room-import";
import {
  matchOffersToRooms,
  offersForRoom,
  pickRoomOffer,
} from "../domain/provider-room-match";
import { sampleStays } from "../domain/provider-sample-stays";
import {
  PROVIDER_PROPERTY_STATUS,
  ProviderPropertyEntity,
} from "../entities/provider-property.entity";
import { AccommodationProviderRegistry } from "./accommodation-provider.registry";

export interface RoomImportResult {
  site_id: number;
  skipped: ImportSkipReason | null;
  created: number;
  updated: number;
  deactivated: number;
  /** Rooms created without a reference rate (inactive, pending price). */
  pending_price: number;
  rooms_total: number;
  changes: string[];
}

interface TipsiteRow {
  tipsite: string | null;
}

/** First id of a jsites1.tipsite CSV ("3,7" -> 3), null when none. */
export function firstTipsiteId(raw: string | null | undefined): number | null {
  const match = /\d+/.exec(String(raw ?? ""));
  if (!match) {
    return null;
  }
  const id = Number(match[0]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Copies the provider hotel rooms into v4p `rooms` (import, link, admin
 * re-run and weekly sync). See domain/provider-room-import for the rules.
 */
@Injectable()
export class ProviderRoomImportService {
  private readonly logger = new Logger(ProviderRoomImportService.name);

  constructor(
    @InjectRepository(ProviderPropertyEntity)
    private readonly propertyRepository: Repository<ProviderPropertyEntity>,
    private readonly registry: AccommodationProviderRegistry,
    private readonly settings: PlatformSettingsService,
    private readonly legacyDb: LegacyDbService,
    private readonly roomsService: RoomsService,
  ) {}

  async importForSite(
    siteId: number,
    options: {
      mode: RoomImportMode;
      hotel?: ProviderHotel;
      /** Import tipsite CSV (case A); falls back to jsites1.tipsite. */
      tipsite?: string | null;
      now?: Date;
      /** Paraphrased plain descriptions by provider room id (import). */
      rewrittenDescriptions?: ReadonlyMap<string, string>;
    },
  ): Promise<RoomImportResult> {
    const property = await this.propertyRepository.findOne({
      where: {
        site_id: siteId,
        status: Not(PROVIDER_PROPERTY_STATUS.DELISTED),
      },
    });
    if (!property) {
      throw new NotFoundException({
        code: "provider_property_not_found",
        message: "Este alojamiento no está vinculado al proveedor.",
      });
    }
    const hotel =
      options.hotel ??
      (await this.registry
        .get(property.provider)
        .getHotel(property.provider_hotel_id));
    const changes: string[] = [];
    const prices = await this.referencePrices(
      property,
      hotel,
      options.now ?? new Date(),
      changes,
    );

    const result = await this.legacyDb.transaction(async manager => {
      const tipsiteId = await this.lockSiteTipsite(
        manager,
        siteId,
        options.tipsite ?? null,
      );
      const settings = await this.ensureSiteSettings(
        manager,
        siteId,
        tipsiteId,
      );
      const catalog = await this.loadCatalog(
        manager,
        settings?.main_tipsite_id ?? tipsiteId,
      );
      const existing = await manager.getRepository(RoomEntity).find({
        where: { site_id: siteId },
      });
      const plan = planRoomImport({
        mode: options.mode,
        provider: property.provider,
        providerRooms: hotel.rooms,
        existing: existing.map(
          (room): ExistingRoom => ({
            id: room.id,
            provider_room_id: room.provider_room_id ?? null,
            name: room.name,
            description: room.description ?? null,
            price_per_night: Number(room.price_per_night),
            max_guests: Number(room.max_guests),
            max_children: Number(room.max_children),
            is_active: Boolean(room.is_active),
            sort_order: Number(room.sort_order ?? 0),
            host_edited_fields: room.host_edited_fields ?? null,
            description_rewritten:
              room.provider_room_json?.description_rewritten === true,
          }),
        ),
        prices,
        maxPets: roomMaxPetsFor(settings) ?? DEFAULT_ROOM_MAX_PETS,
        catalog,
        rewrittenDescriptions: options.rewrittenDescriptions,
      });
      if (plan.skipped) {
        return { plan, total: existing.length };
      }
      const syncedAt = options.now ?? new Date();
      for (const create of plan.creates) {
        const room = await this.roomsService.create(
          {
            site_id: siteId,
            site_unit_id: create.siteUnitId,
            name: create.name,
            description: create.description,
            price_per_night: create.pricePerNight,
            max_guests: create.maxGuests,
            max_children: create.maxChildren,
            max_pets: create.maxPets,
            bathrooms: create.bathrooms,
            is_active: create.isActive,
            sort_order: create.sortOrder,
            board_options: [
              {
                code: ROOM_ONLY_BOARD_CODE,
                price: 0,
                is_included: true,
                is_default: true,
                is_active: true,
                sort_order: 0,
              },
            ],
            extras: [],
          },
          manager,
        );
        await manager.update(RoomEntity, room.id, {
          provider_room_id: create.providerRoomId,
          provider_room_json: create.snapshot,
          provider_synced_at: syncedAt,
        });
      }
      for (const update of plan.updates) {
        await manager.update(RoomEntity, update.roomId, {
          ...update.patch,
          provider_room_json: update.snapshot,
          provider_synced_at: syncedAt,
        });
      }
      for (const roomId of plan.deactivated) {
        await manager.update(RoomEntity, roomId, {
          is_active: false,
          provider_synced_at: syncedAt,
        });
      }
      await this.syncLegacyDerivedColumns(manager, siteId);
      const total = await manager
        .getRepository(RoomEntity)
        .count({ where: { site_id: siteId } });
      return { plan, total };
    });

    const { plan } = result;
    const summary: RoomImportResult = {
      site_id: siteId,
      skipped: plan.skipped,
      created: plan.creates.length,
      updated: plan.updates.filter(
        update => Object.keys(update.patch).length > 0,
      ).length,
      deactivated: plan.deactivated.length,
      pending_price: plan.creates.filter(create => create.pricePerNight <= 0)
        .length,
      rooms_total: result.total,
      changes: [...changes, ...plan.changes],
    };
    this.logger.log(
      `Provider rooms ${options.mode} site ${siteId}: +${summary.created} ~${summary.updated} -${summary.deactivated}${plan.skipped ? ` (skipped: ${plan.skipped})` : ""}`,
    );
    return summary;
  }

  /**
   * Sell price per night (decimal) by provider room id. Probes the sample
   * stays in order (sampleStays) until every room has a price: a room keeps
   * the first stay that sells it. Stops at the first provider error and keeps
   * what it already found; {} when nothing sells.
   */
  private async referencePrices(
    property: ProviderPropertyEntity,
    hotel: ProviderHotel,
    now: Date,
    changes: string[],
  ): Promise<Map<string, number>> {
    const prices = new Map<string, number>();
    if (hotel.rooms.length === 0) {
      return prices;
    }
    const currency = envs.CURRENCY.toUpperCase();
    const roomRefs = hotel.rooms.map(room => ({
      providerRoomId: room.id,
      names: [room.name],
    }));
    const markupRate = await this.settings.get("provider_markup_rate");
    for (const stay of sampleStays(now.toISOString().slice(0, 10))) {
      let offers: ProviderRateOffer[];
      try {
        const hotels = await this.registry.get(property.provider).searchRates({
          hotelIds: [property.provider_hotel_id],
          checkin: stay.checkin,
          checkout: stay.checkout,
          occupancies: [{ adults: stay.adults, childrenAges: [] }],
          currency,
          roomMapping: true,
        });
        offers = hotels
          .filter(row => row.hotelId === property.provider_hotel_id)
          .flatMap(row => row.offers);
      } catch (error) {
        if (!(error instanceof ProviderError)) {
          throw error;
        }
        this.logger.warn(
          `Reference rates failed for site ${property.site_id} (${stay.checkin}): ${error.message}`,
        );
        if (prices.size === 0) {
          changes.push(
            "No se pudo consultar la tarifa de referencia: las habitaciones nuevas quedan sin precio.",
          );
        }
        return prices;
      }
      const matched = matchOffersToRooms(
        offers.filter(
          offer => (offer.currency ?? "").toUpperCase() === currency,
        ),
        roomRefs,
      );
      for (const room of hotel.rooms) {
        if (prices.has(room.id)) {
          continue;
        }
        const offer = pickRoomOffer(offersForRoom(matched, room.id), null);
        if (offer?.netCents) {
          const sell = computeSellPrice(offer.netCents, markupRate).sellCents;
          prices.set(room.id, Math.round(sell / stay.nights) / 100);
        }
      }
      if (prices.size === hotel.rooms.length) {
        break;
      }
    }
    return prices;
  }

  private async lockSiteTipsite(
    manager: EntityManager,
    siteId: number,
    tipsiteCsv: string | null,
  ): Promise<number | null> {
    const row = await this.legacyDb.queryOne<TipsiteRow>(
      `SELECT tipsite FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE id = ? AND customer = ? FOR UPDATE`,
      [siteId, LEGACY_CUSTOMER],
      manager,
    );
    if (!row) {
      throw new NotFoundException(`site ${siteId} not found`);
    }
    const candidate = firstTipsiteId(tipsiteCsv) ?? firstTipsiteId(row.tipsite);
    if (candidate === null) {
      return null;
    }
    const exists = await this.legacyDb.queryOne<{ id: number }>(
      `SELECT id FROM ${legacyTableSql(LEGACY_TABLE.TIPSITE)} WHERE id = ?`,
      [candidate],
      manager,
    );
    return exists ? candidate : null;
  }

  private async ensureSiteSettings(
    manager: EntityManager,
    siteId: number,
    tipsiteId: number | null,
  ): Promise<SiteSettingsEntity | null> {
    const table = manager.getRepository(SiteSettingsEntity).metadata.tableName;
    await manager.query(
      `INSERT INTO \`${table}\` (site_id, main_tipsite_id)
       VALUES (?, ?)
       ON DUPLICATE KEY UPDATE
         main_tipsite_id = COALESCE(main_tipsite_id, VALUES(main_tipsite_id))`,
      [siteId, tipsiteId],
    );
    return manager
      .getRepository(SiteSettingsEntity)
      .findOne({ where: { site_id: siteId } });
  }

  private async loadCatalog(
    manager: EntityManager,
    tipsiteId: number | null,
  ): Promise<CatalogUnit[]> {
    if (tipsiteId === null) {
      return [];
    }
    const units = await manager
      .getRepository(SiteUnitEntity)
      .find({ where: { tipsite_id: tipsiteId } });
    return units.map(unit => ({
      id: unit.id,
      slug: unit.slug,
      is_full_use: Boolean(unit.is_full_use),
      is_active: Boolean(unit.is_active),
      sort_order: Number(unit.sort_order ?? 0),
    }));
  }

  /** Same 4 legacy columns as the wizard step 2 (precio "desde", capacity). */
  async syncLegacyDerivedColumns(
    manager: EntityManager,
    siteId: number,
  ): Promise<void> {
    const rooms = await manager.getRepository(RoomEntity).find({
      where: { site_id: siteId },
      select: {
        id: true,
        price_per_night: true,
        max_guests: true,
        bathrooms: true,
        is_active: true,
      },
    });
    const derived = computeLegacyDerivedColumns(rooms);
    await this.legacyDb.query(
      `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES1)}
       SET \`precio\` = ?, \`capacity\` = ?, \`rooms\` = ?, \`baños\` = ?
       WHERE id = ? AND customer = ?`,
      [
        derived.precio,
        derived.capacity,
        derived.rooms,
        derived.banos,
        siteId,
        LEGACY_CUSTOMER,
      ],
      manager,
    );
  }
}
