import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Plan provider-rooms-unified-booking: Nuitee rooms
// are copied into v4p `rooms` and booked through the normal /reservar flow.
// 1. rooms: provider_room_id (unique per site), provider_room_json (read-only
//    provider content: beds, size, amenities, photo urls), provider_synced_at,
//    host_edited_fields (fields the weekly sync must never overwrite).
// 2. provider_offers: provider_room_id + v4p_room_price_cents (audit of the
//    min-margin comparison).
// 3. platform_settings.provider_min_margin_rate (fraction, default 0.05).
// down: drops everything above.

const ROOM_COLUMNS: readonly (readonly [string, string])[] = [
  ["provider_room_id", "varchar(64) NULL"],
  ["provider_room_json", "json NULL"],
  ["provider_synced_at", "datetime NULL"],
  ["host_edited_fields", "json NULL"],
];
const ROOM_INDEX = "uq_rooms_site_provider_room";

const OFFER_COLUMNS: readonly (readonly [string, string])[] = [
  ["provider_room_id", "varchar(64) NULL"],
  ["v4p_room_price_cents", "int NULL"],
];

const MIN_MARGIN_KEY = "provider_min_margin_rate";
const MIN_MARGIN_DEFAULT = "0.05";

export class ProviderRooms1791500000023 implements MigrationInterface {
  name = "ProviderRooms1791500000023";

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [column, ddl] of ROOM_COLUMNS) {
      if (!(await this.columnExists(queryRunner, "rooms", column))) {
        await queryRunner.query(
          `ALTER TABLE \`rooms\` ADD COLUMN \`${column}\` ${ddl}`,
        );
      }
    }
    if (!(await this.indexExists(queryRunner, "rooms", ROOM_INDEX))) {
      await queryRunner.query(
        `CREATE UNIQUE INDEX \`${ROOM_INDEX}\` ON \`rooms\` (\`site_id\`, \`provider_room_id\`)`,
      );
    }

    for (const [column, ddl] of OFFER_COLUMNS) {
      if (!(await this.columnExists(queryRunner, "provider_offers", column))) {
        await queryRunner.query(
          `ALTER TABLE \`provider_offers\` ADD COLUMN \`${column}\` ${ddl}`,
        );
      }
    }

    await queryRunner.query(
      `INSERT IGNORE INTO \`platform_settings\` (\`key\`, \`value\`, \`value_type\`, \`description\`) VALUES (?, ?, 'number', ?)`,
      [
        MIN_MARGIN_KEY,
        MIN_MARGIN_DEFAULT,
        "Margen mínimo V4P sobre la tarifa neta del proveedor en habitaciones con precio del anfitrión. Por debajo se recalcula el precio. Fracción: 0.05 = 5 %",
      ],
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM \`platform_settings\` WHERE \`key\` = ?`,
      [MIN_MARGIN_KEY],
    );
    for (const [column] of [...OFFER_COLUMNS].reverse()) {
      if (await this.columnExists(queryRunner, "provider_offers", column)) {
        await queryRunner.query(
          `ALTER TABLE \`provider_offers\` DROP COLUMN \`${column}\``,
        );
      }
    }
    if (await this.indexExists(queryRunner, "rooms", ROOM_INDEX)) {
      await queryRunner.query(`DROP INDEX \`${ROOM_INDEX}\` ON \`rooms\``);
    }
    for (const [column] of [...ROOM_COLUMNS].reverse()) {
      if (await this.columnExists(queryRunner, "rooms", column)) {
        await queryRunner.query(
          `ALTER TABLE \`rooms\` DROP COLUMN \`${column}\``,
        );
      }
    }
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
