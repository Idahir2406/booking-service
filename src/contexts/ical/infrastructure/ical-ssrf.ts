import { BlockList, isIP } from "node:net";

/**
 * SSRF address policy of the iCal fetcher. IPv4: everything except the
 * private / loopback / link-local / CGNAT / multicast / reserved /
 * documentation ranges. IPv6: only global unicast (2000::/3), minus the
 * transition / documentation prefixes that embed or hide IPv4 (6to4,
 * Teredo, ...). IPv4-mapped, NAT64, ULA, link-local and multicast IPv6 fall
 * outside 2000::/3 and are therefore blocked.
 */
const BLOCKED_IPV4: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local (cloud metadata)
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
];

const BLOCKED_IPV6_INSIDE_GLOBAL: readonly (readonly [string, number])[] = [
  ["2001::", 23], // IETF protocol assignments (Teredo 2001::/32, ORCHID...)
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4 (embeds IPv4)
  ["3fff::", 20], // documentation (RFC 9637)
];

const ipv4Blocked = new BlockList();
for (const [network, prefix] of BLOCKED_IPV4) {
  ipv4Blocked.addSubnet(network, prefix, "ipv4");
}

// Separate lists: an IPv6 list with ::ffff:0:0/96 would also match every
// IPv4 checked against it.
const ipv6GlobalUnicast = new BlockList();
ipv6GlobalUnicast.addSubnet("2000::", 3, "ipv6");

const ipv6Blocked = new BlockList();
for (const [network, prefix] of BLOCKED_IPV6_INSIDE_GLOBAL) {
  ipv6Blocked.addSubnet(network, prefix, "ipv6");
}

/** true when the iCal fetcher must never connect to `address`. */
export function isBlockedAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    return ipv4Blocked.check(address, "ipv4");
  }
  if (version === 6) {
    const normalized = address.replace(/%.*$/, "");
    if (!ipv6GlobalUnicast.check(normalized, "ipv6")) {
      return true;
    }
    return ipv6Blocked.check(normalized, "ipv6");
  }
  return true;
}
