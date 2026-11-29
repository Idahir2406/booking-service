import { ICAL_LIMITS } from "./ical.constants";

export class IcalUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IcalUrlError";
  }
}

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".intranet",
  ".lan",
  ".home.arpa",
];

/** Hostname without IPv6 brackets, lower case, no trailing dot. */
export function urlHostname(url: URL): string {
  return url.hostname
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "")
    .toLowerCase();
}

/**
 * Syntactic checks of a feed URL typed by the host (the address checks are
 * done after DNS, see ical-ssrf): http(s) only, default port, no
 * credentials, no local-looking hostname. webcal:// is accepted as https://.
 */
export function parseFeedUrl(raw: string): URL {
  const trimmed = String(raw).trim();
  if (trimmed === "" || trimmed.length > ICAL_LIMITS.MAX_URL_LENGTH) {
    throw new IcalUrlError("La URL del calendario no es válida.");
  }
  const normalized = /^webcals?:\/\//i.test(trimmed)
    ? trimmed.replace(/^webcals?:\/\//i, "https://")
    : trimmed;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    throw new IcalUrlError("La URL del calendario no es válida.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new IcalUrlError("La URL del calendario debe empezar por https://.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new IcalUrlError(
      "La URL del calendario no puede llevar usuario ni contraseña.",
    );
  }
  if (url.port !== "") {
    const port = Number(url.port);
    const defaultPort = url.protocol === "https:" ? 443 : 80;
    if (port !== defaultPort) {
      throw new IcalUrlError(
        "La URL del calendario no puede usar un puerto distinto del habitual.",
      );
    }
  }
  const host = urlHostname(url);
  if (
    host === "" ||
    host === "localhost" ||
    (!host.includes(".") && !host.includes(":")) ||
    BLOCKED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))
  ) {
    throw new IcalUrlError(
      "La URL del calendario no apunta a un sitio público.",
    );
  }
  url.hash = "";
  return url;
}

/**
 * Feed URL safe for the browser and the logs: the path and query carry the
 * channel token, so only the origin and a hint of the path are kept.
 */
export function maskFeedUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "(URL no válida)";
  }
  const firstSegment = url.pathname.split("/").find(part => part !== "");
  const hint =
    firstSegment && firstSegment.length <= 24 && !/\d{4,}/.test(firstSegment)
      ? `/${firstSegment}/…`
      : "/…";
  return `${url.protocol}//${url.host}${url.pathname === "/" && url.search === "" ? "/" : hint}`;
}
