import { BullModule } from "@nestjs/bullmq";
import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";

import { PaymentsModule } from "../payments/payments.module";
import { ProviderHostInvitationEntity } from "../provider-claims/entities/provider-host-invitation.entity";
import { RoomEntity } from "../rooms/entities/room.entity";
import { RoomsModule } from "../rooms/rooms.module";
import { SharedAiModule } from "../shared/ai/shared-ai.module";
import { envs } from "../shared/configs/envs";
import { LegacyDbModule } from "../shared/legacy-db/legacy-db.module";
import { ProviderAdminController } from "./admin/api/provider-admin.controller";
import { ProviderGuestReviewsController } from "./api/provider-guest-reviews.controller";
import { PROVIDER_CONTENT_REWRITE_QUEUE } from "./admin/domain/provider-async-status";
import { parsePetsFacilityIds } from "./admin/domain/pet-facilities";
import {
  PET_FACILITY_CACHE_TTL_MS,
  PET_FACILITY_CONFIG,
  type PetFacilityConfig,
  PetFacilityResolver,
} from "./admin/services/pet-facility.resolver";
import { ProviderAdminService } from "./admin/services/provider-admin.service";
import { ProviderSiteDeletionService } from "./admin/services/provider-site-deletion.service";
import { ACCOMMODATION_PROVIDER } from "./domain/accommodation-provider.port";
import { CONTENT_REWRITER } from "./domain/content-rewriter.port";
import { ProviderOfferEntity } from "./entities/provider-offer.entity";
import { ProviderPropertyEntity } from "./entities/provider-property.entity";
import {
  CLAUDE_REWRITE_CONFIG,
  ClaudeContentRewriter,
  type ClaudeRewriteConfig,
} from "./infrastructure/claude/claude-content-rewriter";
import {
  NUITEE_CONFIG,
  NuiteeClient,
  type NuiteeConfig,
} from "./infrastructure/nuitee/nuitee.client";
import { NuiteeProvider } from "./infrastructure/nuitee/nuitee.provider";
import { AccommodationProviderRegistry } from "./services/accommodation-provider.registry";
import { ProviderContentRewriteProcessor } from "./services/provider-content-rewrite.processor";
import { ProviderContentRewriteService } from "./services/provider-content-rewrite.service";
import { ProviderContentRewriteQueueService } from "./services/provider-content-rewrite-queue.service";
import { ProviderCancellationPreviewService } from "./services/provider-cancellation-preview.service";
import { ProviderGuestReviewsService } from "./services/provider-guest-reviews.service";
import { ProviderNightAvailabilityService } from "./services/provider-night-availability.service";
import { ProviderRoomImportService } from "./services/provider-room-import.service";
import { ProviderRoomPhotosService } from "./services/provider-room-photos.service";
import { ProviderRoomRatesService } from "./services/provider-room-rates.service";

export function nuiteeConfigFromEnv(): NuiteeConfig {
  const apiKey = envs.NUITEE_API_KEY?.trim() ?? "";
  return {
    apiKey: apiKey === "" ? null : apiKey,
    apiBaseUrl: envs.NUITEE_API_BASE_URL,
    bookBaseUrl: envs.NUITEE_BOOK_BASE_URL,
    paymentMethod: envs.NUITEE_PAYMENT_METHOD,
    guestNationality: envs.NUITEE_GUEST_NATIONALITY.toUpperCase(),
    currency: envs.NUITEE_CURRENCY.toUpperCase(),
    ratesTimeoutMs: envs.NUITEE_RATES_TIMEOUT_MS,
    requestTimeoutMs: envs.NUITEE_REQUEST_TIMEOUT_MS,
    maxRetries429: envs.NUITEE_RATE_LIMIT_MAX_RETRIES,
    maxRetryWait429Ms: envs.NUITEE_RATE_LIMIT_MAX_WAIT_MS,
  };
}

export function claudeRewriteConfigFromEnv(): ClaudeRewriteConfig {
  return {
    enabled: envs.CLAUDE_REWRITE_ENABLED,
    model: envs.CLAUDE_REWRITE_MODEL,
    timeoutMs: envs.CLAUDE_REWRITE_TIMEOUT_MS,
  };
}

export function petFacilityConfigFromEnv(): PetFacilityConfig {
  return {
    overrideIds: parsePetsFacilityIds(envs.NUITEE_PETS_FACILITY_IDS),
    cacheTtlMs: PET_FACILITY_CACHE_TTL_MS,
  };
}

/**
 * External accommodation providers (phase 1: port, Nuitee adapter, entities;
 * phase 2: admin import/link routes /v1/admin/providers/nuitee/*, admino
 * only). Boots without NUITEE_API_KEY; calls then fail with
 * ProviderNotConfiguredError.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      ProviderPropertyEntity,
      ProviderOfferEntity,
      ProviderHostInvitationEntity,
      RoomEntity,
    ]),
    // Parafraseo de textos del proveedor en segundo plano (import/vínculo/sync).
    BullModule.registerQueue({ name: PROVIDER_CONTENT_REWRITE_QUEUE }),
    LegacyDbModule,
    PaymentsModule,
    RoomsModule,
    SharedAiModule,
  ],
  controllers: [ProviderAdminController, ProviderGuestReviewsController],
  providers: [
    { provide: NUITEE_CONFIG, useFactory: nuiteeConfigFromEnv },
    NuiteeClient,
    NuiteeProvider,
    { provide: ACCOMMODATION_PROVIDER, useExisting: NuiteeProvider },
    AccommodationProviderRegistry,
    { provide: PET_FACILITY_CONFIG, useFactory: petFacilityConfigFromEnv },
    PetFacilityResolver,
    { provide: CLAUDE_REWRITE_CONFIG, useFactory: claudeRewriteConfigFromEnv },
    ClaudeContentRewriter,
    { provide: CONTENT_REWRITER, useExisting: ClaudeContentRewriter },
    ProviderContentRewriteQueueService,
    ProviderContentRewriteService,
    ProviderContentRewriteProcessor,
    ProviderAdminService,
    ProviderSiteDeletionService,
    ProviderRoomImportService,
    ProviderRoomRatesService,
    ProviderNightAvailabilityService,
    ProviderCancellationPreviewService,
    ProviderRoomPhotosService,
    ProviderGuestReviewsService,
  ],
  exports: [
    ProviderContentRewriteService,
    ProviderRoomPhotosService,
    ProviderRoomImportService,
    ProviderRoomRatesService,
    ProviderNightAvailabilityService,
    ProviderCancellationPreviewService,
    ACCOMMODATION_PROVIDER,
    AccommodationProviderRegistry,
    NuiteeProvider,
    ProviderAdminService,
    TypeOrmModule,
  ],
})
export class ProvidersModule {}
