import type { IncomingHttpHeaders } from "node:http";
import type { LookupFunction } from "node:net";

import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";

import { ICAL_LIMITS } from "../domain/ical.constants";
import { IcalUrlError, parseFeedUrl, urlHostname } from "../domain/ical-url";
import { isBlockedAddress } from "./ical-ssrf";

export const ICAL_FETCH_ERROR = {
  INVALID_URL: "invalid_url",
  BLOCKED_ADDRESS: "blocked_address",
  DNS_FAILED: "dns_failed",
  TOO_MANY_REDIRECTS: "too_many_redirects",
  HTTP_STATUS: "http_status",
  TOO_LARGE: "too_large",
  TIMEOUT: "timeout",
  NETWORK: "network",
} as const;

export type IcalFetchErrorCode =
  (typeof ICAL_FETCH_ERROR)[keyof typeof ICAL_FETCH_ERROR];

/** Message shown to the host (feed last_error / API error). */
const ERROR_MESSAGES: Readonly<Record<IcalFetchErrorCode, string>> = {
  invalid_url: "La URL del calendario no es válida.",
  blocked_address: "La URL del calendario no apunta a un sitio público.",
  dns_failed: "No se encuentra el servidor del calendario.",
  too_many_redirects: "El calendario redirige demasiadas veces.",
  http_status: "El servidor del calendario respondió con un error.",
  too_large: "El calendario es demasiado grande.",
  timeout: "El servidor del calendario tardó demasiado en responder.",
  network: "No se pudo descargar el calendario.",
};

export class IcalFetchError extends Error {
  constructor(
    readonly code: IcalFetchErrorCode,
    message: string = ERROR_MESSAGES[code],
    readonly httpStatus: number | null = null,
  ) {
    super(message);
    this.name = "IcalFetchError";
  }
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface IcalHttpRequest {
  url: URL;
  /** Validated IP the connection is pinned to (no second DNS lookup). */
  address: ResolvedAddress;
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface IcalHttpResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Buffer | string>;
  destroy(): void;
}

/** I/O seams (DNS + one HTTP exchange); replaced in unit tests. */
export interface IcalFetchDeps {
  resolve(hostname: string): Promise<ResolvedAddress[]>;
  request(request: IcalHttpRequest): Promise<IcalHttpResponse>;
}

export interface IcalFetchOptions {
  etag?: string | null;
  lastModified?: string | null;
  timeoutMs: number;
  maxBytes: number;
}

export type IcalFetchResult =
  | { kind: "not_modified" }
  | {
      kind: "ok";
      body: string;
      etag: string | null;
      lastModified: string | null;
    };

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function headerValue(
  headers: IncomingHttpHeaders,
  name: string,
): string | null {
  const value = headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && first.trim() !== "" ? first.trim() : null;
}

async function resolveWithDns(hostname: string): Promise<ResolvedAddress[]> {
  const rows = await lookup(hostname, { all: true, verbatim: true });
  return rows.map(row => ({
    address: row.address,
    family: row.family === 6 ? 6 : 4,
  }));
}

/**
 * One HTTP(S) exchange connected to `address` (pinned: Node's lookup is
 * replaced, so a DNS rebinding between the check and the connection can
 * not redirect the socket). TLS still verifies the certificate against the
 * hostname (SNI = hostname).
 */
function requestPinned(request: IcalHttpRequest): Promise<IcalHttpResponse> {
  const { url, address } = request;
  const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [{ address: address.address, family: address.family }]);
      return;
    }
    callback(null, address.address, address.family);
  };
  const hostname = urlHostname(url);
  const secure = url.protocol === "https:";
  const transport = secure ? https : http;
  return new Promise((resolve, reject) => {
    const outgoing = transport.request(
      {
        protocol: url.protocol,
        hostname,
        port: url.port === "" ? (secure ? 443 : 80) : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers: request.headers,
        signal: request.signal,
        lookup: pinnedLookup,
        agent: false,
        ...(secure && isIP(hostname) === 0 ? { servername: hostname } : {}),
      },
      response => {
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: response,
          destroy: () => response.destroy(),
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

export const NODE_ICAL_FETCH_DEPS: IcalFetchDeps = {
  resolve: resolveWithDns,
  request: requestPinned,
};

/**
 * Downloads an iCal feed typed by a host, with SSRF protection:
 * - http(s), default port, no credentials (parseFeedUrl);
 * - every DNS answer must be public (isBlockedAddress), checked again on
 *   each redirect (max ICAL_LIMITS.MAX_REDIRECTS, followed manually);
 * - the socket connects to the validated IP;
 * - one deadline for the whole download, streamed size cap, no compression;
 * - conditional GET (If-None-Match / If-Modified-Since), 304 = not_modified.
 * Never logs the URL (it carries the channel token): use maskFeedUrl.
 */
export class IcalFetcher {
  constructor(private readonly deps: IcalFetchDeps = NODE_ICAL_FETCH_DEPS) {}

  async fetch(
    rawUrl: string,
    options: IcalFetchOptions,
  ): Promise<IcalFetchResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, options.timeoutMs);
    try {
      return await this.fetchWithin(rawUrl, options, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) {
        throw new IcalFetchError(ICAL_FETCH_ERROR.TIMEOUT);
      }
      if (error instanceof IcalFetchError) {
        throw error;
      }
      throw new IcalFetchError(ICAL_FETCH_ERROR.NETWORK);
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchWithin(
    rawUrl: string,
    options: IcalFetchOptions,
    signal: AbortSignal,
  ): Promise<IcalFetchResult> {
    let url = this.parse(rawUrl);
    const headers: Record<string, string> = {
      accept: "text/calendar, text/plain;q=0.9, */*;q=0.5",
      "accept-encoding": "identity",
      "user-agent": "viajes4patas-ical/1.0",
    };
    if (options.etag) {
      headers["if-none-match"] = options.etag;
    }
    if (options.lastModified) {
      headers["if-modified-since"] = options.lastModified;
    }

    for (let redirects = 0; ; redirects += 1) {
      const address = await this.resolveSafe(url);
      const response = await this.deps.request({
        url,
        address,
        headers,
        signal,
      });

      if (REDIRECT_STATUSES.has(response.status)) {
        response.destroy();
        const location = headerValue(response.headers, "location");
        if (redirects >= ICAL_LIMITS.MAX_REDIRECTS) {
          throw new IcalFetchError(ICAL_FETCH_ERROR.TOO_MANY_REDIRECTS);
        }
        if (!location) {
          throw new IcalFetchError(
            ICAL_FETCH_ERROR.HTTP_STATUS,
            undefined,
            response.status,
          );
        }
        url = this.parse(new URL(location, url).toString());
        continue;
      }

      if (response.status === 304) {
        response.destroy();
        return { kind: "not_modified" };
      }
      if (response.status < 200 || response.status >= 300) {
        response.destroy();
        throw new IcalFetchError(
          ICAL_FETCH_ERROR.HTTP_STATUS,
          `${ERROR_MESSAGES.http_status} (HTTP ${response.status})`,
          response.status,
        );
      }

      const declared = Number(headerValue(response.headers, "content-length"));
      if (Number.isFinite(declared) && declared > options.maxBytes) {
        response.destroy();
        throw new IcalFetchError(ICAL_FETCH_ERROR.TOO_LARGE);
      }
      const body = await this.readCapped(response, options.maxBytes);
      return {
        kind: "ok",
        body,
        etag: headerValue(response.headers, "etag"),
        lastModified: headerValue(response.headers, "last-modified"),
      };
    }
  }

  private parse(raw: string): URL {
    try {
      return parseFeedUrl(raw);
    } catch (error) {
      if (error instanceof IcalUrlError) {
        throw new IcalFetchError(ICAL_FETCH_ERROR.INVALID_URL, error.message);
      }
      throw error;
    }
  }

  /** Every resolved address must be public; the first one is used. */
  private async resolveSafe(url: URL): Promise<ResolvedAddress> {
    const hostname = urlHostname(url);
    const literal = isIP(hostname);
    let addresses: ResolvedAddress[];
    if (literal === 0) {
      try {
        addresses = await this.deps.resolve(hostname);
      } catch {
        throw new IcalFetchError(ICAL_FETCH_ERROR.DNS_FAILED);
      }
    } else {
      addresses = [{ address: hostname, family: literal === 6 ? 6 : 4 }];
    }
    const first = addresses.at(0);
    if (!first) {
      throw new IcalFetchError(ICAL_FETCH_ERROR.DNS_FAILED);
    }
    if (addresses.some(entry => isBlockedAddress(entry.address))) {
      throw new IcalFetchError(ICAL_FETCH_ERROR.BLOCKED_ADDRESS);
    }
    return first;
  }

  private async readCapped(
    response: IcalHttpResponse,
    maxBytes: number,
  ): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buffer.length;
      if (total > maxBytes) {
        response.destroy();
        throw new IcalFetchError(ICAL_FETCH_ERROR.TOO_LARGE);
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
  }
}
