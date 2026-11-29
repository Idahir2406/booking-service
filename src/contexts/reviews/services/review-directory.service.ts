import { Injectable, Logger } from "@nestjs/common";

import { envs } from "../../shared/configs/envs";
import { MysqlService } from "../../shared/services/mysql.service";

export interface ReviewProfileRow {
  id: number;
  name: string | null;
  email: string | null;
}

export interface ReviewSiteRow {
  id: number;
  name: string | null;
  poblacio: string | null;
  email?: string | null;
  user_id?: number | string | null;
  profile_mode?: string | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function uniqueIds(ids: readonly number[]): number[] {
  return [...new Set(ids.filter(id => Number.isInteger(id) && id > 0))];
}

/**
 * Legacy PHP-owned tables (user_profiles, sites1) read with batched IN
 * queries. Never throws: an unreadable table only means an empty map.
 */
@Injectable()
export class ReviewDirectoryService {
  private readonly logger = new Logger(ReviewDirectoryService.name);

  constructor(private readonly mysqlService: MysqlService) {}

  async profiles(ids: readonly number[]): Promise<Map<number, ReviewProfileRow>> {
    const list = uniqueIds(ids);
    const map = new Map<number, ReviewProfileRow>();
    if (list.length === 0) {
      return map;
    }
    try {
      const rows = await this.mysqlService.query<ReviewProfileRow>(
        `SELECT id, name, email FROM \`${envs.DB_PREFIX}user_profiles\` WHERE id IN (?)`,
        [list],
      );
      for (const row of rows) {
        map.set(Number(row.id), row);
      }
    } catch (error) {
      this.logger.warn(`Review profiles lookup failed: ${errorMessage(error)}`);
    }
    return map;
  }

  async sites(ids: readonly number[]): Promise<Map<number, ReviewSiteRow>> {
    const list = uniqueIds(ids);
    const map = new Map<number, ReviewSiteRow>();
    if (list.length === 0) {
      return map;
    }
    try {
      const rows = await this.mysqlService.query<ReviewSiteRow>(
        `SELECT id, name, poblacio, email, user_id, profile_mode FROM \`${envs.DB_PREFIX}sites1\` WHERE id IN (?)`,
        [list],
      );
      for (const row of rows) {
        map.set(Number(row.id), row);
      }
    } catch (error) {
      this.logger.warn(`Review sites lookup failed: ${errorMessage(error)}`);
    }
    return map;
  }

  async site(id: number): Promise<ReviewSiteRow | null> {
    return (await this.sites([id])).get(id) ?? null;
  }

  async profile(id: number): Promise<ReviewProfileRow | null> {
    return (await this.profiles([id])).get(id) ?? null;
  }
}
