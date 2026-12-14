// A URL a member typed may only point at the public internet. Anything that resolves to this machine, the local
// network or a cloud metadata address is refused, so "play this mp3 link" can't be used to poke around the host.
import dnsCallback from "node:dns";
import dns from "node:dns/promises";
import net from "node:net";
import { Agent, buildConnector, type Dispatcher } from "undici";

function blockList(family: "ipv4" | "ipv6", subnets: [string, number][]) {
  const list = new net.BlockList();
  for (const [network, prefix] of subnets) list.addSubnet(network, prefix, family);
  return list;
}

// every IPv4 range that isn't the public internet
const PRIVATE_V4 = blockList("ipv4", [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.88.99.0", 24], // old 6to4 relays
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
]);

// public IPv6 unicast lives in 2000::/3 only; the rest is loopback, unspecified, unique local (fc00::/7), link-local
// (fe80::/10), multicast (ff00::/8) and other special space. A few blocks inside 2000::/3 aren't public either.
const PRIVATE_V6 = blockList("ipv6", [
  ["::", 3],
  ["4000::", 2],
  ["8000::", 1],
  ["2001::", 23], // IETF protocol assignments: Teredo, benchmarking, ORCHID
  ["2001:db8::", 32], // documentation
  ["3fff::", 20], // documentation
]);

function privateV4(ip: string) {
  return PRIVATE_V4.check(ip, "ipv4");
}

/** an IPv6 address as its eight 16-bit groups, or null when it isn't one */
export function ipv6Groups(ip: string): number[] | null {
  let text = ip.split("%")[0]!.toLowerCase();
  if (!net.isIPv6(text)) return null;
  // a trailing dotted IPv4 part (::ffff:127.0.0.1) is two groups written differently
  const dotted = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, -dotted[0].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const parts = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (parts.length !== 8) return null;
  const groups = parts.map((part) => parseInt(part, 16));
  return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

const v4From = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

function privateV6(ip: string) {
  const g = ipv6Groups(ip);
  if (!g) return true;
  const zeros = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // IPv6 forms that carry an IPv4 address reach that address, so they are judged by it. The URL parser writes
  // [::ffff:127.0.0.1] as [::ffff:7f00:1], which is why this works on the groups and not on the text.
  if (zeros(0, 5) && g[5] === 0xffff) return privateV4(v4From(g[6]!, g[7]!)); // IPv4-mapped
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return privateV4(v4From(g[6]!, g[7]!)); // NAT64
  if (g[0] === 0x2002) return privateV4(v4From(g[1]!, g[2]!)); // 6to4
  return PRIVATE_V6.check(g.map((x) => x.toString(16)).join(":"), "ipv6");
}

export function isPrivateAddress(ip: string) {
  return net.isIPv4(ip) ? privateV4(ip) : net.isIPv6(ip.split("%")[0]!) ? privateV6(ip) : true;
}

/** http(s) only, with a hostname that resolves to public addresses only */
export async function isSafePublicUrl(raw: string): Promise<boolean> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (net.isIP(host)) return !isPrivateAddress(host);
  try {
    const addrs = await dns.lookup(host, { all: true });
    return addrs.length > 0 && addrs.every((a) => !isPrivateAddress(a.address));
  } catch {
    return false;
  }
}

/** a connection the public-only dispatcher refused because the address it was about to dial is private */
export class PrivateAddressError extends Error {
  readonly code = "EPRIVATEADDRESS";
  constructor(host: string) {
    super(`${host} is not a public internet address`);
    this.name = "PrivateAddressError";
  }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dnsCallback.LookupAddress[], family?: number) => void;

/** dns.lookup for the dispatcher below: refuses a name when any of its addresses is private */
function publicLookup(hostname: string, options: dnsCallback.LookupOptions, callback: LookupCallback) {
  dnsCallback.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "");
    if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) return callback(new PrivateAddressError(hostname), "");
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
}

let publicAgent: Agent | null = null;

/**
 * a fetch dispatcher that checks the address it actually connects to. isSafePublicUrl looks the name up once and
 * fetch looks it up again, so a name whose DNS answer changes in between (DNS rebinding) could still reach the LAN;
 * with this dispatcher the second answer is checked too.
 */
export function publicOnlyDispatcher(): Dispatcher {
  if (!publicAgent) {
    const dial = buildConnector({ lookup: publicLookup } as never);
    publicAgent = new Agent({
      connect(options, callback) {
        // IP literals are dialled without a lookup, so they are checked here
        const host = options.hostname.replace(/^\[|\]$/g, "");
        if (net.isIP(host) && isPrivateAddress(host)) return callback(new PrivateAddressError(host), null);
        dial(options, callback);
      },
    });
  }
  return publicAgent;
}

/** true when a fetch failed because the public-only dispatcher refused the address */
export function isPrivateAddressRefusal(err: unknown): boolean {
  return err instanceof PrivateAddressError || (err instanceof Error && err.cause instanceof PrivateAddressError);
}

/**
 * GETs an address someone typed: every redirect hop must pass isSafePublicUrl and the connection itself refuses
 * private addresses. Resolves with the first response that isn't a redirect; the caller reads (and caps) the body.
 */
export async function fetchPublic(raw: string, init: RequestInit = {}, maxRedirects = 5): Promise<Response> {
  let current = raw;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!(await isSafePublicUrl(current))) throw new PrivateAddressError(safeHost(current));
    const res = await fetch(current, { ...init, redirect: "manual", dispatcher: publicOnlyDispatcher() } as RequestInit);
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return res;
    await res.body?.cancel().catch(() => undefined);
    current = new URL(location, current).toString();
  }
  throw new Error("that address redirects too many times");
}

function safeHost(raw: string) {
  try {
    return new URL(raw).hostname || "that address";
  } catch {
    return "that address";
  }
}
