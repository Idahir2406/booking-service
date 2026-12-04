import type { ProviderContentRewriteJobData } from "./provider-content-rewrite-queue.service";

import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Injectable, Logger } from "@nestjs/common";
import { Job } from "bullmq";

import {
  PROVIDER_CONTENT_REWRITE_QUEUE,
  REWRITE_JOB_ATTEMPTS,
} from "../admin/domain/provider-async-status";
import {
  ContentRewriteRetryError,
  ProviderContentRewriteService,
} from "./provider-content-rewrite.service";

/** ¿Es el último intento de BullMQ? (attemptsMade cuenta los ya fallidos). */
export function isFinalAttempt(job: {
  attemptsMade: number;
  opts: { attempts?: number };
}): boolean {
  const attempts = job.opts.attempts ?? REWRITE_JOB_ATTEMPTS;
  return job.attemptsMade + 1 >= attempts;
}

/** Worker de la cola provider-content-rewrite (mismo patrón que MailProcessor). */
@Injectable()
@Processor(PROVIDER_CONTENT_REWRITE_QUEUE)
export class ProviderContentRewriteProcessor extends WorkerHost {
  private readonly logger = new Logger(ProviderContentRewriteProcessor.name);

  constructor(private readonly rewrites: ProviderContentRewriteService) {
    super();
  }

  async process(job: Job<ProviderContentRewriteJobData>): Promise<void> {
    const siteId = Number(job.data.siteId);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      this.logger.warn(`Content rewrite job ${job.id} without a valid site id`);
      return;
    }
    const finalAttempt = isFinalAttempt(job);
    try {
      await this.rewrites.run(siteId, { finalAttempt });
    } catch (error) {
      if (!(error instanceof ContentRewriteRetryError) && finalAttempt) {
        // Error inesperado en el último intento: que no quede en 'running'.
        await this.rewrites
          .markFailed(siteId, "job_error")
          .catch(() => undefined);
      }
      this.logger.warn(
        `Content rewrite job ${job.id} (site ${siteId}, ${job.data.reason}) attempt ${job.attemptsMade + 1} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    }
  }
}
