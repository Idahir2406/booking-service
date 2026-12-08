import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository } from "typeorm";

import { DogSizeEntity } from "@/contexts/dog-sizes/entities/dog-size.entity";
import { SpeciesEntity } from "@/contexts/species/entities/species.entity";
import { UnitPetPolicyEntity } from "@/contexts/pet-policies/entities/unit-pet-policy.entity";

/** Nombre de la especie perro en el catálogo (mismo valor que el wizard de alta). */
const DOG_SPECIES_NAME = "Perro";

/**
 * Resumen público de la política de perros de UNA habitación, para pintarlo en las cards del
 * paso de habitaciones antes de elegir fechas. Sin texto libre (notes / left_alone_conditions):
 * eso solo sale en el snapshot de la reserva ya pagada (C2, igual que PublicDogPolicySummary).
 */
export interface PublicRoomDogPolicy {
  complete: boolean;
  max_size: { id: number; name: string; slug: string; rank: number } | null;
  max_size_unlimited: boolean;
  ppp_allowed: boolean | null;
  supplement_mode: string | null;
  supplement_amount: number | null;
  left_alone: string | null;
  deposit_required: boolean | null;
  deposit_amount: number | null;
  deposit_return: string | null;
  deposit_return_days: number | null;
  zones: Array<{ name: string; allows_dining: boolean }>;
}

@Injectable()
export class RoomDogPolicyPublicService {
  constructor(
    @InjectRepository(SpeciesEntity)
    private readonly speciesRepository: Repository<SpeciesEntity>,
    @InjectRepository(DogSizeEntity)
    private readonly dogSizesRepository: Repository<DogSizeEntity>,
    @InjectRepository(UnitPetPolicyEntity)
    private readonly policiesRepository: Repository<UnitPetPolicyEntity>,
  ) {}

  /**
   * Devuelve Map<room_id, PublicRoomDogPolicy>. Habitación sin política → no aparece en el Map
   * (el cliente la trata como "sin responder").
   */
  async summarizeByRoomIds(
    roomIds: number[],
  ): Promise<Map<number, PublicRoomDogPolicy>> {
    const result = new Map<number, PublicRoomDogPolicy>();
    if (roomIds.length === 0) {
      return result;
    }

    const species = await this.speciesRepository.findOne({
      where: { name: DOG_SPECIES_NAME },
    });
    if (!species) {
      return result;
    }

    const [sizes, policies] = await Promise.all([
      this.dogSizesRepository.find({
        where: { species_id: species.id },
        order: { rank: "ASC" },
      }),
      this.policiesRepository.find({
        where: { room_id: In(roomIds), species_id: species.id },
        relations: { zones: { zone: true } },
      }),
    ]);

    const topRank = sizes.at(-1)?.rank ?? null;
    const sizeById = new Map(sizes.map(size => [size.id, size]));

    for (const policy of policies) {
      const size =
        policy.max_size_id === null
          ? undefined
          : sizeById.get(policy.max_size_id);
      const maxSize = size
        ? { id: size.id, name: size.name, slug: size.slug, rank: size.rank }
        : null;
      const maxSizeUnlimited =
        size !== undefined &&
        (size.max_kg === null || size.rank === topRank);

      result.set(policy.room_id, {
        complete: policy.max_size_id !== null && policy.ppp_allowed !== null,
        max_size: maxSize,
        max_size_unlimited: maxSizeUnlimited,
        ppp_allowed:
          policy.ppp_allowed === null ? null : Boolean(policy.ppp_allowed),
        supplement_mode: policy.supplement_mode,
        supplement_amount:
          policy.supplement_amount === null
            ? null
            : Number(policy.supplement_amount),
        left_alone: policy.left_alone,
        deposit_required:
          policy.deposit_required === null
            ? null
            : Boolean(policy.deposit_required),
        deposit_amount:
          policy.deposit_amount === null ? null : Number(policy.deposit_amount),
        deposit_return: policy.deposit_return,
        deposit_return_days: policy.deposit_return_days,
        zones: (policy.zones ?? []).map(zone => ({
          name: zone.zone.name,
          allows_dining: Boolean(zone.allows_dining),
        })),
      });
    }

    return result;
  }
}
