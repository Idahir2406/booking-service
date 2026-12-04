import {
  captureDeadlineMs,
  captureRetryDue,
  PROVIDER_CAPTURE_RETRY_DELAYS_MS,
  type ProviderCaptureRecord,
  readCaptureRecord,
  scheduleCaptureRetry,
} from "@/contexts/provider-reservations/domain/provider-capture-retry";
import { stripeIdempotencyKeys } from "@/contexts/stripe/utils/stripe-idempotency.util";

const MIN = 60_000;
const HOUR = 60 * MIN;
const AUTH_MAX_AGE = 144 * HOUR;
const AUTHORIZED = Date.parse("2027-05-01T10:00:00Z");

describe("scheduleCaptureRetry", () => {
  it("follows 15 min, 1 h, 4 h, 12 h and then gives up", () => {
    expect(PROVIDER_CAPTURE_RETRY_DELAYS_MS).toEqual([
      15 * MIN,
      HOUR,
      4 * HOUR,
      12 * HOUR,
    ]);
    const failedAt = new Date(AUTHORIZED + HOUR);
    const at = (attempts: number) =>
      scheduleCaptureRetry({
        attempts,
        failedAt,
        authorizedAtMs: AUTHORIZED,
        authMaxAgeMs: AUTH_MAX_AGE,
      });
    expect(at(1)).toEqual({
      kind: "retry_at",
      at: new Date(failedAt.getTime() + 15 * MIN),
    });
    expect(at(2)).toEqual({
      kind: "retry_at",
      at: new Date(failedAt.getTime() + HOUR),
    });
    expect(at(4)).toEqual({
      kind: "retry_at",
      at: new Date(failedAt.getTime() + 12 * HOUR),
    });
    expect(at(5)).toEqual({ kind: "give_up", reason: "max_attempts" });
  });

  it("moves the last attempt to the authorization deadline, then gives up", () => {
    const deadline = captureDeadlineMs(AUTHORIZED, AUTH_MAX_AGE) ?? 0;
    // 12 h retry would land after the deadline: retried right at it.
    const failedAt = new Date(deadline - 3 * HOUR);
    expect(
      scheduleCaptureRetry({
        attempts: 4,
        failedAt,
        authorizedAtMs: AUTHORIZED,
        authMaxAgeMs: AUTH_MAX_AGE,
      }),
    ).toEqual({ kind: "retry_at", at: new Date(deadline) });
    // Failed at the deadline itself: nothing left to try.
    expect(
      scheduleCaptureRetry({
        attempts: 2,
        failedAt: new Date(deadline),
        authorizedAtMs: AUTHORIZED,
        authMaxAgeMs: AUTH_MAX_AGE,
      }),
    ).toEqual({ kind: "give_up", reason: "authorization_expiring" });
  });

  it("without a known authorization time only the table applies", () => {
    expect(
      scheduleCaptureRetry({
        attempts: 1,
        failedAt: new Date(AUTHORIZED),
        authorizedAtMs: null,
        authMaxAgeMs: AUTH_MAX_AGE,
      }),
    ).toEqual({ kind: "retry_at", at: new Date(AUTHORIZED + 15 * MIN) });
  });
});

describe("captureRetryDue", () => {
  const record: ProviderCaptureRecord = {
    status: "pending",
    attempts: 1,
    first_failed_at: "2027-05-01T11:00:00.000Z",
    last_attempt_at: "2027-05-01T11:00:00.000Z",
    next_attempt_at: "2027-05-01T11:15:00.000Z",
    last_error: "card_declined",
  };
  const due = (now: string, overrides: Partial<ProviderCaptureRecord> = {}) =>
    captureRetryDue({
      record: { ...record, ...overrides },
      now: new Date(now),
      authorizedAtMs: AUTHORIZED,
      authMaxAgeMs: AUTH_MAX_AGE,
    });

  it("waits until next_attempt_at, then attempts", () => {
    expect(due("2027-05-01T11:10:00Z")).toEqual({ kind: "wait" });
    expect(due("2027-05-01T11:15:00Z")).toEqual({ kind: "attempt" });
  });

  it("gives up once past the authorization deadline", () => {
    expect(due("2027-05-07T09:00:00Z")).toEqual({
      kind: "give_up",
      reason: "authorization_expiring",
    });
  });

  it("ignores terminal records", () => {
    expect(due("2027-05-01T12:00:00Z", { status: "captured" })).toEqual({
      kind: "wait",
    });
  });

  it("reads only well-formed records", () => {
    expect(readCaptureRecord(record)).toEqual(record);
    expect(readCaptureRecord({ status: "pending" })).toBeNull();
    expect(readCaptureRecord(null)).toBeNull();
  });
});

describe("providerCapture idempotency key", () => {
  it("keeps the original key for the first capture and one per retry", () => {
    expect(stripeIdempotencyKeys.providerCapture(7, "pi_1")).toBe(
      "provider-capture:7:pi_1",
    );
    expect(stripeIdempotencyKeys.providerCapture(7, "pi_1", 1)).toBe(
      "provider-capture:7:pi_1",
    );
    expect(stripeIdempotencyKeys.providerCapture(7, "pi_1", 3)).toBe(
      "provider-capture:7:pi_1:retry-3",
    );
  });
});
