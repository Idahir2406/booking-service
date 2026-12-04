import { ProviderRateLimitedError } from "@/contexts/providers/domain/provider.errors";
import {
  nextRateLimitWaitMs,
  parseRetryAfterMs,
  syncBackoffMs,
} from "@/contexts/providers/domain/provider-rate-limit";
import {
  type FetchLike,
  NuiteeClient,
  type NuiteeConfig,
  NuiteeHttpError,
} from "@/contexts/providers/infrastructure/nuitee/nuitee.client";
import { toProviderError } from "@/contexts/providers/infrastructure/nuitee/nuitee.errors";

const NOW = Date.parse("2027-03-01T10:00:00Z");

describe("parseRetryAfterMs", () => {
  it("reads delta-seconds (integer and decimal)", () => {
    expect(parseRetryAfterMs("120", NOW)).toBe(120_000);
    expect(parseRetryAfterMs(" 0 ", NOW)).toBe(0);
    expect(parseRetryAfterMs("1.5", NOW)).toBe(1500);
  });

  it("reads an HTTP date relative to now (past dates = 0)", () => {
    expect(parseRetryAfterMs("Mon, 01 Mar 2027 10:00:30 GMT", NOW)).toBe(
      30_000,
    );
    expect(parseRetryAfterMs("Mon, 01 Mar 2027 09:59:00 GMT", NOW)).toBe(0);
  });

  it("returns null when absent or invalid", () => {
    expect(parseRetryAfterMs(null, NOW)).toBeNull();
    expect(parseRetryAfterMs(undefined, NOW)).toBeNull();
    expect(parseRetryAfterMs("", NOW)).toBeNull();
    expect(parseRetryAfterMs("-5", NOW)).toBeNull();
    expect(parseRetryAfterMs("soon", NOW)).toBeNull();
    expect(parseRetryAfterMs("2027", NOW)).toBe(2_027_000);
  });
});

describe("nextRateLimitWaitMs", () => {
  const base = {
    attempt: 0,
    maxRetries: 2,
    retryAfterMs: null,
    waitedMs: 0,
    maxTotalWaitMs: 10_000,
    baseBackoffMs: 1000,
  };

  it("honors Retry-After within the budget", () => {
    expect(nextRateLimitWaitMs({ ...base, retryAfterMs: 3000 })).toBe(3000);
  });

  it("falls back to exponential backoff without Retry-After", () => {
    expect(nextRateLimitWaitMs(base)).toBe(1000);
    expect(nextRateLimitWaitMs({ ...base, attempt: 1, waitedMs: 1000 })).toBe(
      2000,
    );
  });

  it("gives up after maxRetries or when the wait exceeds the budget", () => {
    expect(nextRateLimitWaitMs({ ...base, attempt: 2 })).toBeNull();
    expect(nextRateLimitWaitMs({ ...base, retryAfterMs: 60_000 })).toBeNull();
    expect(
      nextRateLimitWaitMs({
        ...base,
        attempt: 1,
        waitedMs: 9000,
        retryAfterMs: 2000,
      }),
    ).toBeNull();
  });
});

describe("syncBackoffMs", () => {
  it("uses Retry-After or exponential backoff, capped", () => {
    const input = { baseMs: 5000, maxMs: 60_000, retryAfterMs: null };
    expect(syncBackoffMs({ ...input, consecutive: 1 })).toBe(5000);
    expect(syncBackoffMs({ ...input, consecutive: 3 })).toBe(20_000);
    expect(syncBackoffMs({ ...input, consecutive: 10 })).toBe(60_000);
    expect(
      syncBackoffMs({ ...input, consecutive: 1, retryAfterMs: 7000 }),
    ).toBe(7000);
    expect(
      syncBackoffMs({ ...input, consecutive: 1, retryAfterMs: 600_000 }),
    ).toBe(60_000);
  });
});

const CONFIG: NuiteeConfig = {
  apiKey: "test-key",
  apiBaseUrl: "https://api.example.test/v3.0",
  bookBaseUrl: "https://book.example.test/v3.0",
  paymentMethod: "ACC_CREDIT_CARD",
  guestNationality: "ES",
  currency: "EUR",
  ratesTimeoutMs: 8000,
  requestTimeoutMs: 30_000,
  retryBackoffMs: 0,
  maxRetries429: 2,
  maxRetryWait429Ms: 50,
};

function response(status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({ error: { code: status } }), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("NuiteeClient 429", () => {
  it("retries 429 honoring Retry-After and then succeeds", async () => {
    const fetchMock = vi.fn<FetchLike>();
    fetchMock
      .mockResolvedValueOnce(response(429, { "Retry-After": "0" }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: [] }), { status: 200 }),
      );
    const client = new NuiteeClient(CONFIG, fetchMock);
    await expect(
      client.request({ api: "data", method: "GET", path: "/data/hotel" }),
    ).resolves.toEqual({ data: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws the 429 when Retry-After exceeds the wait budget (no wait)", async () => {
    const fetchMock = vi.fn<FetchLike>();
    fetchMock.mockResolvedValue(response(429, { "Retry-After": "30" }));
    const error = await new NuiteeClient(CONFIG, fetchMock)
      .request({ api: "data", method: "GET", path: "/data/hotel" })
      .catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(NuiteeHttpError);
    expect((error as NuiteeHttpError).retryAfterMs).toBe(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("gives up after maxRetries429 persistent 429", async () => {
    const fetchMock = vi.fn<FetchLike>();
    fetchMock.mockImplementation(() =>
      Promise.resolve(response(429, { "Retry-After": "0" })),
    );
    await expect(
      new NuiteeClient(CONFIG, fetchMock).request({
        api: "data",
        method: "GET",
        path: "/data/hotel",
      }),
    ).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("maps a persistent 429 to ProviderRateLimitedError (transient)", () => {
    const mapped = toProviderError(
      new NuiteeHttpError(429, { error: { message: "Too many" } }, "/x", 4000),
      "searchRates",
    );
    expect(mapped).toBeInstanceOf(ProviderRateLimitedError);
    expect(mapped).toMatchObject({
      code: "RATE_LIMITED",
      httpStatus: 429,
      retriable: true,
      retryAfterMs: 4000,
    });
  });
});
