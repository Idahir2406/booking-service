import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Wizard step 5 "Generar con IA" (2026-12-01):
// one row per Claude description generation attempt of a site (ok or failed).
// Read by POST /v1/wizard/sites/:siteId/content/generate to enforce the
// per-site limits (5 per hour, 20 per 24 h) across instances; also a cost /
// abuse audit. Index (site_id, created_at) serves the window counts.
// down: drops the table (the audit is lost, on purpose).

const TABLE = "site_description_generations";

export class SiteDescriptionGenerations1791500000028 implements MigrationInterface {
  name = "SiteDescriptionGenerations1791500000028";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS \`${TABLE}\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`site_id\` int NOT NULL,
        \`user_id\` int NULL,
        \`status\` varchar(16) NOT NULL,
        \`model\` varchar(64) NOT NULL,
        \`error\` varchar(64) NULL,
        \`created_at\` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        KEY \`idx_site_description_generations_site_created\` (\`site_id\`, \`created_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS \`${TABLE}\``);
  }
}
