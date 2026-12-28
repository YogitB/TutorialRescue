/**
 * Shared hostname safety checks for server-side outbound requests.
 *
 * These are conservative allow/block helpers, not a full DNS/IP resolution
 * defense. DNS rebinding and redirects handled by the runtime fetch stack
 * require additional controls at the network/hosting layer.
 */

export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[|\]$/g, "");
}

const STRICT_IPV4_OCTET = /^(?:0|[1-9]\d{0,2})$/;
const STRICT_IPV4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/;
const STRICT_IPV6_GROUP = /^[0-9a-f]{1,4}$/i;

export function isLoopbackHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host === "localhost" || host === "::1") return true;
  const match = host.match(STRICT_IPV4);
  return Boolean(match && match[1] === "127" && match.slice(2).every((part) => STRICT_IPV4_OCTET.test(part) && Number(part) <= 255));
}

function parseStrictIPv4(host: string): number[] | null {
  const match = host.match(STRICT_IPV4);
  if (!match) return null; // A DNS name, not an IPv4 literal.
  const parts = match.slice(1);
  // Reject leading zeros and out-of-range octets conservatively.
  if (!parts.every((part) => STRICT_IPV4_OCTET.test(part) && Number(part) <= 255)) {
    return null;
  }
  return parts.map((part) => Number(part));
}

function isBlockedIPv4(host: string): boolean {
  const match = host.match(STRICT_IPV4);
  if (!match) return false; // A DNS name, not an IPv4 literal.
  const parts = parseStrictIPv4(host);
  if (!parts) return true; // Malformed IPv4-like literal (leading zeros/out-of-range): reject conservatively.
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 127) return true; // loopback 127.0.0.0/8
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // documentation 192.0.2.0/24
  if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // documentation
  if (a === 203 && b === 0 && c === 113) return true; // documentation
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function ipv4MappedIPv6ToIPv4(host: string): string | null {
  const mapped = host.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (mapped) return parseStrictIPv4(mapped[1]) ? mapped[1] : "0.0.0.0";

  const hexMapped = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hexMapped) return null;
  const high = parseInt(hexMapped[1], 16);
  const low = parseInt(hexMapped[2], 16);
  return [
    (high >> 8) & 0xff,
    high & 0xff,
    (low >> 8) & 0xff,
    low & 0xff,
  ].join(".");
}

function expandIPv6Groups(host: string): number[] | null {
  if (host.includes(".")) return null; // Embedded IPv4 tails are normalized by URL parsing; reject here.
  const [withoutZone, zone] = host.split("%");
  if (zone !== undefined && !zone) return null;
  const parts = withoutZone.split("::");
  if (parts.length > 2) return null;

  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (parts.length === 1 && missing !== 0) return null;
  if (parts.length === 2 && missing < 1) return null; // "::" must expand at least one group.

  const groups = [
    ...left,
    ...(parts.length === 2 ? Array<string>(missing).fill("0") : []),
    ...right,
  ];
  if (groups.length !== 8 || groups.some((group) => !STRICT_IPV6_GROUP.test(group))) {
    return null;
  }
  return groups.map((group) => Number.parseInt(group, 16));
}

function isBlockedIPv6(host: string): boolean {
  const groups = expandIPv6Groups(host);
  if (!groups) return true; // Unparseable IPv6-like hosts are rejected conservatively.
  const [first, second, third] = groups;
  if ((first & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast ff00::/8
  if (first === 0x2001 && second === 0x0db8) return true; // documentation
  if (first === 0x2001 && second === 0x0000) return true; // Teredo 2001::/32
  if (first === 0x2002) return true; // 6to4 2002::/16
  if (first === 0x0064 && second === 0xff9b) return true; // NAT64 well-known prefix
  if (first === 0x0100 && second === 0) return true; // discard-only 100::/64
  if (first === 0 && second === 0 && third === 0) return true; // unspecified / IPv4-compatible
  return false;
}

export function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (host === "::" || host === "0.0.0.0") return true;
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  if (!host.includes(".") && !host.includes(":")) return true; // single-label internal hosts

  const mapped = ipv4MappedIPv6ToIPv4(host);
  if (mapped) return isBlockedIPv4(mapped);

  if (host.includes(".") && !host.includes(":")) return isBlockedIPv4(host);
  if (host.includes(":")) return isBlockedIPv6(host);
  return false;
}
