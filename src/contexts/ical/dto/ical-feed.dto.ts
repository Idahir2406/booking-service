import {
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from "class-validator";

import {
  ICAL_FEED_EDITABLE_STATUSES,
  ICAL_FEED_SOURCES,
  ICAL_LIMITS,
  type IcalFeedSource,
  type IcalFeedStatus,
} from "../domain/ical.constants";

export class CreateIcalFeedDto {
  /** Checked again by the service (scheme, port, public address). */
  @IsString()
  @MinLength(8)
  @MaxLength(ICAL_LIMITS.MAX_URL_LENGTH)
  url!: string;

  @IsIn(ICAL_FEED_SOURCES)
  source!: IcalFeedSource;

  @IsOptional()
  @IsString()
  @MaxLength(ICAL_LIMITS.MAX_LABEL_LENGTH)
  label?: string | null;
}

export class UpdateIcalFeedDto {
  @IsOptional()
  @IsString()
  @MaxLength(ICAL_LIMITS.MAX_LABEL_LENGTH)
  label?: string | null;

  /** `error` is only set by the sync. */
  @IsOptional()
  @IsIn(ICAL_FEED_EDITABLE_STATUSES)
  status?: IcalFeedStatus;
}
