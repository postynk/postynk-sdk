export { SdkError, type NetworkId, type SdkErrorCode } from "./errors.ts";
export {
  validatePost,
  type Account,
  type ClientOptions,
  type Limits,
  type MediaInput,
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
  type LinkedInVisibility,
} from "./linkedin.ts";
export {
  createTelegram,
  parseChatReference,
  TELEGRAM_LIMITS,
  type Telegram,
  type TelegramOptions,
  type TelegramPublishOptions,
} from "./telegram.ts";

export {
  createMeta,
  FACEBOOK_LIMITS,
  FACEBOOK_SCOPES,
  INSTAGRAM_LIMITS,
  INSTAGRAM_SCOPES,
  META_VERSION,
  type Meta,
  type MetaAccount,
  type MetaOptions,
} from "./meta.ts";

import { LINKEDIN_LIMITS } from "./linkedin.ts";
import { FACEBOOK_LIMITS, INSTAGRAM_LIMITS } from "./meta.ts";
import { TELEGRAM_LIMITS } from "./telegram.ts";
import type { NetworkId } from "./errors.ts";
import type { Limits } from "./types.ts";

/** Limits of every supported network, for editors that count before publishing. */
export const NETWORK_LIMITS: Record<NetworkId, Limits> = {
  linkedin: LINKEDIN_LIMITS,
  telegram: TELEGRAM_LIMITS,
  facebook: FACEBOOK_LIMITS,
  instagram: INSTAGRAM_LIMITS,
};
