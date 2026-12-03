import { SdkError, type NetworkId } from "./errors.ts";
import type { ClientOptions } from "./types.ts";

export type HttpResponse = { status: number; headers: Headers; body: unknown };

/**
 * One HTTP call with a timeout. Never throws on an HTTP status: each network reads its own
 * error format. Throws `unavailable` when the network cannot be reached or answers nonsense.
 */
export async function send(
  network: NetworkId,
  options: ClientOptions,
  url: string | URL,
  init: RequestInit = {},
): Promise<HttpResponse> {
  const doFetch = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await doFetch(url, {
      ...init,
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    });
  } catch (cause) {
    throw new SdkError(network, "unavailable", { detail: "request failed", cause });
  }
  const text = await response.text();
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
