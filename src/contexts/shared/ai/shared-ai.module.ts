import { Module } from "@nestjs/common";

import { envs } from "../configs/envs";
import { ClaudeStructuredClient } from "./claude-structured.client";

export function claudeStructuredClientFromEnv(): ClaudeStructuredClient {
  const apiKey = envs.CLAUDE_API_KEY.trim();
  return new ClaudeStructuredClient(apiKey === "" ? null : apiKey);
}

/** Claude API access shared by contexts (one client per process). */
@Module({
  providers: [
    {
      provide: ClaudeStructuredClient,
      useFactory: claudeStructuredClientFromEnv,
    },
  ],
  exports: [ClaudeStructuredClient],
})
export class SharedAiModule {}
