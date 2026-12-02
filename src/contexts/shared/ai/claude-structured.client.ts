import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

/** Subset of the Anthropic client used here (tests inject a fake). */
export type ClaudeMessagesApi = Pick<Anthropic, "messages">;

export type ClaudeEffort = "low" | "medium" | "high";

export interface ClaudeStructuredRequest<Schema extends z.ZodType> {
  model: string;
  /** Fixed instructions (cached between calls). */
  system: string;
  /** Per-call data. */
  user: string;
  schema: Schema;
  maxTokens: number;
  timeoutMs: number;
  maxRetries: number;
  effort?: ClaudeEffort;
}

export type ClaudeStructuredResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

/**
 * Structured (JSON schema) completion with Claude. Never throws: callers get
 * `{ ok: false, error }` (short reason, never the content) on refusal,
 * truncation, invalid output, timeout or API errors.
 */
export class ClaudeStructuredClient {
  private client: ClaudeMessagesApi | null;

  constructor(
    private readonly apiKey: string | null,
    client?: ClaudeMessagesApi,
  ) {
    this.client = client ?? null;
  }

  /** false = no API key (callers skip the feature). */
  get configured(): boolean {
    return this.client !== null || (this.apiKey ?? "") !== "";
  }

  async complete<Schema extends z.ZodType>(
    request: ClaudeStructuredRequest<Schema>,
  ): Promise<ClaudeStructuredResult<z.infer<Schema>>> {
    const client = this.getClient();
    if (!client) {
      return { ok: false, error: "not_configured" };
    }
    try {
      const response = await client.messages.parse(
        {
          model: request.model,
          max_tokens: request.maxTokens,
          system: [
            {
              type: "text",
              text: request.system,
              cache_control: { type: "ephemeral" },
            },
          ],
          messages: [{ role: "user", content: request.user }],
          output_config: {
            effort: request.effort ?? "low",
            format: zodOutputFormat(request.schema),
          },
        },
        { timeout: request.timeoutMs, maxRetries: request.maxRetries },
      );
      if (response.stop_reason !== "end_turn") {
        return {
          ok: false,
          error: `stop_reason ${String(response.stop_reason)}`,
        };
      }
      const data = response.parsed_output as z.infer<Schema> | null;
      if (data === null || data === undefined) {
        return { ok: false, error: "invalid_output" };
      }
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: describeClaudeError(error) };
    }
  }

  private getClient(): ClaudeMessagesApi | null {
    if (this.client) {
      return this.client;
    }
    if (!this.apiKey) {
      return null;
    }
    this.client = new Anthropic({ apiKey: this.apiKey });
    return this.client;
  }
}

export function describeClaudeError(error: unknown): string {
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return "timeout";
  }
  if (error instanceof Anthropic.APIError) {
    return `api_error ${error.status ?? "?"}`;
  }
  return error instanceof Error ? error.name : "unknown_error";
}
