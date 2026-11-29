import type { MigrationInterface, QueryRunner } from "typeorm";

// Hand-written, idempotent (CREATE TABLE IF NOT EXISTS). Reviews (reseñas,
// 2026-11-27):
// - site_reviews: one review per reservation (unique reservation_id), paid
//   stays after checkout only (rules in reviews/utils/review-rules.util.ts).
//   Published immediately; V4P hides / unhides from admino. One host reply.
// - site_review_reports: "Denunciar" (host of the site or logged-in user).
// - site_review_stats: aggregate of the published reviews per site, updated on
//   create / hide / unhide. The listing reads ONE row by primary key.
// - review_requests: invitation + reminder emails already sent (cron).
// down: drops the four tables (reviews are lost, on purpose).

const REVIEWS = "site_reviews";
const REPORTS = "site_review_reports";
const STATS = "site_review_stats";
const REQUESTS = "review_requests";

export class SiteReviews1791500000027 implements MigrationInterface {
  name = "SiteReviews1791500000027";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS \`${REVIEWS}\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`reservation_id\` int NOT NULL,
        \`site_id\` int NOT NULL,
        \`user_id\` int NOT NULL,
        \`source\` varchar(16) NOT NULL,
        \`checkin\` date NOT NULL,
        \`checkout\` date NOT NULL,
        \`rating_overall\` tinyint NOT NULL,
        \`rating_dog_treatment\` tinyint NOT NULL,
        \`rating_dog_facilities\` tinyint NOT NULL,
        \`rating_cleanliness\` tinyint NOT NULL,
        \`rating_location\` tinyint NOT NULL,
        \`rating_value\` tinyint NOT NULL,
        \`title\` varchar(120) NULL,
        \`body\` text NOT NULL,
        \`author_display\` varchar(80) NOT NULL,
        \`dog_summary\` varchar(160) NULL,
        \`status\` enum('published','hidden') NOT NULL DEFAULT 'published',
        \`host_reply\` text NULL,
        \`host_replied_at\` datetime NULL,
        \`host_reply_hidden\` tinyint NOT NULL DEFAULT 0,
        \`reports_open\` int NOT NULL DEFAULT 0,
        \`last_reported_at\` datetime NULL,
        \`hidden_at\` datetime NULL,
        \`hidden_by\` varchar(120) NULL,
        \`hidden_note\` text NULL,
        \`moderation_log\` json NULL,
        \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_site_reviews_reservation\` (\`reservation_id\`),
        KEY \`idx_site_reviews_site_status\` (\`site_id\`, \`status\`, \`id\`),
        KEY \`idx_site_reviews_user\` (\`user_id\`),
        KEY \`idx_site_reviews_reports\` (\`reports_open\`, \`last_reported_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS \`${REPORTS}\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`review_id\` int NOT NULL,
        \`reporter_type\` enum('host','user') NOT NULL,
        \`reporter_site_id\` int NULL,
        \`reporter_user_id\` int NULL,
        \`reason\` enum('offensive','false_information','personal_data','not_a_real_stay','spam','other') NOT NULL,
        \`detail\` text NULL,
        \`status\` enum('open','actioned','dismissed') NOT NULL DEFAULT 'open',
        \`resolved_at\` datetime NULL,
        \`resolved_by\` varchar(120) NULL,
        \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`id\`),
        KEY \`idx_site_review_reports_review\` (\`review_id\`, \`status\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS \`${STATS}\` (
        \`site_id\` int NOT NULL,
        \`review_count\` int NOT NULL DEFAULT 0,
        \`avg_overall\` decimal(3,2) NULL,
        \`avg_dog_treatment\` decimal(3,2) NULL,
        \`avg_dog_facilities\` decimal(3,2) NULL,
        \`avg_cleanliness\` decimal(3,2) NULL,
        \`avg_location\` decimal(3,2) NULL,
        \`avg_value\` decimal(3,2) NULL,
        \`last_review_at\` datetime NULL,
        \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`site_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    );

    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS \`${REQUESTS}\` (
        \`reservation_id\` int NOT NULL,
        \`site_id\` int NOT NULL,
        \`user_id\` int NOT NULL,
        \`invited_at\` datetime NULL,
        \`reminded_at\` datetime NULL,
        \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
        PRIMARY KEY (\`reservation_id\`),
        KEY \`idx_review_requests_site\` (\`site_id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const table of [REQUESTS, STATS, REPORTS, REVIEWS]) {
      await queryRunner.query(`DROP TABLE IF EXISTS \`${table}\``);
    }
  }
}
