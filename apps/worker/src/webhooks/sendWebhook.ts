import { lookup } from "node:dns/promises";
import https from "node:https";
import {
  isPublicAddress,
  literalAddress,
  webhookUrlProblem,
} from "@whimsync/core";

const TIMEOUT_MS = 10_000;

export interface SendResult {
  ok: boolean;
  statusCode: number | null;
  /** Short and safe to show: never a response body or an address. */
  error: string | null;
}

/** Replaced in tests, which have no public server to send to. */
export interface SendOptions {
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
  isAllowed?: (address: string) => boolean;
  ca?: string;
  timeoutMs?: number;
}

const failure = (error: string, statusCode: number | null = null) => ({
  ok: false,
  statusCode,
  error,
});

/**
 * POSTs a webhook to a public HTTPS address. The name is resolved once, every
 * address is checked, and the connection is pinned to one of them, so a second
 * DNS answer cannot lead inside. Redirects are not followed.
 */
export async function sendWebhook(
  rawUrl: string,
  body: string,
  headers: Record<string, string>,
  options: SendOptions = {},
): Promise<SendResult> {
  const {
    resolve = (host) => lookup(host, { all: true }),
    isAllowed = isPublicAddress,
    timeoutMs = TIMEOUT_MS,
  } = options;
  if (webhookUrlProblem(rawUrl)) return failure("The URL is not allowed");
  const url = new URL(rawUrl);
  const signal = AbortSignal.timeout(timeoutMs);
  const timedOut = new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
  timedOut.catch(() => {});

  let address: { address: string; family: number } | undefined;
  if (!literalAddress(url)) {
    let addresses: { address: string; family: number }[];
    try {
      addresses = await Promise.race([resolve(url.hostname), timedOut]);
    } catch {
      return failure(
        signal.aborted ? "Timed out" : "The host name could not be resolved",
      );
    }
    if (!addresses.length || addresses.some((a) => !isAllowed(a.address))) {
      return failure("The host is not a public address");
    }
    address = addresses[0];
  }

  return new Promise((done) => {
    const request = https.request(
      url,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
        ca: options.ca,
        // A pooled connection would skip the pinned address
        agent: false,
        signal,
        ...(address
          ? {
              lookup: (_host, lookupOptions, callback) => {
                if (lookupOptions.all) callback(null, [address]);
                else callback(null, address.address, address.family);
              },
            }
          : {}),
      },
      (response) => {
        const status = response.statusCode ?? 0;
        // Only the status matters, so the body is not read
        response.on("error", () => {});
        response.destroy();
        done(
          status >= 200 && status < 300
            ? { ok: true, statusCode: status, error: null }
            : failure(
                status >= 300 && status < 400
                  ? "Redirects are not followed"
                  : `The receiver answered ${status}`,
                status,
              ),
        );
      },
    );
    request.on("error", () => {
      done(failure(signal.aborted ? "Timed out" : "The connection failed"));
    });
    request.end(body);
  });
}
