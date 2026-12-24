import { SdkError, type NetworkId } from "./errors.ts";
import type { ClientOptions } from "./types.ts";

export type HttpResponse = { status: number; headers: Headers; body: unknown };

export type SendOptions = ClientOptions & {
  /**
   * This call makes the post public. Without a clear answer to it (too late, cut, server error)
   * the post may be out: `send` throws `interrupted`, so that it is never posted twice.
   */
  publishes?: boolean;
};

/** Failures that prove the request never left, as Bun 1.5 and Node 24 name them. */
const NEVER_LEFT = [
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
];

/**
 * One HTTP call with a timeout. Throws `unavailable` when the network cannot be reached or
 * answers nonsense. Never throws on an HTTP status, because each network reads its own error
 * format, except for a server error to the call that `publishes`.
 */
export async function send(
  network: NetworkId,
  options: SendOptions,
  url: string | URL,
  init: RequestInit = {},
): Promise<HttpResponse> {
  const doFetch = options.fetch ?? fetch;
  // The call that publishes is not tried again: a slow answer is worth waiting for.
  const patience = options.publishes ? 60_000 : 15_000;
  let response: Response;
  let text: string;
  try {
    response = await doFetch(url, {
      ...init,
      signal: AbortSignal.timeout(options.timeoutMs ?? patience),
    });
    // Read here: the timeout, or a cut connection, can also fall in the middle of the answer.
    text = await response.text();
  } catch (cause) {
    // Bun puts the code on the error, Node on its cause.
    const error = asRecord(cause);
    const reason = asString(error.code) ?? asString(asRecord(error.cause).code) ?? "";
    const mayBeOut = options.publishes && !NEVER_LEFT.includes(reason);
    throw new SdkError(network, mayBeOut ? "interrupted" : "unavailable", {
      detail: "request failed",
      cause,
    });
  }
  if (options.publishes && response.status >= 500) {
    const detail = text.slice(0, 300);
    throw new SdkError(network, "interrupted", { status: response.status, detail });
  }
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      // Gateways answer HTML when a network is down.
      if (response.status >= 500)
        throw new SdkError(network, "unavailable", { status: response.status });
      body = text;
    }
  }
  return { status: response.status, headers: response.headers, body };
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}
