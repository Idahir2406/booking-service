import { Injectable, OnModuleDestroy } from "@nestjs/common";
import mysql, { Pool } from "mysql2/promise";

import { envs } from "../configs/envs";

/**
 * MysqlService is listed as a provider in several modules, so Nest builds one
 * instance per module. The pool is shared at module scope so every instance
 * reuses the same connections instead of opening its own pool of 10
 * (Hostinger caps connections per DB user; see error 1040 on 2026-11-23).
 */
let sharedPool: Pool | null = null;
let instances = 0;

function getSharedPool(): Pool {
  if (!sharedPool) {
    sharedPool = mysql.createPool({
      host: envs.DB_HOST,
      port: envs.DB_PORT,
      user: envs.DB_USERNAME,
      password: envs.DB_PASSWORD,
      database: envs.DB_DATABASE,
      waitForConnections: true,
      connectionLimit: 4,
      maxIdle: 2,
      idleTimeout: 30_000,
      queueLimit: 0,
    });
  }
  return sharedPool;
}

@Injectable()
export class MysqlService implements OnModuleDestroy {
  private readonly pool: Pool;

  constructor() {
    this.pool = getSharedPool();
    instances += 1;
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const [rows] = await this.pool.query(sql, params);
    return rows as T[];
  }

  async queryOne<T>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T | undefined> {
    const rows = await this.query<T>(sql, params);
    return rows[0] ?? undefined;
  }

  async onModuleDestroy() {
    instances -= 1;
    if (instances <= 0 && sharedPool) {
      const pool = sharedPool;
      sharedPool = null;
      await pool.end();
    }
  }
}
