import { createHmac } from "node:crypto";
import { BlockList, isIP } from "node:net";

/** Events a webhook can ask for. Mirrors the `webhook_event` enum. */
export const WEBHOOK_EVENTS = [
  "ingestion.searchable",
  "ingestion.memories_ready",
  "ingestion.failed",
  "memory.created",
  "memory.replaced",
  "memory.retracted",
  "memory.expired",
  "memory.deleted",
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

const BLOCKED_IPV4 = [
  ["0.0.0.0", 8], // This network
  ["10.0.0.0", 8], // Private
  ["100.64.0.0", 10], // Carrier NAT, also used inside clouds
  ["127.0.0.0", 8], // Loopback
  ["169.254.0.0", 16], // Link-local, with cloud metadata
  ["172.16.0.0", 12], // Private
  ["192.0.0.0", 24], // Protocol assignments
  ["192.0.2.0", 24], // Documentation
  ["192.88.99.0", 24], // 6to4 relays
  ["192.168.0.0", 16], // Private
  ["198.18.0.0", 15], // Benchmarking
  ["198.51.100.0", 24], // Documentation
  ["203.0.113.0", 24], // Documentation
  ["224.0.0.0", 4], // Multicast
  ["240.0.0.0", 4], // Reserved and broadcast
] as const;

// Ranges inside 2000::/3 that are not public or that embed an IPv4 address
const BLOCKED_IPV6 = [
  ["2001::", 23], // Protocol assignments, with Teredo
  ["2001:db8::", 32], // Documentation
  ["2002::", 16], // 6to4
  ["3fff::", 20], // Documentation
] as const;

const blocked = new BlockList();
for (const [net, prefix] of BLOCKED_IPV4) blocked.addSubnet(net, prefix);
for (const [net, prefix] of BLOCKED_IPV6)
  blocked.addSubnet(net, prefix, "ipv6");
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");

/** Whether an IP address is on the public internet. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address);
  // Only 2000::/3 is in use. That leaves out loopback, private, link-local and
  // the ranges that map IPv4 addresses.
  if (family === 6) {
    return globalIpv6.check(address, "ipv6") && !blocked.check(address, "ipv6");
  }
  return false;
}

/** The address a URL's host is, or null if the host is a name. */
export function literalAddress(url: URL): string | null {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return isIP(host) ? host : null;
}

/**
 * Why a webhook URL cannot be used, or null. A name that passes can still
 * resolve to a private address, so delivery checks what it connects to.
 */
export function webhookUrlProblem(raw: string): string | null {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  if (!url) return "Must be a URL";
  if (url.protocol !== "https:") return "Must use https";
  if (url.username || url.password) return "Must not contain credentials";
  const address = literalAddress(url);
  const name = url.hostname.replace(/\.$/, "");
  if (address ? !isPublicAddress(address) : !name.includes(".")) {
    return "Must be a public address";
  }
  return null;
}

/**
 * The `X-Whimsync-Signature` header: HMAC-SHA256 over `<timestamp>.<body>`. The
 * signed time lets a receiver refuse an old request that is sent again.
 */
export function signWebhook(secret: string, timestamp: number, body: string) {
  const mac = createHmac("sha256", secret)
    .update(`${timestamp}.${body}`)
    .digest("hex");
  return `t=${timestamp},v1=${mac}`;
}
