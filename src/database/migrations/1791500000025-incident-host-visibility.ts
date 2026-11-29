import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Host "Incidencias" tab (2026-11-27):
// 1. reservation_incident_messages.author_type and
//    reservation_incident_attachments.uploaded_by enums gain 'host'.
// 2. Per message / attachment audience: visible_to_traveler, visible_to_host
//    (tinyint, default 1). Host rows are written with visible_to_traveler = 0
//    (V4P relays them with "Mostrar al viajero").
// 3. reservation_incidents.is_internal (tinyint, default 0): V4P-only
//    incidents (provider/Nuitee system incidents). Backfilled from the legacy
//    "[proveedor:" description prefix.
// down: drops the columns and shrinks the enums (fails while host rows exist,
// on purpose: they must be removed/migrated by hand first).

const MESSAGES = "reservation_incident_messages";
const ATTACHMENTS = "reservation_incident_attachments";
const INCIDENTS = "reservation_incidents";

const AUDIENCE_COLUMNS: readonly string[] = [
  "visible_to_traveler",
  "visible_to_host",
];

export class IncidentHostVisibility1791500000025 implements MigrationInterface {
  name = "IncidentHostVisibility1791500000025";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE \`${MESSAGES}\` MODIFY \`author_type\` enum('traveler','admin','host') NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE \`${ATTACHMENTS}\` MODIFY \`uploaded_by\` enum('traveler','admin','host') NOT NULL DEFAULT 'traveler'`,
    );

    for (const table of [MESSAGES, ATTACHMENTS]) {
      for (const column of AUDIENCE_COLUMNS) {
        if (!(await this.columnExists(queryRunner, table, column))) {
          await queryRunner.query(
            `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` tinyint NOT NULL DEFAULT 1`,
          );
        }
      }
    }

    if (!(await this.columnExists(queryRunner, INCIDENTS, "is_internal"))) {
      await queryRunner.query(
        `ALTER TABLE \`${INCIDENTS}\` ADD COLUMN \`is_internal\` tinyint NOT NULL DEFAULT 0 AFTER \`blocks_payout\``,
      );
    }
    await queryRunner.query(
      `UPDATE \`${INCIDENTS}\` SET \`is_internal\` = 1 WHERE \`is_internal\` = 0 AND \`description\` LIKE '[proveedor:%'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.columnExists(queryRunner, INCIDENTS, "is_internal")) {
      await queryRunner.query(
        `ALTER TABLE \`${INCIDENTS}\` DROP COLUMN \`is_internal\``,
      );
    }
    for (const table of [MESSAGES, ATTACHMENTS]) {
      for (const column of AUDIENCE_COLUMNS) {
        if (await this.columnExists(queryRunner, table, column)) {
          await queryRunner.query(
            `ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``,
          );
        }
      }
    }
    await queryRunner.query(
      `ALTER TABLE \`${ATTACHMENTS}\` MODIFY \`uploaded_by\` enum('traveler','admin') NOT NULL DEFAULT 'traveler'`,
    );
    await queryRunner.query(
      `ALTER TABLE \`${MESSAGES}\` MODIFY \`author_type\` enum('traveler','admin') NOT NULL`,
    );
  }

  private async columnExists(
    queryRunner: QueryRunner,
    table: string,
    column: string,
  ): Promise<boolean> {
    const rows = (await queryRunner.query(
      `SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
      [table, column],
    )) as unknown[];
    return rows.length > 0;
  }
}
