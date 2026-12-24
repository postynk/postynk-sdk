export type NetworkId = "linkedin" | "telegram" | "facebook" | "instagram" | "youtube" | "tiktok";

/**
 * Why a call to a network failed, in terms the calling app can act on:
 * - `auth_expired`: the access was valid and is not any more (expired or revoked): reconnect.
 * - `permission_denied`: the account or bot lacks a right (scope, administrator, posting).
 * - `not_found`: the account, chat or post does not exist or is not visible.
 * - `invalid_request`: the content was refused (too long, malformed): retrying will not help.
 * - `rate_limited`: too many calls; `retryAfterSeconds` says when to retry, when known.
 * - `unavailable`: the network or the connection failed; safe to retry later.
 * - `configuration`: the app's own credentials are wrong (client secret, bot token).
 * - `interrupted`: the network gave no clear answer to the call that publishes, so the post may
 *   be out: look on the network before posting again.
 */
export type SdkErrorCode =
  | "auth_expired"
  | "permission_denied"
  | "not_found"
  | "invalid_request"
  | "rate_limited"
  | "unavailable"
  | "configuration"
  | "interrupted";

export class SdkError extends Error {
  override readonly name = "SdkError";
  readonly code: SdkErrorCode;
  readonly network: NetworkId;
  /** HTTP status returned by the network, when there was a response. */
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  /** The network's own message, for logs only: never show it to end users. */
  readonly detail: string | undefined;

  constructor(
    network: NetworkId,
    code: SdkErrorCode,
    options: { status?: number; retryAfterSeconds?: number; detail?: string; cause?: unknown } = {},
  ) {
    super(`${network}: ${code}${options.detail ? ` (${options.detail})` : ""}`, {
      cause: options.cause,
    });
    this.network = network;
    this.code = code;
    this.status = options.status;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.detail = options.detail;
  }

  /** Whether the same call may succeed later without any change. */
  get retryable(): boolean {
    return this.code === "rate_limited" || this.code === "unavailable";
  }
}
