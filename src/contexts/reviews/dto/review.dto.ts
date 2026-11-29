import { Transform, Type } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";

import {
  REVIEW_ADMIN_FILTER,
  REVIEW_HOST_FILTER,
  REVIEW_LIMITS,
  REVIEW_REPORT_REASONS,
  type ReviewAdminFilter,
  type ReviewHostFilter,
  type ReviewReportReason,
} from "../domain/review.constants";

const trimString = ({ value }: { value: unknown }): unknown =>
  typeof value === "string" ? value.trim() : value;

function Rating(): PropertyDecorator {
  return (target, key) => {
    IsInt()(target, key);
    Min(REVIEW_LIMITS.RATING_MIN)(target, key);
    Max(REVIEW_LIMITS.RATING_MAX)(target, key);
  };
}

/** Body of `POST /v1/traveler/:user_id/reservations/:id/review`. */
export class CreateReviewDto {
  @Rating()
  rating_overall!: number;

  @Rating()
  rating_dog_treatment!: number;

  @Rating()
  rating_dog_facilities!: number;

  @Rating()
  rating_cleanliness!: number;

  @Rating()
  rating_location!: number;

  @Rating()
  rating_value!: number;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(REVIEW_LIMITS.TITLE_MAX)
  title?: string;

  @Transform(trimString)
  @IsString()
  @MinLength(REVIEW_LIMITS.BODY_MIN)
  @MaxLength(REVIEW_LIMITS.BODY_MAX)
  body!: string;
}

/** Body of `POST /v1/hosts/sites/:site_id/reviews/:review_id/reply`. */
export class ReplyReviewDto {
  @Transform(trimString)
  @IsString()
  @MinLength(REVIEW_LIMITS.REPLY_MIN)
  @MaxLength(REVIEW_LIMITS.REPLY_MAX)
  body!: string;
}

/** Host report: `POST /v1/hosts/sites/:site_id/reviews/:review_id/report`. */
export class ReportReviewDto {
  @IsIn([...REVIEW_REPORT_REASONS])
  reason!: ReviewReportReason;

  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(REVIEW_LIMITS.REPORT_DETAIL_MAX)
  detail?: string;
}

/** Logged-in user report: `POST /v1/reviews/:review_id/reports` (PHP puts user_id). */
export class UserReportReviewDto extends ReportReviewDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  user_id!: number;
}

export class ReviewPageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(REVIEW_LIMITS.PUBLIC_PAGE_MAX)
  limit: number = REVIEW_LIMITS.PUBLIC_PAGE_DEFAULT;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(REVIEW_LIMITS.MAX_OFFSET)
  offset = 0;
}

/** `GET /v1/reviews/summaries?site_ids=1,2,3` (search cards). */
export class ReviewSummariesQueryDto {
  @IsString()
  @Matches(/^\d{1,10}(,\d{1,10}){0,59}$/)
  site_ids!: string;
}

export class HostReviewListQueryDto {
  @IsOptional()
  @IsIn(Object.values(REVIEW_HOST_FILTER))
  filter: ReviewHostFilter = REVIEW_HOST_FILTER.ALL;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(REVIEW_LIMITS.LIST_PAGE_MAX)
  limit = 20;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(REVIEW_LIMITS.MAX_OFFSET)
  offset = 0;
}

export class AdminReviewListQueryDto {
  @IsOptional()
  @IsIn(Object.values(REVIEW_ADMIN_FILTER))
  filter: ReviewAdminFilter = REVIEW_ADMIN_FILTER.ALL;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  site_id?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(REVIEW_LIMITS.LIST_PAGE_MAX)
  limit = 25;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(REVIEW_LIMITS.MAX_OFFSET)
  offset = 0;
}

/** hide / unhide / dismiss / reply visibility (admino). */
export class ModerateReviewDto {
  @IsOptional()
  @Transform(trimString)
  @IsString()
  @MaxLength(REVIEW_LIMITS.MODERATION_NOTE_MAX)
  note?: string;
}

export class ReplyVisibilityDto extends ModerateReviewDto {
  @IsIn(["hidden", "visible"])
  visibility!: "hidden" | "visible";
}
