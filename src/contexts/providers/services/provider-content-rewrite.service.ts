import type {
  RewriteOriginal,
  RewriteState,
  TextGateDecision,
} from "../admin/domain/provider-async-status";
import type { ProviderHotel } from "../domain/provider.types";

import { Inject, Injectable, Logger, Optional } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { EntityManager, In, IsNull, Not, Repository } from "typeorm";

import { RoomEntity } from "../../rooms/entities/room.entity";
import { LegacyDbService } from "../../shared/legacy-db/legacy-db.service";
import {
  LEGACY_CUSTOMER,
  LEGACY_TABLE,
  legacyTableSql,
} from "../../shared/legacy-db/legacy-tables";
import { escapeHtmlText } from "../../site-wizard/utils/site-content.utils";
import {
  fallbackRewriteOriginal,
  fillsAfterRewrite,
  finishedRewriteState,
  isRetryableRewrite,
  readRewriteState,
  REWRITE_STATE,
  requeueRewriteState,
  retryRewriteState,
  runningRewriteState,
  shouldReplaceWithRewrite,
  textPublishGate,
} from "../admin/domain/provider-async-status";
import { PROPERTY_ORIGIN } from "../admin/domain/provider-import";
import { readLinkFills } from "../admin/domain/provider-link";
import {
  CONTENT_REWRITER,
  type ContentRewriter,
  type ContentRewriteResult,
  skippedRewrite,
} from "../domain/content-rewriter.port";
import { plainRoomDescription } from "../domain/provider-room-import";
import {
  PROVIDER_PROPERTY_STATUS,
  ProviderPropertyEntity,
} from "../entities/provider-property.entity";
import { ProviderContentRewriteQueueService } from "./provider-content-rewrite-queue.service";

/** El parafraseo falló y BullMQ debe reintentar el trabajo. */
export class ContentRewriteRetryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContentRewriteRetryError";
  }
}

interface DescriptionRow {
  id: number;
  idback: number;
  description1_l1: string | null;
  description2_l1: string | null;
}

type Snapshot = Record<string, unknown>;

function asRecord(value: unknown): Snapshot {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Snapshot)
    : {};
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Parafraseo en segundo plano (cola provider-content-rewrite): import (A),
 * huecos del vínculo (B) y habitaciones creadas por la sincronización. El
 * texto original de Nuitee se escribe al momento; aquí se sustituye SOLO si
 * el valor actual sigue siendo ese original (nunca pisa ediciones del admin
 * ni del hotel). Estado en content_snapshot.v4p_rewrite.
 */
@Injectable()
export class ProviderContentRewriteService {
  private readonly logger = new Logger(ProviderContentRewriteService.name);

  constructor(
    @InjectRepository(ProviderPropertyEntity)
    private readonly propertyRepository: Repository<ProviderPropertyEntity>,
    private readonly legacyDb: LegacyDbService,
    @Optional()
    @Inject(CONTENT_REWRITER)
    private readonly rewriter?: ContentRewriter,
    @Optional()
    private readonly queue?: ProviderContentRewriteQueueService,
  ) {}

  /** Encola el trabajo de una ficha cuyo estado ya es 'pending'. */
  async enqueue(siteId: number, reason: string): Promise<boolean> {
    if (!this.queue) {
      this.logger.warn(`Content rewrite queue unavailable (site ${siteId})`);
      return false;
    }
    const result = await this.queue.enqueue(siteId, reason);
    return result.queued;
  }

  /**
   * Vuelve a poner la ficha en cola (reintento del admin, habitaciones nuevas
   * de la sincronización o de «Importar habitaciones»). Conserva el original.
   */
  async requestRewrite(
    siteId: number,
    reason: string,
  ): Promise<RewriteState | null> {
    const now = new Date();
    const state = await this.legacyDb.transaction(async manager => {
      const property = await this.lockProperty(manager, siteId);
      if (!property) {
        return null;
      }
      const snapshot = asRecord(property.content_snapshot);
      const next = requeueRewriteState(
        readRewriteState(snapshot),
        now,
        fallbackRewriteOriginal(snapshot),
      );
      await this.writeSnapshot(manager, property.id, {
        ...snapshot,
        v4p_rewrite: next,
      });
      return next;
    });
    if (state) {
      await this.enqueue(siteId, reason);
    }
    return state;
  }

  /**
   * Trabajo de la cola. finalAttempt=false + fallo de la API = vuelve a
   * 'pending' y lanza ContentRewriteRetryError (BullMQ reintenta).
   */
  async run(
    siteId: number,
    options: { finalAttempt: boolean },
  ): Promise<RewriteState | null> {
    const started = await this.legacyDb.transaction(async manager => {
      const property = await this.lockProperty(manager, siteId);
      if (!property) {
        return null;
      }
      const snapshot = asRecord(property.content_snapshot);
      const fallback = fallbackRewriteOriginal(snapshot);
      const previous =
        readRewriteState(snapshot) ??
        requeueRewriteState(null, new Date(), fallback);
      const running = runningRewriteState(
        {
          ...previous,
          include_hotel: previous.include_hotel ?? fallback.includeHotel,
          original: previous.original ?? fallback.original,
        },
        new Date(),
      );
      await this.writeSnapshot(manager, property.id, {
        ...snapshot,
        v4p_rewrite: running,
      });
      return { property, snapshot, state: running };
    });
    if (!started) {
      return null;
    }

    const { snapshot, state } = started;
    const original: RewriteOriginal = state.original ?? {
      description1_l1: null,
      description2_l1: null,
    };
    const current = await this.descriptionRow(siteId);
    const includeHotel =
      state.include_hotel === true &&
      (shouldReplaceWithRewrite(
        current?.description1_l1,
        original.description1_l1,
      ) ||
        shouldReplaceWithRewrite(
          current?.description2_l1,
          original.description2_l1,
        ));
    const rooms = await this.roomsWithOriginalText(siteId);
    const hotel = snapshot as Partial<ProviderHotel>;
    const hotelDescription =
      typeof hotel.description === "string" ? hotel.description : null;

    let result: ContentRewriteResult;
    if (!includeHotel && rooms.length === 0) {
      // Nada pendiente (el admin ya editó el texto o no hay texto del proveedor).
      result = { ...skippedRewrite(null), status: REWRITE_STATE.DONE };
    } else if (!this.rewriter) {
      result = skippedRewrite("not_configured");
    } else {
      try {
        result = await this.rewriter.rewrite({
          hotelName: typeof hotel.name === "string" ? hotel.name : "",
          city:
            typeof hotel.address?.city === "string" ? hotel.address.city : null,
          hotelDescription: includeHotel ? hotelDescription : null,
          rooms: rooms.map(room => ({
            id: String(room.id),
            name: room.name,
            description: room.provider_room_json?.description ?? null,
          })),
        });
      } catch (error) {
        result = {
          ...skippedRewrite(errorMessage(error).slice(0, 200)),
          status: REWRITE_STATE.FAILED,
        };
      }
    }

    if (isRetryableRewrite(result) && !options.finalAttempt) {
      await this.patchRewrite(siteId, previous =>
        retryRewriteState(previous, new Date(), result.error ?? "failed"),
      );
      throw new ContentRewriteRetryError(
        `Content rewrite failed for site ${siteId}: ${result.error ?? "failed"}`,
      );
    }

    const final = await this.legacyDb.transaction(async manager => {
      const property = await this.lockProperty(manager, siteId);
      if (!property) {
        return null;
      }
      const fresh = asRecord(property.content_snapshot);
      const replaced = await this.writeHotelText(
        manager,
        siteId,
        original,
        result,
      );
      const roomsWritten = await this.writeRoomTexts(manager, siteId, result);
      const previous = readRewriteState(fresh) ?? state;
      const next = finishedRewriteState(previous, result, new Date());
      const patch: Snapshot = { ...fresh, v4p_rewrite: next };
      if (
        fresh.origin !== PROPERTY_ORIGIN.IMPORT &&
        Object.keys(replaced).length > 0
      ) {
        patch.v4p_filled = fillsAfterRewrite(readLinkFills(fresh), replaced);
      }
      await this.writeSnapshot(manager, property.id, patch);
      this.logger.log(
        `Content rewrite ${next.status} for site ${siteId}: hotel ${Object.keys(replaced).join(",") || "-"}, rooms ${roomsWritten}${next.error ? ` (${next.error})` : ""}`,
      );
      return next;
    });
    return final;
  }

  /** Marca 'failed' tras agotar los reintentos (error inesperado del trabajo). */
  async markFailed(siteId: number, error: string): Promise<void> {
    await this.patchRewrite(siteId, previous =>
      finishedRewriteState(
        previous,
        { status: REWRITE_STATE.FAILED, model: previous.model, error },
        new Date(),
      ),
    );
  }

  /**
   * Puerta legal de publicación por ficha (sin «He revisado el texto»). Solo
   * lee jsites2 de las fichas cuyo estado no basta para decidir.
   */
  async textGates(
    properties: readonly ProviderPropertyEntity[],
    manager?: EntityManager,
  ): Promise<Map<number, TextGateDecision>> {
    const out = new Map<number, TextGateDecision>();
    const needsText: {
      siteId: number;
      status: RewriteState["status"] | null;
      original: RewriteOriginal;
    }[] = [];
    for (const property of properties) {
      const siteId = Number(property.site_id);
      const snapshot = asRecord(property.content_snapshot);
      const state = readRewriteState(snapshot);
      const original =
        state?.original ?? fallbackRewriteOriginal(snapshot).original;
      const decision = textPublishGate({
        status: state?.status ?? null,
        columns: [
          { original: original.description1_l1, current: null },
          { original: original.description2_l1, current: null },
        ],
      });
      if (decision.allowed) {
        // done o sin texto del proveedor: no hace falta leer jsites2.
        out.set(siteId, decision);
        continue;
      }
      needsText.push({ siteId, status: state?.status ?? null, original });
    }
    if (needsText.length === 0) {
      return out;
    }
    const rows = await this.descriptionRows(
      needsText.map(item => item.siteId),
      manager,
    );
    for (const item of needsText) {
      const row = rows.get(item.siteId);
      out.set(
        item.siteId,
        textPublishGate({
          status: item.status,
          columns: [
            {
              original: item.original.description1_l1,
              current: row?.description1_l1 ?? null,
            },
            {
              original: item.original.description2_l1,
              current: row?.description2_l1 ?? null,
            },
          ],
        }),
      );
    }
    return out;
  }

  // ---------------------------------------------------------------- helpers

  private async patchRewrite(
    siteId: number,
    update: (previous: RewriteState) => RewriteState,
  ): Promise<void> {
    await this.legacyDb.transaction(async manager => {
      const property = await this.lockProperty(manager, siteId);
      if (!property) {
        return;
      }
      const snapshot = asRecord(property.content_snapshot);
      const previous =
        readRewriteState(snapshot) ??
        requeueRewriteState(
          null,
          new Date(),
          fallbackRewriteOriginal(snapshot),
        );
      await this.writeSnapshot(manager, property.id, {
        ...snapshot,
        v4p_rewrite: update(previous),
      });
    });
  }

  /** Fila de provider_properties (no despublicada) bloqueada para escribir. */
  private lockProperty(
    manager: EntityManager,
    siteId: number,
  ): Promise<ProviderPropertyEntity | null> {
    return manager.getRepository(ProviderPropertyEntity).findOne({
      where: {
        site_id: siteId,
        status: Not(PROVIDER_PROPERTY_STATUS.DELISTED),
      },
      lock: { mode: "pessimistic_write" },
    });
  }

  private async writeSnapshot(
    manager: EntityManager,
    propertyId: number,
    snapshot: Snapshot,
  ): Promise<void> {
    await manager
      .getRepository(ProviderPropertyEntity)
      .update(propertyId, { content_snapshot: snapshot });
  }

  private async descriptionRow(
    siteId: number,
    manager?: EntityManager,
    lock = false,
  ): Promise<DescriptionRow | null> {
    const row = await this.legacyDb.queryOne<DescriptionRow>(
      `SELECT id, idback, description1_l1, description2_l1
       FROM ${legacyTableSql(LEGACY_TABLE.SITES2)}
       WHERE customer = ? AND idback = ? ORDER BY id ASC LIMIT 1${lock ? " FOR UPDATE" : ""}`,
      [LEGACY_CUSTOMER, siteId],
      manager,
    );
    return row ?? null;
  }

  /** Primera fila de jsites2 por ficha (la que escriben import y vínculo). */
  private async descriptionRows(
    siteIds: readonly number[],
    manager?: EntityManager,
  ): Promise<Map<number, DescriptionRow>> {
    const map = new Map<number, DescriptionRow>();
    if (siteIds.length === 0) {
      return map;
    }
    const table = legacyTableSql(LEGACY_TABLE.SITES2);
    const rows = await this.legacyDb.query<DescriptionRow>(
      `SELECT s.id, s.idback, s.description1_l1, s.description2_l1
       FROM ${table} s
       INNER JOIN (
         SELECT MIN(id) AS id FROM ${table}
         WHERE customer = ? AND idback IN (?) GROUP BY idback
       ) f ON f.id = s.id`,
      [LEGACY_CUSTOMER, [...siteIds]],
      manager,
    );
    for (const row of rows) {
      map.set(Number(row.idback), row);
    }
    return map;
  }

  /**
   * Habitaciones del proveedor que siguen con el texto original: sin
   * parafraseo previo, sin edición del hotel y description == texto plano
   * del proveedor (provider_room_json.description).
   */
  private async roomsWithOriginalText(
    siteId: number,
    manager?: EntityManager,
    ids?: readonly number[],
  ): Promise<RoomEntity[]> {
    const repository = (manager ?? this.propertyRepository.manager).getRepository(
      RoomEntity,
    );
    const rooms = await repository.find({
      where: {
        site_id: siteId,
        provider_room_id: Not(IsNull()),
        ...(ids ? { id: In([...ids]) } : {}),
      },
      ...(manager ? { lock: { mode: "pessimistic_write" as const } } : {}),
    });
    return rooms.filter(room => {
      const json = room.provider_room_json ?? null;
      if (!json || json.description_rewritten === true) {
        return false;
      }
      if ((room.host_edited_fields ?? []).includes("description")) {
        return false;
      }
      const original = plainRoomDescription(json.description);
      return original !== null && (room.description ?? null) === original;
    });
  }

  /** jsites2: solo las columnas que aún tienen el original. */
  private async writeHotelText(
    manager: EntityManager,
    siteId: number,
    original: RewriteOriginal,
    result: ContentRewriteResult,
  ): Promise<Partial<Record<keyof RewriteOriginal, string>>> {
    const replaced: Partial<Record<keyof RewriteOriginal, string>> = {};
    if (result.shortDescription === null && result.longDescription === null) {
      return replaced;
    }
    const row = await this.descriptionRow(siteId, manager, true);
    if (!row) {
      return replaced;
    }
    if (
      result.shortDescription !== null &&
      shouldReplaceWithRewrite(row.description1_l1, original.description1_l1)
    ) {
      replaced.description1_l1 = escapeHtmlText(result.shortDescription);
    }
    if (
      result.longDescription !== null &&
      result.longDescription !== "" &&
      shouldReplaceWithRewrite(row.description2_l1, original.description2_l1)
    ) {
      replaced.description2_l1 = result.longDescription;
    }
    const columns = Object.keys(replaced) as (keyof RewriteOriginal)[];
    if (columns.length > 0) {
      await this.legacyDb.query(
        `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES2)}
         SET ${columns.map(column => `\`${column}\` = ?`).join(", ")}
         WHERE id = ? AND customer = ?`,
        [...columns.map(column => replaced[column]), row.id, LEGACY_CUSTOMER],
        manager,
      );
    }
    return replaced;
  }

  /** rooms.description: solo si sigue siendo el original (re-comprobado con bloqueo). */
  private async writeRoomTexts(
    manager: EntityManager,
    siteId: number,
    result: ContentRewriteResult,
  ): Promise<number> {
    const ids = [...result.roomDescriptions.keys()]
      .map(Number)
      .filter(id => Number.isInteger(id) && id > 0);
    if (ids.length === 0) {
      return 0;
    }
    const rooms = await this.roomsWithOriginalText(siteId, manager, ids);
    for (const room of rooms) {
      const text = result.roomDescriptions.get(String(room.id));
      if (!text) {
        continue;
      }
      await manager.update(RoomEntity, room.id, {
        description: text,
        provider_room_json: {
          ...(room.provider_room_json ?? {}),
          description_rewritten: true,
        } as RoomEntity["provider_room_json"],
      });
    }
    return rooms.length;
  }
}
