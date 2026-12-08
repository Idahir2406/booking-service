import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Provider sites (2026-12-07): extras, paid
// services and paid cribs are chosen in /reservar but paid at the hotel.
// reservation_price_lines.payable_at = 'property' keeps them in the
// breakdown, the emails and the printable summary while every total,
// commission and refund base (online only) ignores them. Existing rows stay
// 'online' (they were charged).
export class PriceLinePayableAt1791500000035 implements MigrationInterface {
  name = "PriceLinePayableAt1791500000035";

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.columnExists(queryRunner))) {
      await queryRunner.query(
        "ALTER TABLE `reservation_price_lines` ADD COLUMN `payable_at` ENUM('online','property') NOT NULL DEFAULT 'online' AFTER `is_penalizable`",
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.columnExists(queryRunner)) {
      await queryRunner.query(
        "ALTER TABLE `reservation_price_lines` DROP COLUMN `payable_at`",
      );
    }
  }

  private async columnExists(queryRunner: QueryRunner): Promise<boolean> {
    const rows = (await queryRunner.query(
      `SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reservation_price_lines' AND COLUMN_NAME = 'payable_at' LIMIT 1`,
    )) as unknown[];
    return rows.length > 0;
  }
}
