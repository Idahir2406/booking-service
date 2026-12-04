/**
 * Reintento de la captura del pago cuando el proveedor YA confirmó la reserva
 * pero Stripe falló al capturar (provider_status = confirmed,
 * payment_status = pending). El estado vive en
 * provider_booking_json.capture (mismo patrón que .cancellation): no hace
 * falta migración. Funciones puras: el cron solo aplica lo que deciden.
 */

/** Esperas tras cada intento fallido: 15 min, 1 h, 4 h, 12 h (luego, admin). */
export const PROVIDER_CAPTURE_RETRY_DELAYS_MS: readonly number[] = [
  15 * 60_000,
  60 * 60_000,
  4 * 60 * 60_000,
  12 * 60 * 60_000,
];

/**
 * Margen antes de que caduque la autorización: no se programa un intento
 * más allá (Stripe anula las autorizaciones de captura manual a los ~7 días).
 */
export const PROVIDER_CAPTURE_EXPIRY_MARGIN_MS = 2 * 60 * 60_000;

export const PROVIDER_CAPTURE_STATUS = {
  /** Pendiente de reintento (next_attempt_at). */
  PENDING: "pending",
  /** Capturado por un reintento (terminal). */
  CAPTURED: "captured",
  /** Sin más reintentos: lo resuelve el admin (terminal). */
  FAILED: "failed",
} as const;

export type ProviderCaptureStatus =
  (typeof PROVIDER_CAPTURE_STATUS)[keyof typeof PROVIDER_CAPTURE_STATUS];

export const PROVIDER_CAPTURE_GIVE_UP = {
  MAX_ATTEMPTS: "max_attempts",
  AUTHORIZATION_EXPIRING: "authorization_expiring",
  /** El PaymentIntent ya no es capturable (anulado, caducado, no existe). */
  NOT_CAPTURABLE: "not_capturable",
} as const;

export type ProviderCaptureGiveUpReason =
  (typeof PROVIDER_CAPTURE_GIVE_UP)[keyof typeof PROVIDER_CAPTURE_GIVE_UP];

export interface ProviderCaptureRecord {
  status: ProviderCaptureStatus;
  /** Intentos de captura hechos (el de la confirmación cuenta como 1). */
  attempts: number;
  first_failed_at: string;
  last_attempt_at: string;
  next_attempt_at: string | null;
  last_error: string | null;
  give_up_reason?: ProviderCaptureGiveUpReason | null;
  resolved_at?: string | null;
}

export type CaptureSchedule =
  | { kind: "retry_at"; at: Date }
  | { kind: "give_up"; reason: ProviderCaptureGiveUpReason };

export interface CaptureScheduleInput {
  /** Intentos ya hechos, incluido el que acaba de fallar (>= 1). */
  attempts: number;
  /** Instante del intento que acaba de fallar. */
  failedAt: Date;
  /** Creación de la autorización (PaymentIntent.created) en ms; null = desconocida. */
  authorizedAtMs: number | null;
  /** Vida útil de la autorización (PROVIDER_AUTH_MAX_AGE_HOURS). */
  authMaxAgeMs: number;
  delaysMs?: readonly number[];
  expiryMarginMs?: number;
}

/** Último instante útil para capturar (autorización + vida - margen). */
export function captureDeadlineMs(
  authorizedAtMs: number | null,
  authMaxAgeMs: number,
  expiryMarginMs: number = PROVIDER_CAPTURE_EXPIRY_MARGIN_MS,
): number | null {
  if (authorizedAtMs === null || !Number.isFinite(authorizedAtMs)) {
    return null;
  }
  return authorizedAtMs + authMaxAgeMs - expiryMarginMs;
}

/**
 * Tras un intento fallido: cuándo reintentar o si rendirse. Se rinde al
 * agotar la tabla de esperas o si el siguiente intento caería después del
 * límite de la autorización (en ese caso se adelanta al límite si aún queda
 * tiempo, para no perder la última oportunidad).
 */
export function scheduleCaptureRetry(
  input: CaptureScheduleInput,
): CaptureSchedule {
  const delays = input.delaysMs ?? PROVIDER_CAPTURE_RETRY_DELAYS_MS;
  const index = Math.max(0, input.attempts - 1);
  if (index >= delays.length) {
    return { kind: "give_up", reason: PROVIDER_CAPTURE_GIVE_UP.MAX_ATTEMPTS };
  }
  const delay = delays[index];
  const failedMs = input.failedAt.getTime();
  const nextMs = failedMs + delay;
  const deadline = captureDeadlineMs(
    input.authorizedAtMs,
    input.authMaxAgeMs,
    input.expiryMarginMs,
  );
  if (deadline !== null && nextMs > deadline) {
    // Último intento justo antes del límite si da tiempo (>= 5 min).
    if (deadline - failedMs >= 5 * 60_000) {
      return { kind: "retry_at", at: new Date(deadline) };
    }
    return {
      kind: "give_up",
      reason: PROVIDER_CAPTURE_GIVE_UP.AUTHORIZATION_EXPIRING,
    };
  }
  return { kind: "retry_at", at: new Date(nextMs) };
}

export type CaptureDueDecision =
  | { kind: "wait" }
  | { kind: "attempt" }
  | { kind: "give_up"; reason: ProviderCaptureGiveUpReason };

/** ¿Toca intentar ahora? (cron cada 5 min). */
export function captureRetryDue(input: {
  record: ProviderCaptureRecord;
  now: Date;
  authorizedAtMs: number | null;
  authMaxAgeMs: number;
  expiryMarginMs?: number;
}): CaptureDueDecision {
  if (input.record.status !== PROVIDER_CAPTURE_STATUS.PENDING) {
    return { kind: "wait" };
  }
  const nowMs = input.now.getTime();
  const deadline = captureDeadlineMs(
    input.authorizedAtMs,
    input.authMaxAgeMs,
    input.expiryMarginMs,
  );
  if (deadline !== null && nowMs > deadline) {
    return {
      kind: "give_up",
      reason: PROVIDER_CAPTURE_GIVE_UP.AUTHORIZATION_EXPIRING,
    };
  }
  const next = input.record.next_attempt_at
    ? Date.parse(input.record.next_attempt_at)
    : Number.NaN;
  if (Number.isFinite(next) && nowMs < next) {
    return { kind: "wait" };
  }
  return { kind: "attempt" };
}

/** Narrow del JSON guardado. */
export function readCaptureRecord(
  value: unknown,
): ProviderCaptureRecord | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const record = value as Partial<ProviderCaptureRecord>;
  if (
    typeof record.status !== "string" ||
    typeof record.attempts !== "number" ||
    typeof record.first_failed_at !== "string"
  ) {
    return null;
  }
  return record as ProviderCaptureRecord;
}
