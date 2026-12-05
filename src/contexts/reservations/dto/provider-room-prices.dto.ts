import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsDateString,
  IsInt,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from "class-validator";

import {
  MAX_DECLARED_DOGS,
  ReservationDogDto,
} from "./quote-reservation.dto";

/**
 * Provider site (Nuitee), dates first: live price of every active room for
 * the stay, before the traveler picks a room (/reservar step 1).
 */
export class ProviderRoomPricesDto {
  @IsInt()
  @Min(1)
  site_id!: number;

  @IsDateString()
  checkin!: string;

  @IsDateString()
  checkout!: string;

  @IsInt()
  @Min(1)
  @Max(50)
  guests!: number;

  /** Ages (0-17) of the children counted in `guests`. Omitted = all adults. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(17, { each: true })
  children_ages?: number[];

  /**
   * Traveler dogs (weight/PPP): every room is checked against the dog
   * policy; incompatible rooms come back disabled and are never priced
   * with the provider.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_DECLARED_DOGS)
  @ValidateNested({ each: true })
  @Type(() => ReservationDogDto)
  dogs?: ReservationDogDto[];
}
