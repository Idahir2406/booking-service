import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent. Plan provider-host-claim: the hotel claims and
// completes its imported Nuitee profile.
// - provider_host_invitations: single-use activation links. Only
//   sha256(token) is stored (token_hash, unique). "Only one non-terminal
//   invitation (invited|claimed|submitted) per site" is enforced by the
//   service under a v4p_jsites1 row lock (MySQL has no partial unique index).
// - provider_properties.pets_draft: dog policy written by the hotel in the
//   wizard (site-level, provider sites have no units). The public side keeps
//   reading pets_snapshot until V4P approves.
// - provider_properties.pets_changes_pending: a post-publish dog policy
//   change waits for V4P review.
// down: drops the table and both columns.

const PROPERTIES = "provider_properties";

const PROPERTY_COLUMNS: readonly (readonly [string, string])[] = [
  ["pets_draft", "json NULL"],
  ["pets_changes_pending", "tinyint NOT NULL DEFAULT 0"],
];

export class ProviderHostInvitations1791500000022 implements MigrationInterface {
  name = "ProviderHostInvitations1791500000022";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS \`provider_host_invitations\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`site_id\` int NOT NULL,
        \`email\` varchar(255) NOT NULL,
        \`token_hash\` char(64) NOT NULL,
        \`status\` enum('invited','claimed','submitted','approved','revoked','expired') NOT NULL DEFAULT 'invited',
        \`expires_at\` datetime NOT NULL,
        \`used_at\` datetime NULL,
        \`claimed_user_id\` int NULL,
        \`reminders_sent\` int NOT NULL DEFAULT 0,
        \`last_sent_at\` datetime NULL,
        \`submitted_at\` datetime NULL,
        \`reviewed_at\` datetime NULL,
        \`reject_reason\` text NULL,
        \`invited_by\` varchar(120) NULL,
        \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_provider_host_invitations_token\` (\`token_hash\`),
        KEY \`idx_provider_host_invitations_site\` (\`site_id\`, \`status\`),
        KEY \`idx_provider_host_invitations_status\` (\`status\`, \`expires_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`,
    );

    for (const [column, definition] of PROPERTY_COLUMNS) {
      if (await this.columnExists(queryRunner, column)) {
        continue;
      }
      await queryRunner.query(
        `ALTER TABLE \`${PROPERTIES}\` ADD COLUMN \`${column}\` ${definition}`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const [column] of [...PROPERTY_COLUMNS].reverse()) {
      if (!(await this.columnExists(queryRunner, column))) {
        continue;
      }
      await queryRunner.query(
        `ALTER TABLE \`${PROPERTIES}\` DROP COLUMN \`${column}\``,
      );
    }
    await queryRunner.query(
      `DROP TABLE IF EXISTS \`provider_host_invitations\``,
    );
  }

  private async columnExists(
    queryRunner: QueryRunner,
    column: string,
  ): Promise<boolean> {
    const rows = (await queryRunner.query(
      `SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
      [PROPERTIES, column],
    )) as unknown[];
    return rows.length > 0;
  }
}
