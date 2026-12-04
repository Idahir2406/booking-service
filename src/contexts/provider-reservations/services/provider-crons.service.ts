import type { HotelSyncSummary } from "./provider-hotel-sync.service";
import type { ReconcileSummary } from "./provider-reconciliation.service";

import { Injectable, Logger, Optional } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { InjectRepository } from "@nestjs/typeorm";
import { IsNull, Not, Repository } from "typeorm";

import { ReservationEntity } from "../../reservations/entities/reservation.entity";
import { DistributedLockService } from "../../shared/cache/distributed-lock.service";
import { envs } from "../../shared/configs/envs";
import { PROVIDER_CAPTURE_STATUS } from "../domain/provider-capture-retry";
import { PROVIDER_CANCELLATION_STATUS } from "../domain/provider-reservation.types";
import { ProviderBookingService } from "./provider-booking.service";
import { ProviderCancellationService } from "./provider-cancellation.service";
import { ProviderHotelSyncService } from "./provider-hotel-sync.service";
import { ProviderNotifierService } from "./provider-notifier.service";
import { ProviderReconciliationService } from "./provider-reconciliation.service";

const PENDING_BATCH = 50;

export const PROVIDER_CRON_JOB = {
  PENDING: "pending",
  RECONCILE: "reconcile",
  HOTEL_SYNC: "hotel_sync",
  CAPTURE_RETRY: "capture_retry",
} as const;

export type ProviderCronJob =
  (typeof PROVIDER_CRON_JOB)[keyof typeof PROVIDER_CRON_JOB];

export interface PendingRunSummary {
  bookings: number;
  cancellations: number;
  errors: number;
}

export interface CaptureRetryRunSummary {
  checked: number;
  captured: number;
  rescheduled: number;
  gave_up: number;
  errors: number;
}

/**
 * Vida máxima del lock distribuido de cada cron (caduca solo si la instancia
 * muere). Mayor que la duración normal del trabajo; menor que su periodo
 * cuando es posible para que un lock huérfano no bloquee el siguiente tick.
 */
export const PROVIDER_CRON_LOCK_TTL_MS: Record<ProviderCronJob, number> = {
  pending: 4 * 60_000,
  capture_retry: 4 * 60_000,
  reconcile: 2 * 60 * 60_000,
  hotel_sync: 12 * 60 * 60_000,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Phase 5 crons for provider reservations. Each job takes a lock per cron
 * name: Redis SET NX PX (cross-instance, auto-expires) plus an in-process
 * flag, so a slow run is never overlapped by the next tick nor by another
 * instance. Without Redis it falls back to the in-process flag only.
 * PROVIDER_CRONS_ENABLED=false still turns them off. A failing cron also
 * alerts the admin (at most once per cron per
 * PROVIDER_CRON_ALERT_THROTTLE_MINUTES).
 */
@Injectable()
export class ProviderCronsService {
  private readonly logger = new Logger(ProviderCronsService.name);
  private readonly locks: DistributedLockService;

  constructor(
    @InjectRepository(ReservationEntity)
    private readonly reservationRepository: Repository<ReservationEntity>,
    private readonly bookingService: ProviderBookingService,
    private readonly cancellationService: ProviderCancellationService,
    private readonly reconciliation: ProviderReconciliationService,
    private readonly hotelSync: ProviderHotelSyncService,
    @Optional() private readonly notifier?: ProviderNotifierService,
    @Optional() locks?: DistributedLockService,
  ) {
    this.locks = locks ?? new DistributedLockService();
  }

  /** Runs `task` unless disabled or the same job is still running anywhere. */
  async guarded<T>(
    job: ProviderCronJob,
    task: () => Promise<T>,
  ): Promise<T | null> {
    if (!envs.PROVIDER_CRONS_ENABLED) {
      return null;
    }
    const lock = await this.locks.acquire(
      `provider-cron:${job}`,
      PROVIDER_CRON_LOCK_TTL_MS[job],
    );
    if (!lock.acquired) {
      this.logger.warn(`Provider cron ${job} still running; tick skipped`);
      return null;
    }
    try {
      return await task();
    } catch (error) {
      this.logger.error(`Provider cron ${job} failed: ${errorMessage(error)}`);
      await this.alertCronFailure(job, error);
      return null;
    } finally {
      await lock.release();
    }
  }

  /** Email al admin, como mucho uno por cron y ventana (entre instancias). */
  private async alertCronFailure(
    job: ProviderCronJob,
    error: unknown,
  ): Promise<void> {
    if (!this.notifier) {
      return;
    }
    try {
      const windowMs = envs.PROVIDER_CRON_ALERT_THROTTLE_MINUTES * 60_000;
      if (
        !(await this.locks.allowOncePer(`provider-cron-alert:${job}`, windowMs))
      ) {
        return;
      }
      await this.notifier.sendAdminDigest(
        `Fallo en el cron de proveedor "${job}"`,
        [
          `El cron "${job}" ha fallado: ${errorMessage(error)}`,
          `No se repetirá este aviso durante ${envs.PROVIDER_CRON_ALERT_THROTTLE_MINUTES} minutos aunque siga fallando (revisa los logs de booking).`,
        ],
      );
    } catch (alertError) {
      this.logger.error(
        `Cron failure alert for ${job} failed: ${errorMessage(alertError)}`,
      );
    }
  }

  @Cron("*/5 * * * *")
  processPendingCron(): Promise<PendingRunSummary | null> {
    return this.guarded(PROVIDER_CRON_JOB.PENDING, () => this.processPending());
  }

  @Cron("2-59/5 * * * *")
  captureRetryCron(): Promise<CaptureRetryRunSummary | null> {
    return this.guarded(PROVIDER_CRON_JOB.CAPTURE_RETRY, () =>
      this.processCaptureRetries(),
    );
  }

  @Cron("30 4 * * *")
  reconcileCron(): Promise<ReconcileSummary | null> {
    return this.guarded(PROVIDER_CRON_JOB.RECONCILE, () =>
      this.reconciliation.run(),
    );
  }

  @Cron("0 5 * * 1")
  hotelSyncCron(): Promise<HotelSyncSummary | null> {
    return this.guarded(PROVIDER_CRON_JOB.HOTEL_SYNC, () =>
      this.hotelSync.run(),
    );
  }

  /** Bookings with an unknown outcome (booking, or prebooked + authorized). */
  findPendingBookings(): Promise<ReservationEntity[]> {
    return this.reservationRepository.find({
      select: { id: true },
      where: [
        { source: "nuitee", provider_status: "booking" },
        {
          source: "nuitee",
          provider_status: "prebooked",
          stripe_payment_intent_id: Not(IsNull()),
        },
      ],
      order: { id: "ASC" },
      take: PENDING_BATCH,
    });
  }

  /** Confirmed bookings whose V4P cancellation is requested/pending. */
  findPendingCancellations(): Promise<ReservationEntity[]> {
    return this.reservationRepository
      .createQueryBuilder("r")
      .select(["r.id"])
      .where("r.source = :source", { source: "nuitee" })
      .andWhere("r.provider_status = :providerStatus", {
        providerStatus: "confirmed",
      })
      .andWhere(
        "JSON_UNQUOTE(JSON_EXTRACT(r.provider_booking_json, '$.cancellation.status')) IN (:...cancellationStatuses)",
        {
          cancellationStatuses: [
            PROVIDER_CANCELLATION_STATUS.REQUESTED,
            PROVIDER_CANCELLATION_STATUS.PENDING,
          ],
        },
      )
      .orderBy("r.id", "ASC")
      .take(PENDING_BATCH)
      .getMany();
  }

  /** Confirmed at the provider but the Stripe capture failed (retry pending). */
  findPendingCaptures(): Promise<ReservationEntity[]> {
    return this.reservationRepository
      .createQueryBuilder("r")
      .select(["r.id"])
      .where("r.source = :source", { source: "nuitee" })
      .andWhere("r.provider_status = :providerStatus", {
        providerStatus: "confirmed",
      })
      .andWhere("r.payment_status = :paymentStatus", {
        paymentStatus: "pending",
      })
      .andWhere(
        "JSON_UNQUOTE(JSON_EXTRACT(r.provider_booking_json, '$.capture.status')) = :captureStatus",
        { captureStatus: PROVIDER_CAPTURE_STATUS.PENDING },
      )
      .orderBy("r.id", "ASC")
      .take(PENDING_BATCH)
      .getMany();
  }

  async processCaptureRetries(
    now: Date = new Date(),
  ): Promise<CaptureRetryRunSummary> {
    const summary: CaptureRetryRunSummary = {
      checked: 0,
      captured: 0,
      rescheduled: 0,
      gave_up: 0,
      errors: 0,
    };
    for (const row of await this.findPendingCaptures()) {
      summary.checked += 1;
      try {
        const outcome = await this.bookingService.retryCapture(row.id, now);
        switch (outcome) {
          case "captured": {
            summary.captured += 1;
            break;
          }
          case "rescheduled": {
            summary.rescheduled += 1;
            break;
          }
          case "gave_up": {
            summary.gave_up += 1;
            break;
          }
          default: {
            break;
          }
        }
      } catch (error) {
        summary.errors += 1;
        this.logger.error(
          `retryCapture(${row.id}) failed: ${errorMessage(error)}`,
        );
      }
    }
    return summary;
  }

  async processPending(now: Date = new Date()): Promise<PendingRunSummary> {
    const summary: PendingRunSummary = {
      bookings: 0,
      cancellations: 0,
      errors: 0,
    };
    for (const row of await this.findPendingBookings()) {
      try {
        await this.bookingService.resolvePending(row.id, now);
        summary.bookings += 1;
      } catch (error) {
        summary.errors += 1;
        this.logger.error(
          `resolvePending(${row.id}) failed: ${errorMessage(error)}`,
        );
      }
    }
    for (const row of await this.findPendingCancellations()) {
      try {
        await this.cancellationService.resolvePendingCancellation(row.id, now);
        summary.cancellations += 1;
      } catch (error) {
        summary.errors += 1;
        this.logger.error(
          `resolvePendingCancellation(${row.id}) failed: ${errorMessage(error)}`,
        );
      }
    }
    return summary;
  }
}
