import type { NetworkId } from "./errors.ts";

/** What every network client is given at creation, besides its own credentials. */
export type ClientOptions = {
  /** Replace the global `fetch` (tests, proxies, instrumentation). */
  fetch?: typeof fetch;
  /** Abort a call after this many milliseconds (default 15 000). */
  timeoutMs?: number;
};

/** A place posts are published to: a profile, a page, a channel, a group. */
export type Account = {
  network: NetworkId;
  /** Stable identifier on the network, as the publish call expects it. */
  id: string;
  kind: "profile" | "page" | "channel" | "group";
  name: string;
  /** Public handle without "@", when the network has one. */
  handle: string | null;
  /** Address of the picture. It may expire: copy the image rather than storing the address. */
  avatarUrl: string | null;
};

/** OAuth tokens as returned by a network. Store them encrypted; never send them to a browser. */
export type Tokens = {
  accessToken: string;
  /** When the access token stops working. */
  expiresAt: Date;
  /** Only some networks, and only some apps, receive one. */
  refreshToken: string | null;
  refreshExpiresAt: Date | null;
  scopes: string[];
};

export type PostInput = {
  /** Plain text exactly as the author typed it: each client escapes it for its network. */
  text: string;
};

export type Published = {
  /** Identifier of the post on the network. */
  id: string;
  /** Public address of the post, when the network gives a way to build it. */
  url: string | null;
};

/** What a network accepts, so that an editor can count and warn before publishing. */
export type Limits = {
  textMaxLength: number;
};

export type PostIssue = { code: "text_empty" | "text_too_long"; limit?: number };

/** Problems that would make a network refuse this post; an empty list means it can go. */
export function validatePost(limits: Limits, post: PostInput): PostIssue[] {
  const length = [...post.text.trim()].length;
  if (length === 0) return [{ code: "text_empty" }];
  if (length > limits.textMaxLength) {
    return [{ code: "text_too_long", limit: limits.textMaxLength }];
  }
  return [];
}
