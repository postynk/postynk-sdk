import type { NetworkId } from "./errors.ts";

/** What every network client is given at creation, besides its own credentials. */
export type ClientOptions = {
  /** Replace the global `fetch` (tests, proxies, instrumentation). */
  fetch?: typeof fetch;
  /** Abort a call after this many ms (default 15 000, and 60 000 for the call that publishes). */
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

/** A file attached to a post: its content, or the address where the network fetches it. */
export type MediaInput = {
  type: "image" | "video";
  /** May be empty when the network fetches the file at `url`. */
  bytes: Uint8Array;
  /** "image/jpeg", "video/mp4"… */
  mime: string;
  /** File name shown by some networks ("atelier.jpg"). */
  name: string;
  /**
   * A public address where the network can fetch the file itself, without any redirect.
   * Instagram needs one for every file; Facebook and TikTok use it for a video, instead of an
   * upload; the others ignore it. TikTok also wants its domain verified in the app's portal.
   */
  url?: string;
  /** What the image shows, for people who cannot see it. Sent where the network has a field for it. */
  alt?: string;
};

export type PostInput = {
  /** Plain text exactly as the author typed it: each client escapes it for its network. */
  text: string;
  media?: MediaInput[];
};

export type Published = {
  /** Identifier of the post on the network. */
  id: string;
  /** Public address of the post, when the network gives a way to build it. */
  url: string | null;
  /**
   * Things asked with the post that could not be done although the post itself is out
   * (pinning refused, for example). Never a reason to publish again.
   */
  warnings: string[];
};

/** What a network accepts, so that an editor can count and warn before publishing. */
export type Limits = {
  textMaxLength: number;
  /** Text limit once a media is attached, when the network has a shorter one. */
  captionMaxLength: number;
  mediaMaxCount: number;
  imageMaxBytes: number;
  /** 0 when the client cannot send videos yet. */
  videoMaxBytes: number;
  /** Image formats accepted ("image/jpeg"…); every format when left out. */
  imageTypes?: string[];
  /** True when a post cannot be text alone. */
  mediaRequired?: boolean;
  /** True when a post is one video and nothing else (YouTube, TikTok). */
  videoOnly?: boolean;
  /** Longest video the network takes, in seconds, when it says so. */
  videoMaxSeconds?: number;
  /** True when a video cannot share a post with other media (Facebook, LinkedIn). */
  videoAlone?: boolean;
};

export type PostIssue = {
  code:
    | "text_empty"
    | "text_too_long"
    | "media_too_many"
    | "media_too_heavy"
    | "media_mixed"
    | "media_required"
    | "video_required"
    | "image_type_unsupported"
    | "video_unsupported";
  limit?: number;
};

/** Problems that would make a network refuse this post; an empty list means it can go. */
export function validatePost(limits: Limits, post: PostInput): PostIssue[] {
  const media = post.media ?? [];
  const length = [...post.text.trim()].length;
  const issues: PostIssue[] = [];
  if (limits.videoOnly && (media.length !== 1 || media[0]?.type !== "video")) {
    issues.push({ code: "video_required" });
  }
  // A media can go alone; a post with neither text nor media cannot.
  if (length === 0 && media.length === 0) issues.push({ code: "text_empty" });
  else if (limits.mediaRequired && media.length === 0 && !limits.videoOnly) {
    issues.push({ code: "media_required" });
  }
  const textLimit = media.length > 0 ? limits.captionMaxLength : limits.textMaxLength;
  if (length > textLimit) issues.push({ code: "text_too_long", limit: textLimit });
  if (media.length > limits.mediaMaxCount) {
    issues.push({ code: "media_too_many", limit: limits.mediaMaxCount });
  }
  if (limits.videoAlone && media.length > 1 && media.some((item) => item.type === "video")) {
    issues.push({ code: "media_mixed" });
  }
  for (const item of media) {
    if (item.type === "video" && limits.videoMaxBytes === 0) {
      issues.push({ code: "video_unsupported" });
    } else if (item.type === "image" && limits.videoOnly) {
      // Already reported as "video_required".
    } else if (
      item.type === "image" &&
      limits.imageTypes &&
      !limits.imageTypes.includes(item.mime)
    ) {
      issues.push({ code: "image_type_unsupported" });
    } else {
      const limit = item.type === "video" ? limits.videoMaxBytes : limits.imageMaxBytes;
      if (item.bytes.byteLength > limit) issues.push({ code: "media_too_heavy", limit });
    }
  }
  return issues;
}
