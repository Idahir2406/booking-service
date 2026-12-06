import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Children per unit and per reservation (2026-12-06):
// - rooms.max_children: how many of max_guests may be children (0 = no
//   children). Backfill keeps today's behaviour: own rooms = max_guests;
//   provider rooms = the provider snapshot's max_children when known (capped
//   at max_guests), else max_guests.
// - reservations.adults / children / children_ages: the traveler's party.
//   reservations.guests stays = adults + children. Backfill: adults = guests.
const COLUMNS: readonly (readonly [
  table: string,
  column: string,
  ddl: string,
])[] = [
  ["rooms", "max_children", "SMALLINT NOT NULL DEFAULT 0"],
  ["reservations", "adults", "SMALLINT NULL"],
  ["reservations", "children", "SMALLINT NOT NULL DEFAULT 0"],
  ["reservations", "children_ages", "JSON NULL"],
];

export class RoomChildrenAndReservationParty1791500000033 implements MigrationInterface {
  name = "RoomChildrenAndReservationParty1791500000033";

  public async up(queryRunner: QueryRunner): Promise<void> {
    const addedMaxChildren = !(await this.columnExists(
      queryRunner,
      "rooms",
      "max_children",
    ));
    const addedAdults = !(await this.columnExists(
      queryRunner,
      "reservations",
      "adults",
    ));
    for (const [table, column, ddl] of COLUMNS) {
      if (!(await this.columnExists(queryRunner, table, column))) {
        await queryRunner.query(
          `ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${ddl}`,
        );
      }
    }
    if (addedMaxChildren) {
      await queryRunner.query(
        `UPDATE \`rooms\`
         SET \`max_children\` = LEAST(
           \`max_guests\`,
           COALESCE(
             CAST(JSON_UNQUOTE(JSON_EXTRACT(\`provider_room_json\`, '$.max_children')) AS UNSIGNED),
             \`max_guests\`
           )
         )
         WHERE \`provider_room_json\` IS NOT NULL
           AND JSON_TYPE(JSON_EXTRACT(\`provider_room_json\`, '$.max_children')) IN ('INTEGER', 'DOUBLE', 'DECIMAL')`,
      );
      await queryRunner.query(
        `UPDATE \`rooms\` SET \`max_children\` = \`max_guests\`
         WHERE \`provider_room_json\` IS NULL
            OR JSON_TYPE(JSON_EXTRACT(\`provider_room_json\`, '$.max_children')) NOT IN ('INTEGER', 'DOUBLE', 'DECIMAL')
            OR JSON_EXTRACT(\`provider_room_json\`, '$.max_children') IS NULL`,
      );
    }
    if (addedAdults) {
      await queryRunner.query(
        "UPDATE `reservations` SET `adults` = `guests` WHERE `adults` IS NULL",
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const [table, column] of [...COLUMNS].reverse()) {
      if (await this.columnExists(queryRunner, table, column)) {
        await queryRunner.query(
          `ALTER TABLE \`${table}\` DROP COLUMN \`${column}\``,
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
}
