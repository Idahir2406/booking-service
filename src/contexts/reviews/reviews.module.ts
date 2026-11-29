import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";

import { MailModule } from "../mail/mail.module";
import { ReservationSnapshotEntity } from "../payments/entities/reservation-snapshot.entity";
import { ReservationEntity } from "../reservations/entities/reservation.entity";
import { ReservationEventEntity } from "../reservations/entities/reservation-event.entity";
import { MysqlService } from "../shared/services/mysql.service";
import {
  HostReviewsController,
  PublicReviewsController,
  ReviewsAdminController,
  TravelerReviewsController,
} from "./api/reviews.controller";
import { ReviewRequestEntity } from "./entities/review-request.entity";
import { SiteReviewEntity } from "./entities/site-review.entity";
import { SiteReviewReportEntity } from "./entities/site-review-report.entity";
import { SiteReviewStatsEntity } from "./entities/site-review-stats.entity";
import { ReviewCronsService } from "./services/review-crons.service";
import { ReviewDirectoryService } from "./services/review-directory.service";
import { ReviewNotificationService } from "./services/review-notification.service";
import { ReviewStatsService } from "./services/review-stats.service";
import { ReviewsAdminService } from "./services/reviews-admin.service";
import { ReviewsService } from "./services/reviews.service";

/**
 * Reviews (reseñas, 2026-11-27). Leaf module: reads reservations / events /
 * snapshots through their entities (no ReservationModule import, no cycle).
 * Every route is internal (X-Internal-Key).
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      SiteReviewEntity,
      SiteReviewReportEntity,
      SiteReviewStatsEntity,
      ReviewRequestEntity,
      ReservationEntity,
      ReservationEventEntity,
      ReservationSnapshotEntity,
    ]),
    MailModule,
  ],
  controllers: [
    TravelerReviewsController,
    HostReviewsController,
    PublicReviewsController,
    ReviewsAdminController,
  ],
  providers: [
    ReviewsService,
    ReviewsAdminService,
    ReviewStatsService,
    ReviewDirectoryService,
    ReviewNotificationService,
    ReviewCronsService,
    MysqlService,
  ],
})
export class ReviewsModule {}
