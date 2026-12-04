import type { ProviderPaymentMethod } from "../../domain/provider.types";

import { Inject, Injectable, Logger, Optional } from "@nestjs/common";

import {
  nextRateLimitWaitMs,
  parseRetryAfterMs,
} from "../../domain/provider-rate-limit";

export const NUITEE_CONFIG = Symbol("NUITEE_CONFIG");

export interface NuiteeConfig {
  /** null/empty = not configured (calls throw ProviderNotConfiguredError). */
  apiKey: string | null;
  apiBaseUrl: string;
  bookBaseUrl: string;
  paymentMethod: ProviderPaymentMethod;
  guestNationality: string;
  currency: string;
  ratesTimeoutMs: number;
  requestTimeoutMs: number;
  /** Retries on HTTP 503 only (same payload). Default 2. */
  maxRetries503?: number;
  /** Base backoff (ms), doubled per attempt. Default 500. */
  retryBackoffMs?: number;
  /** Retries on HTTP 429 honoring Retry-After. Default 2. */
  maxRetries429?: number;
  /**
   * Total wait budget (ms) for 429 retries of one call. A Retry-After above
   * the remaining budget is not waited: the 429 is thrown (rate limited).
   * Default 10 000.
   */
  maxRetryWait429Ms?: number;
}

export const NUITEE_API = {
  DATA: "data",
  BOOK: "book",
} as const;

export type NuiteeApi = (typeof NUITEE_API)[keyof typeof NUITEE_API];

export type NuiteeHttpMethod = "GET" | "POST" | "PUT";

export type NuiteeQueryValue = string | number | boolean | null | undefined;

export interface NuiteeRequest {
  api: NuiteeApi;
  method: NuiteeHttpMethod;
  /** Path relative to the API base, starting with "/". */
  path: string;
  query?: Readonly<Record<string, NuiteeQueryValue>>;
  body?: unknown;
  /** Defaults to config.requestTimeoutMs. */
  timeoutMs?: number;
}

/** Non-2xx response; `body` is the parsed JSON (or raw text). */
export class NuiteeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
    readonly path: string,
    /** Retry-After of a 429/503 in ms (null = absent or invalid). */
    readonly retryAfterMs: number | null = null,
  ) {
    super(`Nuitee HTTP ${status} on ${path}`);
    this.name = "NuiteeHttpError";
  }
}

/** Network failure or local timeout (AbortController). */
export class NuiteeNetworkError extends Error {
  constructor(
    message: string,
    readonly timedOut: boolean,
    readonly path: string,
  ) {
    super(message);
    this.name = "NuiteeNetworkError";
  }
}

/** API key missing. */
export class NuiteeNotConfiguredError extends Error {
  constructor() {
    super("NUITEE_API_KEY is not configured");
    this.name = "NuiteeNotConfiguredError";
  }
}

export type FetchLike = typeof fetch;
export const NUITEE_FETCH = Symbol("NUITEE_FETCH");

const DEFAULT_MAX_RETRIES_503 = 2;
const DEFAULT_RETRY_BACKOFF_MS = 500;
const DEFAULT_MAX_RETRIES_429 = 2;
const DEFAULT_MAX_RETRY_WAIT_429_MS = 10_000;
/** 429 without Retry-After: 1 s, 2 s... (capped by the wait budget). */
const RATE_LIMIT_BACKOFF_MS = 1000;

/**
 * Thin LiteAPI v3.0 HTTP client on the Node global fetch: X-API-Key auth,
 * JSON in/out, per-call AbortController timeout and retry ONLY on HTTP 503
 * with the exact same payload (LiteAPI documents 503 as "retry") and on 429
 * honoring Retry-After within a small wait budget (a 429 was not processed,
 * so repeating it is safe). Timeouts are never retried: a book may already
 * exist (caller reconciles).
 */
@Injectable()
export class NuiteeClient {
  private readonly logger = new Logger(NuiteeClient.name);
  private readonly fetchImpl: FetchLike;

  constructor(
    @Inject(NUITEE_CONFIG) private readonly config: NuiteeConfig,
    @Optional() @Inject(NUITEE_FETCH) fetchImpl?: FetchLike,
  ) {
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  get settings(): Readonly<NuiteeConfig> {
    return this.config;
  }

  isConfigured(): boolean {
    return Boolean(this.config.apiKey && this.config.apiKey.trim() !== "");
  }

  async request<T = unknown>(request: NuiteeRequest): Promise<T> {
    if (!this.isConfigured()) {
      throw new NuiteeNotConfiguredError();
    }
    const url = this.buildUrl(request);
    const payload =
      request.body === undefined ? undefined : JSON.stringify(request.body);
    const maxRetries = this.config.maxRetries503 ?? DEFAULT_MAX_RETRIES_503;
    const backoff = this.config.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
    const maxRetries429 = this.config.maxRetries429 ?? DEFAULT_MAX_RETRIES_429;
    const maxWait429 =
      this.config.maxRetryWait429Ms ?? DEFAULT_MAX_RETRY_WAIT_429_MS;
    let retries503 = 0;
    let retries429 = 0;
    let waited429 = 0;

    for (;;) {
      try {
        return (await this.send(request, url, payload)) as T;
      } catch (error) {
        if (!(error instanceof NuiteeHttpError)) {
          throw error;
        }
        if (error.status === 429) {
          const waitMs = nextRateLimitWaitMs({
            attempt: retries429,
            maxRetries: maxRetries429,
            retryAfterMs: error.retryAfterMs,
            waitedMs: waited429,
            maxTotalWaitMs: maxWait429,
            baseBackoffMs: RATE_LIMIT_BACKOFF_MS,
          });
          if (waitMs === null) {
            throw error;
          }
          retries429 += 1;
          waited429 += waitMs;
          this.logger.warn(
            `Nuitee 429 on ${request.method} ${request.path}; retry ${retries429}/${maxRetries429} in ${waitMs} ms`,
          );
          await delay(waitMs);
          continue;
        }
        if (error.status !== 503 || retries503 >= maxRetries) {
          throw error;
        }
        const waitMs = backoff * 2 ** retries503;
        retries503 += 1;
        this.logger.warn(
          `Nuitee 503 on ${request.method} ${request.path}; retry ${retries503}/${maxRetries} in ${waitMs} ms`,
        );
        await delay(waitMs);
      }
    }
  }

  private async send(
    request: NuiteeRequest,
    url: string,
    payload: string | undefined,
  ): Promise<unknown> {
    const timeoutMs = request.timeoutMs ?? this.config.requestTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchImpl(url, {
        method: request.method,
        headers: {
          "X-API-Key": this.config.apiKey ?? "",
          Accept: "application/json",
          ...(payload === undefined
            ? {}
            : { "Content-Type": "application/json" }),
        },
        body: payload,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      const timedOut = controller.signal.aborted;
      throw new NuiteeNetworkError(
        timedOut
          ? `Nuitee timeout after ${timeoutMs} ms on ${request.method} ${request.path}`
          : `Nuitee network error on ${request.method} ${request.path}: ${
              error instanceof Error ? error.message : String(error)
            }`,
        timedOut,
        request.path,
      );
    } finally {
      clearTimeout(timer);
    }

    const body = parseJsonTolerant(text);
    if (!response.ok) {
      throw new NuiteeHttpError(
        response.status,
        body,
        request.path,
        parseRetryAfterMs(response.headers.get("retry-after"), Date.now()),
      );
    }
    return body;
  }

  private buildUrl(request: NuiteeRequest): string {
    const base =
      request.api === NUITEE_API.BOOK
        ? this.config.bookBaseUrl
        : this.config.apiBaseUrl;
    const url = new URL(base.replace(/\/+$/, "") + request.path);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      if (value === undefined || value === null || value === "") {
        continue;
      }
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }
}

/** Empty body -> null; invalid JSON -> the raw text (never throws). */
export function parseJsonTolerant(text: string): unknown {
  if (text.trim() === "") {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
