export { SdkError, type NetworkId, type SdkErrorCode } from "./errors.ts";
export {
  validatePost,
  type Account,
  type ClientOptions,
  type Limits,
  type PostInput,
  type PostIssue,
  type Published,
  type Tokens,
} from "./types.ts";
export {
  createLinkedIn,
  escapeLittleText,
  LINKEDIN_LIMITS,
  LINKEDIN_SCOPES,
  LINKEDIN_VERSION,
  type LinkedIn,
  type LinkedInOptions,
} from "./linkedin.ts";
export {
  createTelegram,
  parseChatReference,
  TELEGRAM_LIMITS,
  type Telegram,
  type TelegramOptions,
} from "./telegram.ts";

import { LINKEDIN_LIMITS } from "./linkedin.ts";
import { TELEGRAM_LIMITS } from "./telegram.ts";
import type { NetworkId } from "./errors.ts";
import type { Limits } from "./types.ts";

/** Limits of every supported network, for editors that count before publishing. */
export const NETWORK_LIMITS: Record<NetworkId, Limits> = {
  linkedin: LINKEDIN_LIMITS,
  telegram: TELEGRAM_LIMITS,
};
