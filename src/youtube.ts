/*
 * YouTube, written from the official documentation read on 2026-12-07, the revocation on
 * 2026-12-24 (https://developers.google.com):
 * - identity/protocols/oauth2/web-server (offline access, refresh tokens, token revocation);
 * - youtube/v3/docs/channels/list (`mine=true`), youtube/v3/docs/videos and videos/insert;
 * - youtube/v3/guides/using_resumable_upload_protocol;
 * - youtube/v3/docs/errors and core_errors, youtube/v3/determine_quota_cost;
 * - youtube/terms/developer-policies (the person chooses the privacy status and sees the channel;
 *   an app where they withdraw their agreement revokes the token right away).
 * Scope today: one video uploaded on the person's own channel. Thumbnails, playlists and
 * scheduled premieres are not written.
 */
import { SdkError, type SdkErrorCode } from "./errors.ts";
import { asRecord, asString, send, type HttpResponse } from "./http.ts";
import {
  validatePost,
  type Account,
  type ClientOptions,
  type Limits,
  type PostInput,
  type Published,
  type Tokens,
} from "./types.ts";

export type YouTubeOptions = ClientOptions & {
  clientId: string;
  clientSecret: string;
  /** Override the hosts (tests and local sandboxes only). */
  authBaseUrl?: string;
  tokenBaseUrl?: string;
  apiBaseUrl?: string;
};

/**
 * Uploading videos, and reading the person's own channel: `channels.list` does not accept
 * `youtube.upload` alone.
 */
export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
] as const;

/** "maximum length of 100 characters" (videos resource, snippet.title). */
export const YOUTUBE_TITLE_MAX = 100;

export const YOUTUBE_LIMITS: Limits = {
  // The post's text is the description: "maximum length of 5,000 characters".
  textMaxLength: 5000,
  captionMaxLength: 5000,
  mediaMaxCount: 1,
  imageMaxBytes: 0,
  // videos.insert: 256 GB. Accounts that are not verified by YouTube stop at 15 minutes.
  videoMaxBytes: 256 * 1024 * 1024 * 1024,
  videoMaxSeconds: 12 * 3600,
  mediaRequired: true,
  videoOnly: true,
};

export type YouTubePrivacy = "private" | "unlisted" | "public";

/** A title or a description YouTube would refuse: both take any character "except < and >". */
export function youtubeTextIssue(input: {
  title: string;
  description: string;
}): "title_empty" | "title_too_long" | "angle_brackets" | null {
  const title = input.title.trim();
  if (!title) return "title_empty";
  if ([...title].length > YOUTUBE_TITLE_MAX) return "title_too_long";
  return /[<>]/.test(title + input.description) ? "angle_brackets" : null;
}

/** `reason` of YouTube's error object, in the SDK's terms (docs/errors). */
const REASONS: Record<string, SdkErrorCode> = {
  authError: "auth_expired",
  expired: "auth_expired",
  required: "auth_expired",
  // "The user has an unlinked Google Account": no YouTube channel behind it.
  youtubeSignupRequired: "not_found",
  forbidden: "permission_denied",
  insufficientPermissions: "permission_denied",
  quotaExceeded: "rate_limited",
  rateLimitExceeded: "rate_limited",
  // The channel's own daily upload limit, separate from the app's quota.
  uploadLimitExceeded: "rate_limited",
  backendError: "unavailable",
};

export function createYouTube(options: YouTubeOptions) {
  const authBase = options.authBaseUrl ?? "https://accounts.google.com";
  const tokenBase = options.tokenBaseUrl ?? "https://oauth2.googleapis.com";
  const apiBase = options.apiBaseUrl ?? "https://www.googleapis.com";

  function fail(response: HttpResponse): never {
    const error = asRecord(asRecord(response.body).error);
    const first = Array.isArray(error.errors) ? asRecord(error.errors[0]) : {};
    const reason = asString(first.reason);
    const message = asString(error.message) ?? asString(first.message);
    let kind = reason ? REASONS[reason] : undefined;
    if (!kind) {
      if (response.status === 401) kind = "auth_expired";
      else if (response.status === 403) kind = "permission_denied";
      else if (response.status === 404) kind = "not_found";
      else if (response.status === 429) kind = "rate_limited";
      else kind = response.status >= 500 ? "unavailable" : "invalid_request";
    }
    const detail = [reason, message].filter(Boolean).join(": ");
    throw new SdkError("youtube", kind, {
      status: response.status,
      ...(detail ? { detail } : {}),
    });
  }

  /** A refusal of Google's OAuth server, which has an error format of its own. */
  function refuseToken(response: HttpResponse): never {
    const body = asRecord(response.body);
    const error = asString(body.error);
    const detail = asString(body.error_description) ?? error ?? "token refused";
    if (error === "invalid_client" || error === "unauthorized_client") {
      throw new SdkError("youtube", "configuration", { status: response.status, detail });
    }
    if (response.status >= 500) {
      throw new SdkError("youtube", "unavailable", { status: response.status, detail });
    }
    // invalid_grant, invalid_token: the code or the token expired or was revoked: agree again.
    throw new SdkError("youtube", "auth_expired", { status: response.status, detail });
  }

  async function requestToken(parameters: Record<string, string>): Promise<Tokens> {
    const response = await send("youtube", options, `${tokenBase}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        ...parameters,
        client_id: options.clientId,
        client_secret: options.clientSecret,
      }),
    });
    const body = asRecord(response.body);
    const accessToken = asString(body.access_token);
    if (response.status !== 200 || !accessToken) refuseToken(response);
    const now = Date.now();
    const seconds = (value: unknown) => (typeof value === "number" ? value : 0);
    const refreshToken = asString(body.refresh_token);
    // Only sent when the agreement has an end: 7 days while the Google app is in "Testing".
    const refreshLifetime = seconds(body.refresh_token_expires_in);
    return {
      accessToken,
      expiresAt: new Date(now + seconds(body.expires_in) * 1000),
      refreshToken,
      refreshExpiresAt: refreshLifetime ? new Date(now + refreshLifetime * 1000) : null,
      scopes: (asString(body.scope) ?? "").split(/\s+/).filter(Boolean),
    };
  }

  return {
    id: "youtube" as const,
    limits: YOUTUBE_LIMITS,

    /**
     * Where to send the person to give their agreement. `access_type=offline` asks for a
     * refresh token, and `prompt=consent` makes Google send one again on a reconnection
     * ("only returned on the first authorization" otherwise).
     */
    authorizationUrl(input: { redirectUri: string; state: string }): string {
      const url = new URL(`${authBase}/o/oauth2/v2/auth`);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: options.clientId,
        redirect_uri: input.redirectUri,
        state: input.state,
        scope: YOUTUBE_SCOPES.join(" "),
        access_type: "offline",
        prompt: "consent",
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
     * A new access token (they last about an hour). The answer carries no refresh token:
     * `Tokens.refreshToken` is null and the one already stored stays valid.
     */
    refresh(refreshToken: string): Promise<Tokens> {
      return requestToken({ grant_type: "refresh_token", refresh_token: refreshToken });
    },

    /**
     * Withdraws the person's agreement, with an access or a refresh token. Google ends all of it,
     * not one token: everything this person allowed to the app's Google Cloud project stops
     * working. Call it once nothing else uses the account.
     */
    async revoke(token: string): Promise<void> {
      const response = await send("youtube", options, `${tokenBase}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }),
      });
      if (response.status !== 200) refuseToken(response);
    },

    /** The person's own channel. `not_found` when the Google account has no channel. */
    async getAccount(accessToken: string): Promise<Account> {
      const response = await send(
        "youtube",
        options,
        `${apiBase}/youtube/v3/channels?part=snippet&mine=true`,
        { headers: { authorization: `Bearer ${accessToken}` } },
      );
      if (response.status !== 200) fail(response);
      const items = asRecord(response.body).items;
      const channel = Array.isArray(items) ? asRecord(items[0]) : {};
      const id = asString(channel.id);
      if (!id) throw new SdkError("youtube", "not_found", { detail: "no channel" });
      const snippet = asRecord(channel.snippet);
      const thumbnails = asRecord(snippet.thumbnails);
      return {
        network: "youtube",
        id,
        kind: "channel",
        name: asString(snippet.title) ?? "YouTube",
        // "@handle or legacy custom URL".
        handle: asString(snippet.customUrl)?.replace(/^@/, "") ?? null,
        avatarUrl:
          asString(asRecord(thumbnails.medium).url) ?? asString(asRecord(thumbnails.default).url),
      };
    },

    /**
     * Uploads one video on the channel of the access token. The post's text is the
     * description, sent as typed. YouTube processes the video after the upload: its address
     * works at once, the picture a little later.
     */
    async publish(input: {
      accessToken: string;
      post: PostInput;
      title: string;
      /** Chosen by the person; "private" when left out. */
      privacy?: YouTubePrivacy;
      /** YouTube asks it for every video (`selfDeclaredMadeForKids`). */
      madeForKids?: boolean;
    }): Promise<Published> {
      const issue = validatePost(YOUTUBE_LIMITS, input.post)[0];
      if (issue) throw new SdkError("youtube", "invalid_request", { detail: issue.code });
      const description = input.post.text.trim();
      const textIssue = youtubeTextIssue({ title: input.title, description });
      if (textIssue) throw new SdkError("youtube", "invalid_request", { detail: textIssue });
      const video = input.post.media?.[0];
      if (!video) throw new SdkError("youtube", "invalid_request", { detail: "video_required" });
      const size = video.bytes.byteLength;

      const started = await send(
        "youtube",
        options,
        `${apiBase}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${input.accessToken}`,
            "content-type": "application/json; charset=UTF-8",
            "x-upload-content-length": String(size),
            "x-upload-content-type": video.mime,
          },
          body: JSON.stringify({
            snippet: { title: input.title.trim(), description },
            status: {
              privacyStatus: input.privacy ?? "private",
              selfDeclaredMadeForKids: input.madeForKids === true,
            },
          }),
        },
      );
      const session = started.headers.get("location");
      if (started.status !== 200 || !session) fail(started);

      // shortcut: the video goes in one request, upgrade to chunks with resume (308) when
      // videos larger than a few hundred megabytes are accepted. Without a clear answer the
      // person looks on YouTube; ask the session ("Content-Range: bytes */<size>") once that
      // happens often.
      const uploaded = await send(
        "youtube",
        {
          ...options,
          timeoutMs: Math.max(options.timeoutMs ?? 0, 30 * 60_000),
          publishes: true,
        },
        session,
        {
          method: "PUT",
          headers: { "content-type": video.mime, "content-length": String(size) },
          body: video.bytes as BodyInit,
        },
      );
      if (uploaded.status !== 200 && uploaded.status !== 201) {
        // 308: YouTube kept only a part; 404: the session expired. Both start again from zero.
        if (uploaded.status === 308 || uploaded.status === 404) {
          throw new SdkError("youtube", "unavailable", {
            status: uploaded.status,
            detail: "upload incomplete",
          });
        }
        fail(uploaded);
      }
      const id = asString(asRecord(uploaded.body).id);
      if (!id) throw new SdkError("youtube", "interrupted", { detail: "video without id" });
      return { id, url: `https://www.youtube.com/watch?v=${id}`, warnings: [] };
    },
  };
}

export type YouTube = ReturnType<typeof createYouTube>;
