import type {
  ClaimProfile,
  ClaimProperty,
  ClaimSite,
  DogCatalogLabels,
  InvitationPatch,
  MaxPetsSetting,
  NewInvitation,
  NewProfile,
  ProfilePatch,
  PropertyPatch,
  ProviderClaimsStore,
  ProviderClaimsTx,
  StoredInvitation,
} from "../domain/provider-claims.port";

import { Injectable } from "@nestjs/common";
import { InjectDataSource } from "@nestjs/typeorm";
import { DataSource, EntityManager } from "typeorm";

import { CommonZoneEntity } from "../../common-zones/entities/common-zone.entity";
import { DogSizeEntity } from "../../dog-sizes/entities/dog-size.entity";
import { ProviderAdminService } from "../../providers/admin/services/provider-admin.service";
import { PROVIDER_NAME } from "../../providers/domain/provider.types";
import {
  PROVIDER_PROPERTY_STATUS,
  ProviderPropertyEntity,
} from "../../providers/entities/provider-property.entity";
import { LegacyDbService } from "../../shared/legacy-db/legacy-db.service";
import {
  LEGACY_CUSTOMER,
  LEGACY_TABLE,
  legacyTableSql,
} from "../../shared/legacy-db/legacy-tables";
import { SiteSettingsEntity } from "../../site-wizard/entities/site-settings.entity";
import { SpeciesEntity } from "../../species/entities/species.entity";
import { type InvitationStatus } from "../domain/provider-claim";
import { ProviderHostInvitationEntity } from "../entities/provider-host-invitation.entity";

const DOG_SPECIES_NAME = "Perro";
const FOR_UPDATE = "FOR UPDATE";

interface SiteSqlRow {
  id: number;
  name: string | null;
  alias_l1: string | null;
  email: string | null;
  user_id: number | null;
  profile_mode: string | null;
}

interface ProfileSqlRow {
  id: number;
  email: string;
  password: string | null;
  role: string;
  name: string | null;
}

interface CountRow {
  total: number | string;
}

function toInvitation(entity: ProviderHostInvitationEntity): StoredInvitation {
  return {
    id: Number(entity.id),
    site_id: Number(entity.site_id),
    email: entity.email,
    token_hash: entity.token_hash,
    status: entity.status,
    expires_at: entity.expires_at,
    used_at: entity.used_at ?? null,
    claimed_user_id:
      entity.claimed_user_id === null ? null : Number(entity.claimed_user_id),
    reminders_sent: Number(entity.reminders_sent ?? 0),
    last_sent_at: entity.last_sent_at ?? null,
    submitted_at: entity.submitted_at ?? null,
    reviewed_at: entity.reviewed_at ?? null,
    reject_reason: entity.reject_reason ?? null,
    invited_by: entity.invited_by ?? null,
    created_at: entity.created_at,
    updated_at: entity.updated_at,
  };
}

class SqlProviderClaimsTx implements ProviderClaimsTx {
  constructor(
    protected readonly legacyDb: LegacyDbService,
    protected readonly admin: ProviderAdminService,
    protected readonly manager: EntityManager,
    private readonly inTransaction: boolean,
  ) {}

  private lockOption(lock: boolean | undefined) {
    return lock && this.inTransaction
      ? { lock: { mode: "pessimistic_write" as const } }
      : {};
  }

  private lockSql(lock: boolean | undefined): string {
    return lock && this.inTransaction ? FOR_UPDATE : "";
  }

  private invitations() {
    return this.manager.getRepository(ProviderHostInvitationEntity);
  }

  async findInvitationByHash(
    hash: string,
    lock?: boolean,
  ): Promise<StoredInvitation | null> {
    const row = await this.invitations().findOne({
      where: { token_hash: hash },
      ...this.lockOption(lock),
    });
    return row ? toInvitation(row) : null;
  }

  async findLatestInvitation(
    siteId: number,
    lock?: boolean,
  ): Promise<StoredInvitation | null> {
    const row = await this.invitations().findOne({
      where: { site_id: siteId },
      order: { id: "DESC" },
      ...this.lockOption(lock),
    });
    return row ? toInvitation(row) : null;
  }

  async findInvitationsByStatus(
    status: InvitationStatus,
    limit: number,
  ): Promise<StoredInvitation[]> {
    const rows = await this.invitations().find({
      where: { status },
      order: { id: "ASC" },
      take: limit,
    });
    return rows.map(toInvitation);
  }

  async insertInvitation(input: NewInvitation): Promise<StoredInvitation> {
    const repository = this.invitations();
    const saved = await repository.save(
      repository.create({
        site_id: input.site_id,
        email: input.email,
        token_hash: input.token_hash,
        expires_at: input.expires_at,
        last_sent_at: input.last_sent_at,
        invited_by: input.invited_by,
        reminders_sent: 0,
        used_at: null,
        claimed_user_id: null,
        submitted_at: null,
        reviewed_at: null,
        reject_reason: null,
      }),
    );
    return toInvitation(saved);
  }

  async updateInvitation(id: number, patch: InvitationPatch): Promise<void> {
    await this.invitations().update(id, patch);
  }

  async findSite(siteId: number, lock?: boolean): Promise<ClaimSite | null> {
    const row = await this.legacyDb.queryOne<SiteSqlRow>(
      `SELECT id, name, alias_l1, email, user_id, profile_mode
       FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE id = ? AND customer = ? ${this.lockSql(lock)}`,
      [siteId, LEGACY_CUSTOMER],
      this.manager,
    );
    if (!row) {
      return null;
    }
    const userId = row.user_id === null ? null : Number(row.user_id);
    return {
      id: Number(row.id),
      name: row.name,
      alias: row.alias_l1,
      email: row.email,
      user_id: userId !== null && userId > 0 ? userId : null,
      profile_mode: row.profile_mode,
    };
  }

  async countOtherSitesWithEmail(
    email: string,
    siteId: number,
  ): Promise<number> {
    const row = await this.legacyDb.queryOne<CountRow>(
      `SELECT COUNT(*) AS total FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE customer = ? AND id <> ? AND (email = ? OR email2 = ?)`,
      [LEGACY_CUSTOMER, siteId, email, email],
      this.manager,
    );
    return Number(row?.total ?? 0);
  }

  async countOtherSitesOwnedByUser(
    userId: number,
    siteId: number,
  ): Promise<number> {
    const row = await this.legacyDb.queryOne<CountRow>(
      `SELECT COUNT(*) AS total FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE customer = ? AND id <> ? AND user_id = ?`,
      [LEGACY_CUSTOMER, siteId, userId],
      this.manager,
    );
    return Number(row?.total ?? 0);
  }

  async claimSite(siteId: number, userId: number, email: string): Promise<void> {
    await this.legacyDb.query(
      `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES1)}
       SET user_id = ?, email = ?, accepted = 'S'
       WHERE id = ? AND customer = ?`,
      [userId, email, siteId, LEGACY_CUSTOMER],
      this.manager,
    );
  }

  async findProfileByEmail(
    email: string,
    lock?: boolean,
  ): Promise<ClaimProfile | null> {
    const row = await this.legacyDb.queryOne<ProfileSqlRow>(
      `SELECT id, email, password, role, name
       FROM ${legacyTableSql(LEGACY_TABLE.USER_PROFILES)}
       WHERE email = ? LIMIT 1 ${this.lockSql(lock)}`,
      [email],
      this.manager,
    );
    return row
      ? {
          id: Number(row.id),
          email: row.email,
          password: row.password,
          role: String(row.role ?? ""),
          name: row.name,
        }
      : null;
  }

  /** Same columns as the PHP host signup (usregister_sendMail.php). */
  async insertProfile(input: NewProfile): Promise<number> {
    const result = await this.legacyDb.query<unknown>(
      `INSERT INTO ${legacyTableSql(LEGACY_TABLE.USER_PROFILES)}
         (email, name, password, role)
       VALUES (?, ?, ?, ?)`,
      [input.email, input.name, input.password, input.role],
      this.manager,
    );
    const insertId = Number(
      (result as unknown as { insertId?: number }).insertId ?? 0,
    );
    if (insertId > 0) {
      return insertId;
    }
    const row = await this.legacyDb.queryOne<{ id: number }>(
      "SELECT LAST_INSERT_ID() AS id",
      [],
      this.manager,
    );
    const id = Number(row?.id ?? 0);
    if (id <= 0) {
      throw new Error("juser_profiles insert returned no id");
    }
    return id;
  }

  async updateProfile(id: number, patch: ProfilePatch): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.name !== undefined) {
      sets.push("name = ?");
      params.push(patch.name);
    }
    if (patch.role !== undefined) {
      sets.push("role = ?");
      params.push(patch.role);
    }
    if (patch.password !== undefined) {
      sets.push("password = ?");
      params.push(patch.password);
    }
    if (sets.length === 0) {
      return;
    }
    await this.legacyDb.query(
      `UPDATE ${legacyTableSql(LEGACY_TABLE.USER_PROFILES)}
       SET ${sets.join(", ")} WHERE id = ?`,
      [...params, id],
      this.manager,
    );
  }

  async findProperty(
    siteId: number,
    lock?: boolean,
  ): Promise<ClaimProperty | null> {
    const row = await this.manager
      .getRepository(ProviderPropertyEntity)
      .findOne({
        where: { site_id: siteId, provider: PROVIDER_NAME.NUITEE },
        ...this.lockOption(lock),
      });
    if (!row || row.status === PROVIDER_PROPERTY_STATUS.DELISTED) {
      return null;
    }
    return {
      id: Number(row.id),
      site_id: Number(row.site_id),
      status: row.status,
      pets_snapshot: row.pets_snapshot ?? null,
      pets_draft: row.pets_draft ?? null,
      pets_changes_pending: Boolean(row.pets_changes_pending),
    };
  }

  async updateProperty(id: number, patch: PropertyPatch): Promise<void> {
    await this.manager.getRepository(ProviderPropertyEntity).update(id, patch);
  }

  async publishProperty(siteId: number): Promise<void> {
    if (this.inTransaction) {
      await this.admin.applyStatus(
        this.manager,
        siteId,
        PROVIDER_PROPERTY_STATUS.ACTIVE,
      );
      return;
    }
    await this.legacyDb.transaction(manager =>
      this.admin.applyStatus(manager, siteId, PROVIDER_PROPERTY_STATUS.ACTIVE),
    );
  }

  async findMaxPets(siteId: number): Promise<MaxPetsSetting | null> {
    const row = await this.manager
      .getRepository(SiteSettingsEntity)
      .findOne({ where: { site_id: siteId } });
    return row
      ? {
          max_pets: row.max_pets === null ? null : Number(row.max_pets),
          max_pets_unlimited: Boolean(row.max_pets_unlimited),
          dog_policy_confirmed: Number(row.wizard_step ?? 0) >= 4,
        }
      : null;
  }

  async loadDogCatalog(): Promise<DogCatalogLabels> {
    const species = await this.manager
      .getRepository(SpeciesEntity)
      .findOne({ where: { name: DOG_SPECIES_NAME } });
    const [sizes, zones] = await Promise.all([
      species
        ? this.manager.getRepository(DogSizeEntity).find({
            where: { species_id: species.id },
            order: { rank: "ASC" },
          })
        : Promise.resolve([]),
      this.manager.getRepository(CommonZoneEntity).find({
        order: { sort_order: "ASC", id: "ASC" },
      }),
    ]);
    return {
      sizes: sizes.map(size => ({
        id: size.id,
        name: size.name,
        rank: Number(size.rank),
        max_kg: size.max_kg === null ? null : Number(size.max_kg),
      })),
      zones: zones.map(zone => ({ id: zone.id, name: zone.name })),
    };
  }
}

/** ProviderClaimsStore over the shared MySQL connection (legacy tables). */
@Injectable()
export class SqlProviderClaimsStore
  extends SqlProviderClaimsTx
  implements ProviderClaimsStore
{
  constructor(
    legacyDb: LegacyDbService,
    admin: ProviderAdminService,
    @InjectDataSource() dataSource: DataSource,
  ) {
    super(legacyDb, admin, dataSource.manager, false);
  }

  transaction<T>(work: (tx: ProviderClaimsTx) => Promise<T>): Promise<T> {
    return this.legacyDb.transaction(manager =>
      work(new SqlProviderClaimsTx(this.legacyDb, this.admin, manager, true)),
    );
  }
}
