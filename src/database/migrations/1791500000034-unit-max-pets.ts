import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Max dogs per unit (2026-12-06): the wizard step 3
// question "Número máximo de perros" moves from the site (site_settings) into
// each unit's dog policy (unit_pet_policies), for booking and provider sites.
// - unit_pet_policies.max_pets (1..5) / max_pets_unlimited: NULL = not answered.
// - Backfill: every existing dog policy takes its site's current answer, so no
//   host has to answer again. rooms.max_pets was already synced (99 = unlimited).
// site_settings.max_pets / max_pets_unlimited stay as legacy, no longer read.
// Step 3 texts that spoke of a site-wide max are rewritten in jvariables, only
// where they still hold the seeded wording (an admino edit is kept).
const COLUMNS: readonly (readonly [column: string, ddl: string])[] = [
  ["max_pets", "TINYINT NULL"],
  ["max_pets_unlimited", "TINYINT(1) NULL"],
];

const TEXTS: readonly (readonly [
  variable: string,
  seeded: readonly string[],
  next: string,
])[] = [
  [
    "fsc_s3_max_title",
    ["Máximo de perros en el alojamiento"],
    "¿Cuántos perros admites por reserva?",
  ],
  [
    "fsc_s3_max_help",
    [
      "Aplica a todo el alojamiento, por reserva.",
      "Por reserva. Se aplica igual a todas las unidades.",
    ],
    "En esta unidad. Elige un número o «Sin límite».",
  ],
  [
    "fsc_s3_how",
    [
      "Primero indica el máximo de perros, que vale para todo el alojamiento. Después define las reglas de cada unidad: puedes aplicar las de una unidad a las demás.",
    ],
    "Define las reglas de perros de cada unidad, incluido cuántos perros admite por reserva. Puedes aplicar las de una unidad a las demás.",
  ],
];

export class UnitMaxPets1791500000034 implements MigrationInterface {
  name = "UnitMaxPets1791500000034";

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [column, ddl] of COLUMNS) {
      if (!(await this.columnExists(queryRunner, column))) {
        await queryRunner.query(
          `ALTER TABLE \`unit_pet_policies\` ADD COLUMN \`${column}\` ${ddl}`,
        );
      }
    }
    await queryRunner.query(
      `UPDATE \`unit_pet_policies\` p
       JOIN \`rooms\` r ON r.id = p.room_id
       JOIN \`site_settings\` ss ON ss.site_id = r.site_id
       SET p.max_pets = IF(ss.max_pets_unlimited = 1, NULL, ss.max_pets),
           p.max_pets_unlimited = IF(ss.max_pets_unlimited = 1, 1, 0)
       WHERE p.max_pets IS NULL AND p.max_pets_unlimited IS NULL
         AND (ss.max_pets_unlimited = 1 OR ss.max_pets IS NOT NULL)`,
    );
    for (const [variable, seeded, next] of TEXTS) {
      await queryRunner.query(
        `UPDATE \`v4p_jvariables1\` SET \`description_l1\` = ?
         WHERE \`customer\` = 'v4p' AND \`variable\` = ?
           AND \`description_l1\` IN (${seeded.map(() => "?").join(", ")})`,
        [next, variable, ...seeded],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const [column] of [...COLUMNS].reverse()) {
      if (await this.columnExists(queryRunner, column)) {
        await queryRunner.query(
          `ALTER TABLE \`unit_pet_policies\` DROP COLUMN \`${column}\``,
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
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'unit_pet_policies' AND COLUMN_NAME = ? LIMIT 1`,
      [column],
    )) as unknown[];
    return rows.length > 0;
  }
}
