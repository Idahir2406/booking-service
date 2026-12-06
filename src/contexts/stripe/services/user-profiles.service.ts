import { Injectable, NotFoundException } from "@nestjs/common";

import { UserProfile } from "@/src/types/user-profile.types";

import {
  LEGACY_CUSTOMER,
  LEGACY_TABLE,
  legacyTableSql,
} from "@/shared/legacy-db/legacy-tables";

import { envs } from "../../shared/configs/envs";
import { MysqlService } from "../../shared/services/mysql.service";

@Injectable()
export class UserProfilesService {
  constructor(private readonly mysqlService: MysqlService) {}

  private tableName() {
    return `${envs.DB_PREFIX}user_profiles`;
  }

  async findById(userId: number): Promise<UserProfile | undefined> {
    return this.mysqlService.queryOne<UserProfile>(
      `SELECT id, email, name, role, stripe_account_id FROM ${this.tableName()} WHERE id = ?`,
      [userId],
    );
  }

  /**
   * Booking listings are public only while their host can charge
   * (Stripe Connect charges_enabled + details_submitted): approved booking
   * sites of the host go to active 'S' when ready and back to 'N' when not.
   * Pending / rejected sites and legacy / provider sites are never touched.
   * Returns the number of sites whose visibility changed.
   */
  async syncBookingListingVisibility(
    userId: number,
    canCharge: boolean,
  ): Promise<number> {
    if (!Number.isInteger(userId) || userId <= 0) {
      return 0;
    }
    const target = canCharge ? "S" : "N";
    const result = await this.mysqlService.query<unknown>(
      `UPDATE ${legacyTableSql(LEGACY_TABLE.SITES1)} s
       JOIN site_settings ss ON ss.site_id = s.id
       SET s.active = ?
       WHERE s.customer = ? AND s.user_id = ? AND s.profile_mode = 'booking'
         AND ss.review_status = 'approved' AND UPPER(COALESCE(s.active, '')) <> ?`,
      [target, LEGACY_CUSTOMER, userId, target],
    );
    const affected = (result as unknown as { affectedRows?: number })
      .affectedRows;
    return typeof affected === "number" ? affected : 0;
  }

  async findByStripeAccountId(
    stripeAccountId: string,
  ): Promise<UserProfile | undefined> {
    return this.mysqlService.queryOne<UserProfile>(
      `SELECT id, email, name, role, stripe_account_id FROM ${this.tableName()} WHERE stripe_account_id = ?`,
      [stripeAccountId],
    );
  }

  async saveStripeAccountId(
    userId: number,
    stripeAccountId: string,
  ): Promise<UserProfile> {
    const profile = await this.findById(userId);
    if (!profile) {
      throw new NotFoundException(`User profile with id ${userId} not found`);
    }

    await this.mysqlService.query(
      `UPDATE ${this.tableName()} SET stripe_account_id = ? WHERE id = ?`,
      [stripeAccountId, userId],
    );

    return {
      ...profile,
      stripe_account_id: stripeAccountId,
    };
  }
}
