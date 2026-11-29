import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Plan "sincronización de disponibilidad por iCal":
// 1. ical_feeds: one external calendar URL per room (import), max 5 per room
//    (enforced by the service). `url` holds the channel token: never sent
//    back to the browser in full.
// 2. blocks: type 'external' + ical_feed_id / external_uid / summary and the
//    (ical_feed_id, external_uid) index used by the diff.
// 3. rooms.ical_export_token: secret of the public .ics export URL.
// 4. ical_conflicts: an imported event overlapping a v4p reservation, so the
//    host/admin are emailed only once per (feed, uid, reservation).
// down: drops everything above (external blocks are deleted first so the
// enum can shrink).

const BLOCK_COLUMNS: readonly (readonly [string, string])[] = [
  ["ical_feed_id", "int NULL"],
  ["external_uid", "varchar(255) NULL"],
  ["summary", "varchar(255) NULL"],
];
const BLOCK_INDEX = "idx_blocks_ical_feed_uid";
const ROOM_TOKEN_COLUMN = "ical_export_token";
const ROOM_TOKEN_INDEX = "uq_rooms_ical_export_token";

export class IcalSync1791500000024 implements MigrationInterface {
  name = "IcalSync1791500000024";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS \`ical_feeds\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`site_id\` int NOT NULL,
        \`room_id\` int NOT NULL,
        \`label\` varchar(100) NULL,
        \`source\` enum('airbnb','booking','vrbo','channel_manager','other') NOT NULL DEFAULT 'other',
        \`url\` varchar(2048) NOT NULL,
        \`status\` enum('active','error','disabled') NOT NULL DEFAULT 'active',
        \`last_synced_at\` datetime NULL,
        \`last_success_at\` datetime NULL,
        \`last_error\` varchar(500) NULL,
        \`consecutive_failures\` int NOT NULL DEFAULT 0,
        \`etag\` varchar(255) NULL,
        \`last_modified\` varchar(64) NULL,
        \`events_count\` int NOT NULL DEFAULT 0,
        \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        KEY \`idx_ical_feeds_site_room\` (\`site_id\`, \`room_id\`),
        KEY \`idx_ical_feeds_status_synced\` (\`status\`, \`last_synced_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`,
    );

    await queryRunner.query(
      `ALTER TABLE \`blocks\` MODIFY COLUMN \`type\` enum('maintenance','manual_block','external') NOT NULL`,
    );
    for (const [column, ddl] of BLOCK_COLUMNS) {
      if (!(await this.columnExists(queryRunner, "blocks", column))) {
        await queryRunner.query(
          `ALTER TABLE \`blocks\` ADD COLUMN \`${column}\` ${ddl}`,
        );
      }
    }
    if (!(await this.indexExists(queryRunner, "blocks", BLOCK_INDEX))) {
      await queryRunner.query(
        `CREATE INDEX \`${BLOCK_INDEX}\` ON \`blocks\` (\`ical_feed_id\`, \`external_uid\`)`,
      );
    }

    if (!(await this.columnExists(queryRunner, "rooms", ROOM_TOKEN_COLUMN))) {
      await queryRunner.query(
        `ALTER TABLE \`rooms\` ADD COLUMN \`${ROOM_TOKEN_COLUMN}\` char(43) NULL`,
      );
    }
    if (!(await this.indexExists(queryRunner, "rooms", ROOM_TOKEN_INDEX))) {
      await queryRunner.query(
        `CREATE UNIQUE INDEX \`${ROOM_TOKEN_INDEX}\` ON \`rooms\` (\`${ROOM_TOKEN_COLUMN}\`)`,
      );
    }

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS \`ical_conflicts\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`feed_id\` int NOT NULL,
        \`external_uid\` varchar(255) NOT NULL,
        \`reservation_id\` int NOT NULL,
        \`notified_at\` datetime NULL,
        \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_ical_conflicts_feed_uid_reservation\` (\`feed_id\`, \`external_uid\`, \`reservation_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS \`ical_conflicts\``);

    if (await this.indexExists(queryRunner, "rooms", ROOM_TOKEN_INDEX)) {
      await queryRunner.query(
        `DROP INDEX \`${ROOM_TOKEN_INDEX}\` ON \`rooms\``,
      );
    }
    if (await this.columnExists(queryRunner, "rooms", ROOM_TOKEN_COLUMN)) {
      await queryRunner.query(
        `ALTER TABLE \`rooms\` DROP COLUMN \`${ROOM_TOKEN_COLUMN}\``,
      );
    }

    if (await this.indexExists(queryRunner, "blocks", BLOCK_INDEX)) {
      await queryRunner.query(`DROP INDEX \`${BLOCK_INDEX}\` ON \`blocks\``);
    }
    await queryRunner.query(
      `DELETE FROM \`blocks\` WHERE \`type\` = 'external'`,
    );
    await queryRunner.query(
      `ALTER TABLE \`blocks\` MODIFY COLUMN \`type\` enum('maintenance','manual_block') NOT NULL`,
    );
    for (const [column] of [...BLOCK_COLUMNS].reverse()) {
      if (await this.columnExists(queryRunner, "blocks", column)) {
        await queryRunner.query(
          `ALTER TABLE \`blocks\` DROP COLUMN \`${column}\``,
        );
      }
    }

    await queryRunner.query(`DROP TABLE IF EXISTS \`ical_feeds\``);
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

  private async indexExists(
    queryRunner: QueryRunner,
    table: string,
    index: string,
  ): Promise<boolean> {
    const rows = (await queryRunner.query(
      `SELECT 1 FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
      [table, index],
    )) as unknown[];
    return rows.length > 0;
  }
}
