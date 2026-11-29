import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Host "Estadísticas" tab (2026-11-27):
// site_daily_views = one row per (site, day) with the listing page views.
// Written by web/php/pageSitesElement.php (inc/site_views_lib.php) with ONE
// upsert per view (INSERT ... ON DUPLICATE KEY UPDATE views = views + 1),
// deduped per PHP session / site / day, bots and the owner skipped.
// Read by GET /v1/hosts/sites/:site_id/stats (monthly sums). The primary key
// (site_id, day) serves both the upsert and the range reads; no other index.
// down: drops the table (the counts are lost, on purpose).

const TABLE = "site_daily_views";

export class SiteDailyViews1791500000026 implements MigrationInterface {
  name = "SiteDailyViews1791500000026";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS \`${TABLE}\` (
        \`site_id\` int NOT NULL,
        \`day\` date NOT NULL,
        \`views\` int unsigned NOT NULL DEFAULT 0,
        PRIMARY KEY (\`site_id\`, \`day\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS \`${TABLE}\``);
  }
}
