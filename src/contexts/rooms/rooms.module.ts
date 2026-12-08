import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";

import { DogSizeEntity } from "@/contexts/dog-sizes/entities/dog-size.entity";
import { UnitPetPolicyEntity } from "@/contexts/pet-policies/entities/unit-pet-policy.entity";
import { SpeciesEntity } from "@/contexts/species/entities/species.entity";
import { SiteHistoryModule } from "@/contexts/site-history/site-history.module";
import { SiteUnitEntity } from "@/contexts/site-unit/entities/site-unit.entity";

import { RoomsController } from "./api/rooms.controller";
import { RoomEntity } from "./entities/room.entity";
import { RoomBoardOptionEntity } from "./entities/room-board-option.entity";
import { RoomExtraEntity } from "./entities/room-extra.entity";
import { RoomBoardOptionsService } from "./services/room-board-options.service";
import { RoomExtrasService } from "./services/room-extras.service";
import { RoomDogPolicyPublicService } from "./services/room-dog-policy-public.service";
import { RoomsService } from "./services/rooms.service";

@Module({
  imports: [
    SiteHistoryModule,
    TypeOrmModule.forFeature([
      RoomEntity,
      RoomBoardOptionEntity,
      RoomExtraEntity,
      SiteUnitEntity,
      SpeciesEntity,
      DogSizeEntity,
      UnitPetPolicyEntity,
    ]),
  ],
  controllers: [RoomsController],
  providers: [
    RoomsService,
    RoomBoardOptionsService,
    RoomExtrasService,
    RoomDogPolicyPublicService,
  ],
  exports: [RoomsService, RoomBoardOptionsService, RoomExtrasService],
})
export class RoomsModule {}
