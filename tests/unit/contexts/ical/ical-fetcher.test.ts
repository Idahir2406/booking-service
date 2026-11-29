import type {
  IcalFetchDeps,
  IcalHttpRequest,
  IcalHttpResponse,
  ResolvedAddress,
} from "@/src/contexts/ical/infrastructure/ical-fetcher";

import { Readable } from "node:stream";

import {
  IcalFetcher,
  IcalFetchError,
} from "@/src/contexts/ical/infrastructure/ical-fetcher";
import { isBlockedAddress } from "@/src/contexts/ical/infrastructure/ical-ssrf";

const OPTIONS = { timeoutMs: 2000, maxBytes: 1024 };
const ICS = "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n";

function response(
  status: number,
  headers: Record<string, string> = {},
  chunks: string[] = [],
): IcalHttpResponse & { destroyed: boolean } {
  const result = {
    status,
    headers,
    destroyed: false,
    body: Readable.from(chunks.map(chunk => Buffer.from(chunk))),
    destroy() {
      result.destroyed = true;
    },
  };
  return result;
}

function deps(
  dns: Record<string, string[]>,
  handler: (
    request: IcalHttpRequest,
  ) => IcalHttpResponse | Promise<IcalHttpResponse>,
) {
  const requests: IcalHttpRequest[] = [];
  const value: IcalFetchDeps = {
    resolve: vi.fn((hostname: string): Promise<ResolvedAddress[]> => {
      const addresses = Object.hasOwn(dns, hostname) ? dns[hostname] : null;
      if (!addresses) {
        return Promise.reject(new Error("ENOTFOUND"));
      }
      return Promise.resolve(
        addresses.map(address => ({
          address,
          family: address.includes(":") ? 6 : 4,
        })),
      );
    }),
    request: vi.fn((request: IcalHttpRequest) => {
      requests.push(request);
      return Promise.resolve(handler(request));
    }),
  };
  return { deps: value, requests };
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof IcalFetchError) {
      return error.code;
    }
    throw error;
  }
  return "no_error";
}

describe("isBlockedAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:8.8.8.8",
    "fd00::1",
    "fe80::1",
    "ff02::1",
    "64:ff9b::a00:1",
    "2002:7f00:1::1",
    "2001:db8::1",
    "not-an-ip",
  ])("blocks %s", address => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  it.each([
    "8.8.8.8",
    "151.101.1.1",
    "2606:4700::6810:84e5",
    "2a00:1450:4003::1",
  ])("allows public %s", address => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe("IcalFetcher (SSRF)", () => {
  it("rejects a host resolving to a private IP before connecting", async () => {
    const { deps: io, requests } = deps(
      { "calendar.example.com": ["10.0.0.5"] },
      () => response(200, {}, [ICS]),
    );
    const code = await errorCode(
      new IcalFetcher(io).fetch(
        "https://calendar.example.com/feed.ics",
        OPTIONS,
      ),
    );
    expect(code).toBe("blocked_address");
    expect(requests).toHaveLength(0);
  });

  it("rejects when ANY resolved address is private (DNS split answers)", async () => {
    const { deps: io, requests } = deps(
      { "calendar.example.com": ["93.184.216.34", "127.0.0.1"] },
      () => response(200, {}, [ICS]),
    );
    expect(
      await errorCode(
        new IcalFetcher(io).fetch(
          "https://calendar.example.com/x.ics",
          OPTIONS,
        ),
      ),
    ).toBe("blocked_address");
    expect(requests).toHaveLength(0);
  });

  it("rejects literal private IPs, local names, odd ports and credentials", async () => {
    const { deps: io, requests } = deps({}, () => response(200, {}, [ICS]));
    const fetcher = new IcalFetcher(io);
    expect(
      await errorCode(fetcher.fetch("http://127.0.0.1/x.ics", OPTIONS)),
    ).toBe("blocked_address");
    expect(await errorCode(fetcher.fetch("http://[::1]/x.ics", OPTIONS))).toBe(
      "blocked_address",
    );
    expect(
      await errorCode(fetcher.fetch("http://localhost/x.ics", OPTIONS)),
    ).toBe("invalid_url");
    expect(
      await errorCode(fetcher.fetch("https://example.com:8443/x.ics", OPTIONS)),
    ).toBe("invalid_url");
    expect(
      await errorCode(
        fetcher.fetch("https://user:pw@example.com/x.ics", OPTIONS),
      ),
    ).toBe("invalid_url");
    expect(await errorCode(fetcher.fetch("file:///etc/passwd", OPTIONS))).toBe(
      "invalid_url",
    );
    expect(requests).toHaveLength(0);
  });

  it("pins the connection to the validated IP", async () => {
    const { deps: io, requests } = deps(
      { "calendar.example.com": ["93.184.216.34"] },
      () => response(200, { etag: '"v1"' }, [ICS]),
    );
    const result = await new IcalFetcher(io).fetch(
      "webcal://calendar.example.com/feed.ics",
      {
        ...OPTIONS,
        etag: '"v0"',
        lastModified: "Mon, 01 Jan 2026 00:00:00 GMT",
      },
    );
    expect(result).toEqual({
      kind: "ok",
      body: ICS,
      etag: '"v1"',
      lastModified: null,
    });
    expect(requests[0]?.address).toEqual({
      address: "93.184.216.34",
      family: 4,
    });
    expect(requests[0]?.url.protocol).toBe("https:");
    expect(requests[0]?.headers["if-none-match"]).toBe('"v0"');
    expect(requests[0]?.headers["if-modified-since"]).toBe(
      "Mon, 01 Jan 2026 00:00:00 GMT",
    );
    expect(requests[0]?.headers["accept-encoding"]).toBe("identity");
  });

  it("re-validates redirects: a redirect to a private IP is rejected", async () => {
    const { deps: io, requests } = deps(
      {
        "calendar.example.com": ["93.184.216.34"],
        "internal.example.com": ["192.168.0.10"],
      },
      request =>
        request.url.hostname === "calendar.example.com"
          ? response(302, { location: "http://internal.example.com/admin" })
          : response(200, {}, [ICS]),
    );
    expect(
      await errorCode(
        new IcalFetcher(io).fetch(
          "https://calendar.example.com/x.ics",
          OPTIONS,
        ),
      ),
    ).toBe("blocked_address");
    expect(requests).toHaveLength(1);
  });

  it("follows at most 3 redirects", async () => {
    let hops = 0;
    const { deps: io, requests } = deps(
      { "calendar.example.com": ["93.184.216.34"] },
      () => {
        hops += 1;
        return response(301, { location: `/hop-${hops}` });
      },
    );
    expect(
      await errorCode(
        new IcalFetcher(io).fetch(
          "https://calendar.example.com/x.ics",
          OPTIONS,
        ),
      ),
    ).toBe("too_many_redirects");
    expect(requests).toHaveLength(4);
  });

  it("follows a valid relative redirect", async () => {
    const { deps: io, requests } = deps(
      { "calendar.example.com": ["93.184.216.34"] },
      request =>
        request.url.pathname === "/old.ics"
          ? response(301, { location: "/new.ics" })
          : response(200, {}, [ICS]),
    );
    const result = await new IcalFetcher(io).fetch(
      "https://calendar.example.com/old.ics",
      OPTIONS,
    );
    expect(result.kind).toBe("ok");
    expect(requests.map(request => request.url.pathname)).toEqual([
      "/old.ics",
      "/new.ics",
    ]);
  });

  it("aborts a body bigger than the max size while streaming", async () => {
    const big = response(200, {}, ["x".repeat(600), "y".repeat(600)]);
    const { deps: io } = deps(
      { "calendar.example.com": ["93.184.216.34"] },
      () => big,
    );
    expect(
      await errorCode(
        new IcalFetcher(io).fetch(
          "https://calendar.example.com/x.ics",
          OPTIONS,
        ),
      ),
    ).toBe("too_large");
    expect(big.destroyed).toBe(true);
  });

  it("rejects a declared Content-Length over the max size", async () => {
    const { deps: io } = deps(
      { "calendar.example.com": ["93.184.216.34"] },
      () => response(200, { "content-length": "999999" }, [ICS]),
    );
    expect(
      await errorCode(
        new IcalFetcher(io).fetch(
          "https://calendar.example.com/x.ics",
          OPTIONS,
        ),
      ),
    ).toBe("too_large");
  });

  it("304 = not modified; 4xx/5xx = http_status", async () => {
    const { deps: io } = deps(
      {
        "a.example.com": ["93.184.216.34"],
        "b.example.com": ["93.184.216.35"],
      },
      request =>
        request.url.hostname === "a.example.com"
          ? response(304)
          : response(403),
    );
    const fetcher = new IcalFetcher(io);
    expect(await fetcher.fetch("https://a.example.com/x.ics", OPTIONS)).toEqual(
      {
        kind: "not_modified",
      },
    );
    expect(
      await errorCode(fetcher.fetch("https://b.example.com/x.ics", OPTIONS)),
    ).toBe("http_status");
  });

  it("times out a slow server", async () => {
    const io: IcalFetchDeps = {
      resolve: () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
      request: request =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    };
    expect(
      await errorCode(
        new IcalFetcher(io).fetch("https://slow.example.com/x.ics", {
          ...OPTIONS,
          timeoutMs: 20,
        }),
      ),
    ).toBe("timeout");
  });
});
