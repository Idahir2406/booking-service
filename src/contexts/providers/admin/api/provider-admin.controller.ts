import {
  BadRequestException,
  Body,
  Controller,
  DefaultValuePipe,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from "@nestjs/common";

import {
  InvalidAdminActorError,
  parseAdminActorHeaders,
} from "../../../reservations/utils/incident-admin.util";
import { InternalApiKeyGuard } from "../../../shared/guards/internal-api-key.guard";
import { ProviderRoomPhotosService } from "../../services/provider-room-photos.service";
import {
  DeleteProviderSiteDto,
  ImagesImportedDto,
  ImportProviderHotelDto,
  LinkProviderHotelDto,
  ListProviderSitesQueryDto,
  PhotosStatusDto,
  RoomImagesImportedDto,
  SearchProviderHotelsQueryDto,
  UnlinkProviderSiteDto,
  UpdateProviderPetsDto,
  UpdateProviderStatusDto,
} from "../dto/provider-admin.dto";
import {
  type AdminActorRef,
  ProviderAdminService,
} from "../services/provider-admin.service";
import { ProviderSiteDeletionService } from "../services/provider-site-deletion.service";

const HOTEL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function actorFrom(headers: Record<string, unknown>): AdminActorRef | null {
  try {
    const actor = parseAdminActorHeaders(headers);
    return actor ? { name: actor.name } : null;
  } catch (error) {
    if (error instanceof InvalidAdminActorError) {
      throw new BadRequestException(error.message);
    }
    throw error;
  }
}

/**
 * Admin import/link of provider hotels (plan phase 2, cases A and B).
 * Only caller: web/admino/php/admOps_api.php (X-Internal-Key + optional
 * x-actor-name on mutations), same pattern as admin/reservations.
 */
@Controller({
  path: "admin/providers/nuitee",
  version: "1",
})
@UseGuards(InternalApiKeyGuard)
export class ProviderAdminController {
  constructor(
    private readonly service: ProviderAdminService,
    private readonly deletion: ProviderSiteDeletionService,
    private readonly roomPhotos: ProviderRoomPhotosService,
  ) {}

  /**
   * Fichas de proveedor con habitaciones sin fotos locales pero con fotos del
   * proveedor (photo_urls). Lo consume el cron PHP
   * web/cron/provider_room_photos.php, que descarga solo las de habitaciones.
   */
  @Get("rooms/pending-photos")
  async pendingRoomPhotos(
    @Query("limit", new DefaultValuePipe(20), ParseIntPipe) limit: number,
  ) {
    if (limit < 1 || limit > 500) {
      throw new BadRequestException("limit must be between 1 and 500");
    }
    // photo_sites: fichas cuya descarga de fotos quedó colgada (pending > 2
    // min o running > 15 min): el cron las retoma con las mismas reglas.
    return {
      sites: await this.roomPhotos.sitesWithPendingRoomPhotos(limit),
      photo_sites: await this.roomPhotos.sitesWithStalePhotos(limit),
    };
  }

  @Get("hotels/search")
  search(@Query() query: SearchProviderHotelsQueryDto) {
    return this.service.searchHotels(query);
  }

  @Get("hotels/:hotelId")
  hotel(@Param("hotelId") hotelId: string) {
    if (!HOTEL_ID_PATTERN.test(hotelId)) {
      throw new BadRequestException("invalid hotel id");
    }
    return this.service.getHotel(hotelId);
  }

  @Post("import")
  @HttpCode(200)
  import(
    @Body() dto: ImportProviderHotelDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.service.importHotel(dto, actorFrom(headers));
  }

  @Post("link")
  @HttpCode(200)
  link(
    @Body() dto: LinkProviderHotelDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.service.linkHotel(dto, actorFrom(headers));
  }

  @Get("sites")
  sites(@Query() query: ListProviderSitesQueryDto) {
    return this.service.listSites(query.status);
  }

  @Get("sites/:siteId")
  site(@Param("siteId", ParseIntPipe) siteId: number) {
    return this.service.getSite(siteId);
  }

  /** Sondeo ligero de admino: parafraseo, fotos y puerta de publicación. */
  @Get("sites/:siteId/async-status")
  asyncStatus(@Param("siteId", ParseIntPipe) siteId: number) {
    return this.service.getSiteAsyncStatus(siteId);
  }

  /** «Reintentar parafraseo»: vuelve a encolar el trabajo de la ficha. */
  @Post("sites/:siteId/rewrite/retry")
  @HttpCode(200)
  retryRewrite(@Param("siteId", ParseIntPipe) siteId: number) {
    return this.service.retryRewrite(siteId);
  }

  /** Estado de la descarga de fotos en segundo plano (PHP / cron). */
  @Post("sites/:siteId/photos-status")
  @HttpCode(200)
  photosStatus(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() dto: PhotosStatusDto,
  ) {
    return this.service.updatePhotosStatus(siteId, dto);
  }

  @Post("sites/:siteId/status")
  @HttpCode(200)
  status(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() dto: UpdateProviderStatusDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.service.updateStatus(siteId, dto, actorFrom(headers));
  }

  @Put("sites/:siteId/pets")
  pets(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() dto: UpdateProviderPetsDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.service.updatePets(siteId, dto, actorFrom(headers));
  }

  @Post("sites/:siteId/unlink")
  @HttpCode(200)
  unlink(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() dto: UnlinkProviderSiteDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.service.unlink(siteId, dto, actorFrom(headers));
  }

  /**
   * "Eliminar": case A deletes the imported profile and everything created
   * for it; case B unlinks and restores the previous profile_mode (the
   * profile is kept). 409 has_reservations / site_claimed.
   */
  @Post("sites/:siteId/delete")
  @HttpCode(200)
  deleteSite(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() dto: DeleteProviderSiteDto,
    @Headers() headers: Record<string, unknown>,
  ) {
    return this.deletion.deleteSite(siteId, dto, actorFrom(headers));
  }

  @Post("sites/:siteId/images-imported")
  @HttpCode(200)
  imagesImported(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Body() dto: ImagesImportedDto,
  ) {
    return this.service.markImagesImported(siteId, dto);
  }

  /** (Re)imports the provider rooms of a linked site (idempotent). */
  @Post("sites/:siteId/rooms/import")
  @HttpCode(200)
  importRooms(@Param("siteId", ParseIntPipe) siteId: number) {
    return this.service.importRooms(siteId);
  }

  /** Room photos downloaded by web (like site photos) -> image1..5. */
  @Post("sites/:siteId/rooms/:roomId/images-imported")
  @HttpCode(200)
  roomImagesImported(
    @Param("siteId", ParseIntPipe) siteId: number,
    @Param("roomId", ParseIntPipe) roomId: number,
    @Body() dto: RoomImagesImportedDto,
  ) {
    return this.service.markRoomImagesImported(siteId, roomId, dto);
  }
}
