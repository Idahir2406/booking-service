import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger } from "@nestjs/common";
import { Queue } from "bullmq";

import {
  PROVIDER_CONTENT_REWRITE_JOB,
  PROVIDER_CONTENT_REWRITE_QUEUE,
  REWRITE_JOB_ATTEMPTS,
  REWRITE_JOB_BACKOFF_MS,
  rewriteFollowUpJobId,
  rewriteJobId,
} from "../admin/domain/provider-async-status";

export interface ProviderContentRewriteJobData {
  siteId: number;
  /** import | link | sync_rooms | rooms_import | admin_retry (solo logs). */
  reason: string;
}

export interface EnqueueRewriteResult {
  queued: boolean;
  jobId?: string;
}

const FINISHED_STATES = new Set(["completed", "failed"]);

/**
 * Encola el parafraseo de una ficha (mismo patrón que MailQueueService).
 * jobId determinista por ficha: un trabajo en espera deduplica; uno activo
 * deja un segundo trabajo "-next" para lo creado mientras tanto. Nunca lanza.
 */
@Injectable()
export class ProviderContentRewriteQueueService {
  private readonly logger = new Logger(ProviderContentRewriteQueueService.name);

  constructor(
    @InjectQueue(PROVIDER_CONTENT_REWRITE_QUEUE) private readonly queue: Queue,
  ) {}

  async enqueue(siteId: number, reason: string): Promise<EnqueueRewriteResult> {
    try {
      const jobId = await this.freeJobId(siteId);
      if (jobId === null) {
        return { queued: true, jobId: rewriteJobId(siteId) };
      }
      const data: ProviderContentRewriteJobData = { siteId, reason };
      const job = await this.queue.add(PROVIDER_CONTENT_REWRITE_JOB, data, {
        jobId,
        attempts: REWRITE_JOB_ATTEMPTS,
        backoff: { type: "exponential", delay: REWRITE_JOB_BACKOFF_MS },
        removeOnComplete: true,
        removeOnFail: 100,
      });
      return { queued: true, jobId: job.id };
    } catch (error) {
      this.logger.error(
        `Failed to enqueue content rewrite for site ${siteId} (${reason})`,
        error instanceof Error ? error.stack : String(error),
      );
      return { queued: false };
    }
  }

  /** Id libre para un trabajo nuevo, o null si ya hay uno esperando. */
  private async freeJobId(siteId: number): Promise<string | null> {
    const main = rewriteJobId(siteId);
    const existing = await this.queue.getJob(main);
    if (!existing) {
      return main;
    }
    const state = await existing.getState();
    if (FINISHED_STATES.has(state)) {
      await existing.remove();
      return main;
    }
    if (state !== "active") {
      // waiting / delayed / prioritized: el trabajo pendiente ya lo recogerá.
      return null;
    }
    const followUp = rewriteFollowUpJobId(siteId);
    const next = await this.queue.getJob(followUp);
    if (!next) {
      return followUp;
    }
    const nextState = await next.getState();
    if (FINISHED_STATES.has(nextState)) {
      await next.remove();
      return followUp;
    }
    return null;
  }
}
