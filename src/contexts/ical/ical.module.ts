import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";

import { AvailabilityEntity } from "../availability/entities/availability.entity";
import { BlocksEntity } from "../blocks/entities/blocks.entity";
import { MailModule } from "../mail/mail.module";
import { ReservationEntity } from "../reservations/entities/reservation.entity";
import { RoomEntity } from "../rooms/entities/room.entity";
import { LegacyDbModule } from "../shared/legacy-db/legacy-db.module";
import { SiteHistoryModule } from "../site-history/site-history.module";
import { IcalExportController } from "./api/ical-export.controller";
import { IcalInternalController } from "./api/ical-internal.controller";
import { IcalConflictEntity } from "./entities/ical-conflict.entity";
import { IcalFeedEntity } from "./entities/ical-feed.entity";
import { IcalFetcher } from "./infrastructure/ical-fetcher";
import { IcalCronsService } from "./services/ical-crons.service";
import { IcalExportService } from "./services/ical-export.service";
import { IcalFeedsService } from "./services/ical-feeds.service";
import { IcalNotifierService } from "./services/ical-notifier.service";
import { IcalSyncService } from "./services/ical-sync.service";

/**
 * iCal availability sync (import of host calendars + public .ics export).
 * Leaf module: it reads reservations / blocks / rooms / availability through
 * their entities only, so ReservationModule can import it (pre-checkout
 * sync) without a cycle.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      IcalFeedEntity,
      IcalConflictEntity,
      BlocksEntity,
      RoomEntity,
      ReservationEntity,
      AvailabilityEntity,
    ]),
    MailModule,
    LegacyDbModule,
    SiteHistoryModule,
  ],
  controllers: [IcalInternalController, IcalExportController],
  providers: [
    { provide: IcalFetcher, useFactory: () => new IcalFetcher() },
    IcalNotifierService,
    IcalSyncService,
    IcalCronsService,
    IcalFeedsService,
    IcalExportService,
  ],
  exports: [IcalCronsService],
})
export class IcalModule {}
