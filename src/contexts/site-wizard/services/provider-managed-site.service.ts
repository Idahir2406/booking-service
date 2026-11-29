import { ConflictException, Injectable } from "@nestjs/common";

import { LegacyDbService } from "@/shared/legacy-db/legacy-db.service";
import {
  LEGACY_CUSTOMER,
  LEGACY_TABLE,
  legacyTableSql,
} from "@/shared/legacy-db/legacy-tables";

import {
  isProviderMode,
  PROVIDER_MANAGED_CODE,
  PROVIDER_MANAGED_MESSAGE,
} from "../utils/provider-managed.utils";

interface ProfileModeRow {
  profile_mode: string | null;
}

export function providerManagedException(
  message: string = PROVIDER_MANAGED_MESSAGE,
): ConflictException {
  return new ConflictException({ code: PROVIDER_MANAGED_CODE, message });
}

/** profile_mode lookups of the wizard (unknown site = not provider). */
@Injectable()
export class ProviderManagedSiteService {
  constructor(private readonly legacyDb: LegacyDbService) {}

  async isProviderSite(siteId: number): Promise<boolean> {
    const row = await this.legacyDb.queryOne<ProfileModeRow>(
      `SELECT profile_mode FROM ${legacyTableSql(LEGACY_TABLE.SITES1)}
       WHERE id = ? AND customer = ?`,
      [siteId, LEGACY_CUSTOMER],
    );
    return isProviderMode(row?.profile_mode);
  }

  /** 409 { code: 'provider_managed' } for provider sites. */
  async assertNotProvider(siteId: number): Promise<void> {
    if (await this.isProviderSite(siteId)) {
      throw providerManagedException();
    }
  }
}
