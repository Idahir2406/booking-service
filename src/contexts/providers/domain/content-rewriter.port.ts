/**
 * Rewrites (paraphrases into Spanish) the provider hotel/room descriptions at
 * import time, so imported profiles do not publish the same text as every
 * other site using the provider (duplicate content). Implementations never
 * throw: on any failure the import keeps the original provider text.
 */

export const CONTENT_REWRITER = Symbol("CONTENT_REWRITER");

export const CONTENT_REWRITE_STATUS = {
  /** Everything requested was rewritten. */
  DONE: "done",
  /** Some pieces were rewritten, others kept the original text. */
  PARTIAL: "partial",
  /** Nothing rewritten (API error, timeout, refusal, invalid output). */
  FAILED: "failed",
  /** Disabled, not configured or nothing to rewrite. */
  SKIPPED: "skipped",
} as const;

export type ContentRewriteStatus =
  (typeof CONTENT_REWRITE_STATUS)[keyof typeof CONTENT_REWRITE_STATUS];

export interface ContentRewriteRoomInput {
  /** Provider room id. */
  id: string;
  name: string | null;
  /** Raw provider description (may contain HTML). */
  description: string | null;
}

export interface ContentRewriteInput {
  hotelName: string;
  city: string | null;
  /** Raw provider hotel description; null = do not rewrite the hotel text. */
  hotelDescription: string | null;
  rooms: readonly ContentRewriteRoomInput[];
}

export interface ContentRewriteResult {
  status: ContentRewriteStatus;
  model: string | null;
  /** Plain text, <= 300 chars (jsites2.description1). null = keep original. */
  shortDescription: string | null;
  /** Sanitized rich text (jsites2.description2). null = keep original. */
  longDescription: string | null;
  /** Plain room description by provider room id (only rewritten ones). */
  roomDescriptions: ReadonlyMap<string, string>;
  /** Short failure reason for logs/admin (never the content). */
  error: string | null;
}

export interface ContentRewriter {
  rewrite(input: ContentRewriteInput): Promise<ContentRewriteResult>;
}

/** Metadata stored in provider_properties.content_snapshot.v4p_rewrite. */
export interface ContentRewriteSnapshot {
  status: ContentRewriteStatus;
  model: string | null;
  at: string;
  error: string | null;
}

export function skippedRewrite(
  error: string | null = null,
): ContentRewriteResult {
  return {
    status: CONTENT_REWRITE_STATUS.SKIPPED,
    model: null,
    shortDescription: null,
    longDescription: null,
    roomDescriptions: new Map(),
    error,
  };
}

export function toRewriteSnapshot(
  result: ContentRewriteResult,
  at: Date,
): ContentRewriteSnapshot {
  return {
    status: result.status,
    model: result.model,
    at: at.toISOString(),
    error: result.error,
  };
}
