import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";

import { MailModule } from "../mail/mail.module";
import { ProvidersModule } from "../providers/providers.module";
import { LegacyDbModule } from "../shared/legacy-db/legacy-db.module";
import { ProviderClaimsController } from "./api/provider-claims.controller";
import { ProviderClaimsAdminController } from "./api/provider-claims-admin.controller";
import { PROVIDER_CLAIMS_STORE } from "./domain/provider-claims.port";
import { ProviderHostInvitationEntity } from "./entities/provider-host-invitation.entity";
import { SqlProviderClaimsStore } from "./infrastructure/sql-provider-claims.store";
import { ProviderClaimsService } from "./services/provider-claims.service";
import { ProviderClaimsCronsService } from "./services/provider-claims-crons.service";
import { ProviderClaimsMailerService } from "./services/provider-claims-mailer.service";
import { ProviderInvitationsService } from "./services/provider-invitations.service";

/**
 * Hotel claims its imported provider profile (plan provider-host-claim):
 * admin invitation/review routes under /v1/admin/providers/nuitee/sites/*
 * and hotel routes under /v1/provider-claims/*, all internal.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([ProviderHostInvitationEntity]),
    ProvidersModule,
    LegacyDbModule,
    MailModule,
  ],
  controllers: [ProviderClaimsAdminController, ProviderClaimsController],
  providers: [
    SqlProviderClaimsStore,
    { provide: PROVIDER_CLAIMS_STORE, useExisting: SqlProviderClaimsStore },
    ProviderClaimsMailerService,
    ProviderInvitationsService,
    ProviderClaimsService,
    ProviderClaimsCronsService,
  ],
})
export class ProviderClaimsModule {}
