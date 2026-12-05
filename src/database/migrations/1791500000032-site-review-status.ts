import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Admin review of own-host (booking) listings
// (2026-12-05), same flow as the provider claims: the host submits from the
// wizard (step 7), admino > REVISIÓN DE ALOJAMIENTOS approves (publishes:
// v4p_jsites1.active = 'S') or rejects with a reason (the host fixes it and
// submits again).
// site_settings.review_status: NULL (never submitted) | submitted | approved
// | rejected, plus reviewed_at / reviewed_by (admino login) / reject_reason.
// Backfill: rows already submitted (wizard_completed_at) become 'approved'
// when the listing is already public, 'submitted' otherwise.
// down: drops the four columns.

const TABLE = "site_settings";
const COLUMNS: readonly (readonly [string, string])[] = [
  ["review_status", "varchar(20) NULL"],
  ["reviewed_at", "datetime NULL"],
  ["reviewed_by", "varchar(120) NULL"],
  ["reject_reason", "text NULL"],
];
const INDEX = "idx_site_settings_review_status";
const SITES_TABLE = "v4p_jsites1";

export class SiteReviewStatus1791500000032 implements MigrationInterface {
  name = "SiteReviewStatus1791500000032";

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [column, ddl] of COLUMNS) {
      if (!(await this.columnExists(queryRunner, column))) {
        await queryRunner.query(
          `ALTER TABLE \`${TABLE}\` ADD COLUMN \`${column}\` ${ddl}`,
        );
      }
    }
    if (!(await this.indexExists(queryRunner))) {
      await queryRunner.query(
        `CREATE INDEX \`${INDEX}\` ON \`${TABLE}\` (\`review_status\`, \`wizard_completed_at\`)`,
      );
    }
    await queryRunner.query(
      `UPDATE \`${TABLE}\` ss
       LEFT JOIN \`${SITES_TABLE}\` s ON s.id = ss.site_id
       SET ss.review_status = IF(s.active IN ('S', 's'), 'approved', 'submitted')
       WHERE ss.review_status IS NULL AND ss.wizard_completed_at IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.indexExists(queryRunner)) {
      await queryRunner.query(`DROP INDEX \`${INDEX}\` ON \`${TABLE}\``);
    }
    for (const [column] of COLUMNS) {
      if (await this.columnExists(queryRunner, column)) {
        await queryRunner.query(
          `ALTER TABLE \`${TABLE}\` DROP COLUMN \`${column}\``,
        );
      }
    }
  }

  private async columnExists(
    queryRunner: QueryRunner,
    column: string,
  ): Promise<boolean> {
    const rows = (await queryRunner.query(
      `SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
      [TABLE, column],
    )) as unknown[];
    return rows.length > 0;
  }

  private async indexExists(queryRunner: QueryRunner): Promise<boolean> {
    const rows = (await queryRunner.query(
      `SELECT 1 FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
      [TABLE, INDEX],
    )) as unknown[];
    return rows.length > 0;
  }
}
