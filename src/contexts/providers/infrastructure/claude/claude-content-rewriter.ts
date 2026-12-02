import type { RewriteOutput } from "../../domain/content-rewrite";
import type {
  ContentRewriteInput,
  ContentRewriter,
  ContentRewriteResult,
} from "../../domain/content-rewriter.port";

import { Inject, Injectable, Logger } from "@nestjs/common";
import { z } from "zod";

import { ClaudeStructuredClient } from "../../../shared/ai/claude-structured.client";
import {
  applyRewriteOutput,
  buildRewriteRequest,
  isEmptyRewriteRequest,
  REWRITE_SYSTEM_PROMPT,
  rewriteUserMessage,
} from "../../domain/content-rewrite";
import {
  CONTENT_REWRITE_STATUS,
  skippedRewrite,
} from "../../domain/content-rewriter.port";

export const CLAUDE_REWRITE_CONFIG = Symbol("CLAUDE_REWRITE_CONFIG");

export interface ClaudeRewriteConfig {
  enabled: boolean;
  model: string;
  timeoutMs: number;
}

/** Room descriptions can add up: room for ~50 unique rooms + the hotel. */
const MAX_OUTPUT_TOKENS = 16_000;
/** One retry: imports are admin-driven, a second try is worth the wait. */
const MAX_RETRIES = 1;

const RewriteOutputSchema = z.object({
  short_description: z.string(),
  long_description_html: z.string(),
  rooms: z.array(z.object({ key: z.string(), description: z.string() })),
});

/** Paraphrases provider descriptions into Spanish with Claude. Never throws. */
@Injectable()
export class ClaudeContentRewriter implements ContentRewriter {
  private readonly logger = new Logger(ClaudeContentRewriter.name);

  constructor(
    @Inject(CLAUDE_REWRITE_CONFIG) private readonly config: ClaudeRewriteConfig,
    private readonly claude: ClaudeStructuredClient,
  ) {}

  async rewrite(input: ContentRewriteInput): Promise<ContentRewriteResult> {
    if (!this.config.enabled) {
      return skippedRewrite("disabled");
    }
    if (!this.claude.configured) {
      return skippedRewrite("not_configured");
    }
    const request = buildRewriteRequest(input);
    if (isEmptyRewriteRequest(request)) {
      return skippedRewrite("empty");
    }

    const response = await this.claude.complete({
      model: this.config.model,
      system: REWRITE_SYSTEM_PROMPT,
      user: rewriteUserMessage(request),
      schema: RewriteOutputSchema,
      maxTokens: MAX_OUTPUT_TOKENS,
      timeoutMs: this.config.timeoutMs,
      maxRetries: MAX_RETRIES,
    });
    if (!response.ok) {
      return this.failed(response.error);
    }
    const output: RewriteOutput = response.data;
    const result = applyRewriteOutput(request, output, this.config.model);
    if (result.status !== CONTENT_REWRITE_STATUS.DONE) {
      this.logger.warn(
        `Content rewrite ${result.status} for "${input.hotelName}": ${result.error ?? ""}`,
      );
    }
    return result;
  }

  private failed(reason: string): ContentRewriteResult {
    this.logger.warn(`Content rewrite failed: ${reason}`);
    return {
      ...skippedRewrite(reason),
      status: CONTENT_REWRITE_STATUS.FAILED,
      model: this.config.model,
    };
  }
}
