/*
 * TikTok, written from the official documentation read on 2026-12-07, the direct post, the media
 * transfer and the sharing guidelines again on 2026-12-23, the revocation on 2026-12-24
 * (https://developers.tiktok.com/doc and /docs/en):
 * - login-kit-web, oauth-user-access-token-management, oauth-revoke-a-user-access-token,
 *   oauth-error-handling (OAuth v2);
 * - tiktok-api-v2-get-user-info, tiktok-api-scopes;
 * - content-posting-api-reference-query-creator-info, …-direct-post, …-get-video-status;
 * - content-posting-api-media-transfer-guide (PULL_FROM_URL, or FILE_UPLOAD in chunks),
 *   …-reference-cancel-url-pull;
 * - content-sharing-guidelines (what an app must show before posting), tiktok-api-v2-error-handling.
 * Scope today: one video posted directly on a creator's profile. Photos and drafts sent to the
 * creator's inbox are not written. Until TikTok has audited the app, it only posts on private
 * accounts, visible to the creator alone ("SELF_ONLY").
 */
import { SdkError, type SdkErrorCode } from "./errors.ts";
import { asRecord, asString, send, type HttpResponse, type SendOptions } from "./http.ts";
import {
  validatePost,
  type Account,
  type ClientOptions,
  type Limits,
  type PostInput,
  type Published,
  type Tokens,
} from "./types.ts";

export type TikTokOptions = ClientOptions & {
  clientKey: string;
  clientSecret: string;
  /** Override the hosts (tests and local sandboxes only). */
  authBaseUrl?: string;
  apiBaseUrl?: string;
  /**
   * TikTok processes a video after the upload: how often its status is read, and for how long
   * (defaults: every 5 seconds, 3 minutes). No interval is documented, only 30 reads a minute.
   */
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
};

/** Identity of the account, and posting directly on its profile. */
export const TIKTOK_SCOPES = ["user.info.basic", "video.publish"] as const;

const MB = 1024 * 1024;

export const TIKTOK_LIMITS: Limits = {
  // post_info.title is the caption: "The maximum length is 2200 in UTF-16 runes".
  textMaxLength: 2200,
  captionMaxLength: 2200,
  mediaMaxCount: 1,
  imageMaxBytes: 0,
  // Media transfer guide: 4 GB and 10 minutes at most; each creator has a shorter limit of
  // their own (`maxVideoSeconds` of `getCreator`).
  videoMaxBytes: 4 * 1024 * MB,
  videoMaxSeconds: 600,
  mediaRequired: true,
  videoOnly: true,
};

/** What TikTok allows on a creator's account right now; read it before showing the post form. */
export type TikTokCreator = {
  nickname: string;
  username: string | null;
  /** Valid two hours. */
  avatarUrl: string | null;
  /** The only values `privacyLevel` may take for this creator. */
  privacyLevels: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxVideoSeconds: number;
};

/**
 * How a video is cut for the upload: chunks of 5 to 64 MB, the last one taking what is left
 * (up to 128 MB); a video of 64 MB or less goes in one piece.
 */
export function tiktokChunks(size: number): { chunkSize: number; count: number } {
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  const chunkSize = 10 * MB;
  return { chunkSize, count: Math.floor(size / chunkSize) };
}

/** Error codes of the API, and reasons a video failed after the upload, in the SDK's terms. */
const CODES: Record<string, SdkErrorCode> = {
  access_token_invalid: "auth_expired",
  auth_removed: "auth_expired",
  scope_not_authorized: "permission_denied",
  scope_permission_missed: "permission_denied",
  spam_risk_user_banned_from_posting: "permission_denied",
  // The app is not audited yet and the account is public: only private accounts may post.
  unaudited_client_can_only_post_to_private_accounts: "permission_denied",
  rate_limit_exceeded: "rate_limited",
  spam_risk_too_many_posts: "rate_limited",
  reached_active_user_cap: "rate_limited",
  url_ownership_unverified: "configuration",
  // The file could not be fetched, or the fetching was cancelled: nothing is posted.
  video_pull_failed: "unavailable",
  publish_cancelled: "unavailable",
  internal_error: "unavailable",
  internal: "unavailable",
};

export function createTikTok(options: TikTokOptions) {
  const authBase = options.authBaseUrl ?? "https://www.tiktok.com";
  const apiBase = options.apiBaseUrl ?? "https://open.tiktokapis.com";

  function failWith(code: string, status?: number, message?: string): never {
    const kind = CODES[code] ?? (status && status >= 500 ? "unavailable" : "invalid_request");
    throw new SdkError("tiktok", kind, {
      ...(status ? { status } : {}),
      detail: message ? `${code}: ${message}` : code,
    });
  }

  /** `data` of an answer, or a typed error: some refusals come with HTTP 200. */
  function dataOf(response: HttpResponse): Record<string, unknown> {
    const body = asRecord(response.body);
    const error = asRecord(body.error);
    const code = asString(error.code) ?? (response.status < 300 ? "ok" : "unknown");
    if (code !== "ok") failWith(code, response.status, asString(error.message) ?? undefined);
    return asRecord(body.data);
  }

  const call = (accessToken: string, path: string, body: unknown, more: SendOptions = {}) =>
    send("tiktok", { ...options, ...more }, `${apiBase}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify(body),
    });

  const oauth = (path: string, parameters: Record<string, string>) =>
    send("tiktok", options, `${apiBase}/v2/oauth/${path}/`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...parameters,
        client_key: options.clientKey,
        client_secret: options.clientSecret,
      }),
    });

  /** A refusal of the OAuth endpoints, which have an error format of their own. */
  function refuseToken(response: HttpResponse): never {
    const body = asRecord(response.body);
    const error = asString(body.error);
    const detail = asString(body.error_description) ?? error ?? "token refused";
    if (error === "invalid_client" || error === "unauthorized_client") {
      throw new SdkError("tiktok", "configuration", { status: response.status, detail });
    }
    if (error === "server_error" || error === "temporarily_unavailable" || !error) {
      throw new SdkError("tiktok", "unavailable", { status: response.status, detail });
    }
    // A code or a token that is invalid, expired or revoked: the creator agrees again.
    throw new SdkError("tiktok", "auth_expired", { status: response.status, detail });
  }

  async function requestToken(parameters: Record<string, string>): Promise<Tokens> {
    const response = await oauth("token", parameters);
    const body = asRecord(response.body);
    const accessToken = asString(body.access_token);
    // The status of a refusal is not documented: the `error` key is what tells.
    if (asString(body.error) || !accessToken) refuseToken(response);
    const now = Date.now();
    const seconds = (value: unknown) => (typeof value === "number" ? value : 0);
    const refreshToken = asString(body.refresh_token);
    return {
      accessToken,
      // The text says 2 hours and 180 days, the examples 24 hours and 365 days: trust the answer.
      expiresAt: new Date(now + seconds(body.expires_in) * 1000),
      refreshToken,
      refreshExpiresAt:
        refreshToken && seconds(body.refresh_expires_in)
          ? new Date(now + seconds(body.refresh_expires_in) * 1000)
          : null,
      scopes: (asString(body.scope) ?? "").split(/[\s,]+/).filter(Boolean),
    };
  }

  async function getCreator(accessToken: string): Promise<TikTokCreator> {
    const data = dataOf(await call(accessToken, "/v2/post/publish/creator_info/query/", {}));
    return {
      nickname: asString(data.creator_nickname) ?? "TikTok",
      username: asString(data.creator_username),
      avatarUrl: asString(data.creator_avatar_url),
      privacyLevels: Array.isArray(data.privacy_level_options)
        ? data.privacy_level_options.filter((item): item is string => typeof item === "string")
        : [],
      commentDisabled: data.comment_disabled === true,
      duetDisabled: data.duet_disabled === true,
      stitchDisabled: data.stitch_disabled === true,
      maxVideoSeconds:
        typeof data.max_video_post_duration_sec === "number"
          ? data.max_video_post_duration_sec
          : (TIKTOK_LIMITS.videoMaxSeconds ?? 600),
    };
  }

  return {
    id: "tiktok" as const,
    limits: TIKTOK_LIMITS,

    /**
     * Where to send the creator to give their agreement. `redirectUri` must be registered in the
     * TikTok app, in HTTPS, without query string. `state` is random, kept on the server and
     * compared on the way back.
     */
    authorizationUrl(input: { redirectUri: string; state: string }): string {
      const url = new URL(`${authBase}/v2/auth/authorize/`);
      url.search = new URLSearchParams({
        client_key: options.clientKey,
        response_type: "code",
        scope: TIKTOK_SCOPES.join(","),
        redirect_uri: input.redirectUri,
        state: input.state,
      }).toString();
      return url.toString();
    },

    exchangeCode(input: { code: string; redirectUri: string }): Promise<Tokens> {
      return requestToken({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
      });
    },

    /**
     * New tokens from a refresh token. "A refresh request will return a different
     * refresh_token": store the new one, the old one stops working.
     */
    refresh(refreshToken: string): Promise<Tokens> {
      return requestToken({ grant_type: "refresh_token", refresh_token: refreshToken });
    },

    /**
     * Withdraws the creator's agreement, all of it: the app leaves the connected apps of their
     * account. TikTok wants an access token that still works, not a refresh token: `refresh` first.
     */
    async revoke(accessToken: string): Promise<void> {
      const response = await oauth("revoke", { token: accessToken });
      // Accepted, the answer is empty; refused, the `error` key tells it, whatever the status.
      if (response.status >= 300 || asString(asRecord(response.body).error)) refuseToken(response);
    },

    /** The creator behind an access token. The handle comes from the creator info. */
    async getAccount(accessToken: string): Promise<Account> {
      const response = await send(
        "tiktok",
        options,
        `${apiBase}/v2/user/info/?fields=open_id,avatar_url,display_name`,
        { headers: { authorization: `Bearer ${accessToken}` } },
      );
      const user = asRecord(dataOf(response).user);
      const id = asString(user.open_id);
      if (!id) throw new SdkError("tiktok", "unavailable", { detail: "user info without open_id" });
      // `username` needs another scope on this endpoint; the creator info gives it with ours.
      const creator = await getCreator(accessToken).catch(() => null);
      return {
        network: "tiktok",
        id,
        kind: "profile",
        name: asString(user.display_name) ?? creator?.nickname ?? "TikTok",
        handle: creator?.username ?? null,
        avatarUrl: asString(user.avatar_url) ?? creator?.avatarUrl ?? null,
      };
    },

    getCreator,

    /**
     * Posts one video on the creator's profile, then waits for TikTok to process it. The text
     * is the caption. A video that has a `url` is fetched there by TikTok, as its guidelines ask
     * for a file kept on a server; the others are uploaded (a file on the person's device).
     * When TikTok is still processing an uploaded video after the wait, the post is returned with
     * the warning "processing": it is out of our hands, never a reason to post again. A video it
     * was to fetch is cancelled instead, and the error says whether the post may go again.
     */
    async publish(input: {
      accessToken: string;
      accountId: string;
      /** The creator's handle, to build the address of the video. */
      handle?: string | null;
      post: PostInput;
      /** One of the creator's `privacyLevels`, chosen by the person for this video. */
      privacyLevel: string;
      allowComment?: boolean;
      allowDuet?: boolean;
      allowStitch?: boolean;
      /** The video promotes the creator's own business ("Your brand"). */
      ownBrand?: boolean;
      /** The video is a paid partnership for someone else ("Branded content"). */
      brandedContent?: boolean;
      /** Labels the video "Creator labeled as AI-generated" (`is_aigc`). */
      madeWithAi?: boolean;
      /**
       * The frame of the video used as its cover, in whole milliseconds from the start. TikTok
       * takes the first frame when it is absent or invalid.
       */
      coverTimestampMs?: number;
    }): Promise<Published> {
      const issue = validatePost(TIKTOK_LIMITS, input.post)[0];
      if (issue) throw new SdkError("tiktok", "invalid_request", { detail: issue.code });
      // "Branded content visibility cannot be set to private" (content sharing guidelines).
      if (!input.privacyLevel || (input.brandedContent && input.privacyLevel === "SELF_ONLY")) {
        throw new SdkError("tiktok", "invalid_request", { detail: "privacy_level" });
      }
      const video = input.post.media?.[0];
      if (!video) throw new SdkError("tiktok", "invalid_request", { detail: "video_required" });
      const size = video.bytes.byteLength;
      const { chunkSize, count } = tiktokChunks(size);

      const request = {
        post_info: {
          title: input.post.text.trim(),
          privacy_level: input.privacyLevel,
          disable_comment: input.allowComment !== true,
          disable_duet: input.allowDuet !== true,
          disable_stitch: input.allowStitch !== true,
          brand_content_toggle: input.brandedContent === true,
          brand_organic_toggle: input.ownBrand === true,
          is_aigc: input.madeWithAi === true,
          // Undefined is left out of the JSON: nothing is sent when nothing was chosen.
          video_cover_timestamp_ms: input.coverTimestampMs,
        },
        source_info: video.url
          ? { source: "PULL_FROM_URL", video_url: video.url }
          : {
              source: "FILE_UPLOAD",
              video_size: size,
              chunk_size: chunkSize,
              total_chunk_count: count,
            },
      };
      // Given an address, TikTok starts at once; otherwise it waits for the last chunk.
      const publishes = Boolean(video.url);
      const started = dataOf(
        await call(input.accessToken, "/v2/post/publish/video/init/", request, { publishes }),
      );
      const publishId = asString(started.publish_id);
      const uploadUrl = asString(started.upload_url);
      if (!publishId || (!video.url && !uploadUrl)) {
        const code = publishes ? "interrupted" : "unavailable";
        throw new SdkError("tiktok", code, { detail: "init without upload_url" });
      }

      // Chunks go one after the other; a chunk can be large, so it gets more time than a call.
      const timeoutMs = Math.max(options.timeoutMs ?? 0, 10 * 60_000);
      for (let index = 0; uploadUrl && index < count; index++) {
        const first = index * chunkSize;
        const last = index === count - 1 ? size - 1 : first + chunkSize - 1;
        const upload = { ...options, timeoutMs, publishes: index === count - 1 };
        const sent = await send("tiktok", upload, uploadUrl, {
          method: "PUT",
          headers: {
            "content-type": video.mime,
            "content-length": String(last - first + 1),
            "content-range": `bytes ${first}-${last}/${size}`,
          },
          body: video.bytes.subarray(first, last + 1) as BodyInit,
        });
        // 206: chunk taken, more expected; 201: everything received.
        if (sent.status !== 201 && sent.status !== 206) {
          // 403: the upload address expired; 5xx: "retry". Both are worth another run.
          const retry = sent.status === 403 || sent.status >= 500;
          throw new SdkError("tiktok", retry ? "unavailable" : "invalid_request", {
            status: sent.status,
            detail: "upload refused",
          });
        }
      }

      const interval = options.pollIntervalMs ?? 5000;
      const timeout = options.pollTimeoutMs ?? 3 * 60_000;
      let deadline = Date.now() + timeout;
      let cancelled = false;
      const task = { publish_id: publishId };
      for (;;) {
        // TikTok has the post from here: a status that cannot be read says nothing about it, and
        // must never be a reason to post again.
        const status = await call(input.accessToken, "/v2/post/publish/status/fetch/", task)
          .then(dataOf)
          .catch((): Record<string, unknown> => ({}));
        if (status.status === "FAILED") failWith(asString(status.fail_reason) ?? "failed");
        if (status.status === "PUBLISH_COMPLETE") {
          // Spelled this way by TikTok; empty while the video is private or under review.
          const ids = status.publicaly_available_post_id;
          const postId = Array.isArray(ids) && ids.length > 0 ? String(ids[0]) : null;
          return {
            id: postId ?? publishId,
            url:
              postId && input.handle
                ? `https://www.tiktok.com/@${input.handle}/video/${postId}`
                : null,
            warnings: [],
          };
        }
        if (Date.now() >= deadline) {
          if (uploadUrl) return { id: publishId, url: null, warnings: ["processing"] };
          if (cancelled) throw new SdkError("tiktok", "interrupted", { detail: "no final status" });
          // TikTok may try for an hour to fetch a file it cannot reach. Told to stop, it says
          // for sure whether the post is out: "publish_cancelled", or published after all.
          cancelled = true;
          await call(input.accessToken, "/v2/post/publish/cancel/", task).catch(() => null);
          deadline = Date.now() + timeout;
        }
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
    },
  };
}

export type TikTok = ReturnType<typeof createTikTok>;
