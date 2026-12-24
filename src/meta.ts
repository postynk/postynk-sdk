/*
 * Facebook Pages and Instagram professional accounts, both reached through Facebook Login
 * (Graph API, graph.facebook.com). Written from Meta's documentation, version v27.0:
 * - facebook-login/guides/advanced/manual-flow and …/access-tokens/get-long-lived
 * - pages-api/posts, graph-api/reference/page/photos, graph-api/reference/page/videos
 * - instagram-platform/instagram-api-with-facebook-login/get-started
 * - instagram-platform/content-publishing, …/reference/ig-user/media and …/media_publish
 * - graph-api/guides/error-handling, instagram-platform/…/reference/error-codes
 */
import { SdkError, type NetworkId, type SdkErrorCode } from "./errors.ts";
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

export type MetaOptions = ClientOptions & {
  appId: string;
  appSecret: string;
  /** Graph API version; raise it when a newer one has been read and tested. */
  version?: string;
  /** Override the hosts (tests and local sandboxes only). */
  authBaseUrl?: string;
  apiBaseUrl?: string;
  /**
   * How often and how long an Instagram container is read until it is ready (defaults: every
   * 2 seconds, 1 minute for images and 5 minutes, the guide's own limit, when it holds a video).
   */
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
};

export const META_VERSION = "v27.0";

/** Listing a person's Pages and publishing on them (photos reference, "Permissions"). */
export const FACEBOOK_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_manage_posts",
  // Commenting as the Page (the "first comment"): object/comments reference.
  "pages_manage_engagement",
  // Pages held in a business portfolio are only listed to an app with this permission
  // (business-management-apis reference); without it /me/accounts leaves them out.
  "business_management",
] as const;
/** Publishing on the Instagram account linked to a Page (content-publishing, "Permissions"). */
export const INSTAGRAM_SCOPES = [
  "pages_show_list",
  "pages_read_engagement",
  "instagram_basic",
  "instagram_content_publish",
  // Commenting on the account's own media (the "first comment"): ig-media/comments reference.
  "instagram_manage_comments",
  // Pages held in a business portfolio are only listed to an app with this permission
  // (business-management-apis reference); without it /me/accounts leaves them out.
  "business_management",
] as const;

export const FACEBOOK_LIMITS: Limits = {
  // The API documentation gives no figure; 63 206 is the limit of Facebook's own composer.
  textMaxLength: 63_206,
  captionMaxLength: 63_206,
  // No maximum is documented for `attached_media`; 10 keeps a post readable.
  mediaMaxCount: 10,
  // Photos reference: "4 MB" maximum.
  imageMaxBytes: 4 * 1024 * 1024,
  imageTypes: ["image/jpeg", "image/png", "image/gif", "image/bmp", "image/tiff"],
  // One request, without an upload session: enough for the files Postynk accepts.
  videoMaxBytes: 1024 * 1024 * 1024,
  // A Page video is a post of its own: it cannot be attached next to photos.
  videoAlone: true,
};

export const INSTAGRAM_LIMITS: Limits = {
  // "Maximum 2200 characters, 30 hashtags, and 20 @ tags" (ig-user/media, caption).
  textMaxLength: 2200,
  captionMaxLength: 2200,
  // The guide says 20 per carousel, the error table 10: the lower one is safe.
  mediaMaxCount: 10,
  // "8 MB maximum", "JPEG is the only image format supported".
  imageMaxBytes: 8 * 1024 * 1024,
  imageTypes: ["image/jpeg"],
  // Reels: "300MB maximum" in the reel specifications of ig-user/media.
  videoMaxBytes: 300 * 1024 * 1024,
  // Instagram has no text-only post.
  mediaRequired: true,
};

/** A Page, or the Instagram account linked to one, with the token that publishes on it. */
export type MetaAccount = Account & {
  /** The Page access token: it does not expire while the person keeps their role on the Page. */
  accessToken: string;
};

export function createMeta(options: MetaOptions) {
  const version = options.version ?? META_VERSION;
  const authBase = options.authBaseUrl ?? "https://www.facebook.com";
  const api = `${options.apiBaseUrl ?? "https://graph.facebook.com"}/${version}`;
  /** A video is sent or fetched, then processed: far longer than an ordinary call. */
  const VIDEO_TIMEOUT_MS = 30 * 60_000;

  /** Turns Meta's error object into a typed error ("Handling errors", and Instagram's table). */
  function fail(network: NetworkId, response: HttpResponse, publishes = false): never {
    const error = asRecord(asRecord(response.body).error);
    const code = typeof error.code === "number" ? error.code : 0;
    const subcode = typeof error.error_subcode === "number" ? error.error_subcode : 0;
    const detail = asString(error.message) ?? undefined;
    let kind: SdkErrorCode = response.status >= 500 ? "unavailable" : "invalid_request";
    // 190: the access token expired or was invalidated; 102: the session is no longer valid.
    if (code === 190 || code === 102) kind = "auth_expired";
    // 10 and 200-299: a permission is missing or was removed; 2207050: the account is restricted.
    else if (code === 10 || (code >= 200 && code <= 299) || subcode === 2207050) {
      kind = "permission_denied";
    }
    // 4, 17, 341, 80001: too many calls; 2207042: Instagram's daily publishing limit.
    else if ([4, 17, 341, 80001].includes(code) || subcode === 2207042) kind = "rate_limited";
    // 9007: the media is not ready yet, so nothing was published.
    else if (code === 9007) kind = "unavailable";
    // 1, 2, is_transient: a failure on Meta's side. Posts were seen to go out in spite of it.
    else if (code === 1 || code === 2 || error.is_transient === true) {
      kind = publishes ? "interrupted" : "unavailable";
    }
    throw new SdkError(network, kind, { status: response.status, ...(detail ? { detail } : {}) });
  }

  async function get(network: NetworkId, path: string, parameters: Record<string, string>) {
    const response = await send(
      network,
      options,
      `${api}${path}?${new URLSearchParams(parameters)}`,
    );
    if (response.status !== 200) fail(network, response);
    return asRecord(response.body);
  }

  async function post(
    network: NetworkId,
    path: string,
    body: URLSearchParams | FormData,
    more: SendOptions = {},
  ) {
    const response = await send(network, { ...options, ...more }, `${api}${path}`, {
      method: "POST",
      body,
    });
    if (response.status !== 200) fail(network, response, more.publishes);
    return asRecord(response.body);
  }

  async function requestToken(parameters: Record<string, string>) {
    const query = new URLSearchParams({
      client_id: options.appId,
      client_secret: options.appSecret,
      ...parameters,
    });
    const response = await send("facebook", options, `${api}/oauth/access_token?${query}`);
    const body = asRecord(response.body);
    const accessToken = asString(body.access_token);
    if (response.status !== 200 || !accessToken) {
      const error = asRecord(body.error);
      // 101: the app ID or secret is wrong. Anything else: the code expired or was already used.
      throw new SdkError("facebook", error.code === 101 ? "configuration" : "auth_expired", {
        status: response.status,
        detail: asString(error.message) ?? "token refused",
      });
    }
    return { accessToken, expiresIn: typeof body.expires_in === "number" ? body.expires_in : null };
  }

  return {
    /** Address of Facebook's agreement dialog. `state` comes back unchanged: check it. */
    authorizationUrl(input: { redirectUri: string; state: string; scopes: readonly string[] }) {
      const query = new URLSearchParams({
        client_id: options.appId,
        redirect_uri: input.redirectUri,
        state: input.state,
        response_type: "code",
        scope: input.scopes.join(","),
      });
      return `${authBase}/${version}/dialog/oauth?${query}`;
    },

    /**
     * Exchanges the code for a long-lived user token (about 60 days). It is only needed to list
     * the Pages: the Page tokens read with it are the ones to keep.
     */
    async exchangeCode(input: { code: string; redirectUri: string }): Promise<Tokens> {
      const short = await requestToken({ redirect_uri: input.redirectUri, code: input.code });
      const long = await requestToken({
        grant_type: "fb_exchange_token",
        fb_exchange_token: short.accessToken,
      });
      return {
        accessToken: long.accessToken,
        expiresAt: new Date(Date.now() + (long.expiresIn ?? 60 * 24 * 3600) * 1000),
        refreshToken: null,
        refreshExpiresAt: null,
        scopes: [],
      };
    },

    /**
     * The Pages the person can publish on and, for each, the Instagram professional account
     * linked to it when there is one. shortcut: the first 100 Pages only; follow `paging` when
     * someone manages more.
     */
    async listAccounts(userAccessToken: string): Promise<MetaAccount[]> {
      const pages = await get("facebook", "/me/accounts", {
        fields: "id,name,access_token,tasks,picture{url}",
        limit: "100",
        access_token: userAccessToken,
      });
      const accounts: MetaAccount[] = [];
      for (const item of Array.isArray(pages.data) ? pages.data : []) {
        const page = asRecord(item);
        const id = asString(page.id);
        const accessToken = asString(page.access_token);
        // "CREATE_CONTENT" is the task that allows publishing; older answers carry no tasks.
        const tasks = Array.isArray(page.tasks) ? page.tasks : ["CREATE_CONTENT"];
        if (!id || !accessToken || !tasks.includes("CREATE_CONTENT")) continue;
        accounts.push({
          network: "facebook",
          id,
          kind: "page",
          name: asString(page.name) ?? "Facebook",
          handle: null,
          avatarUrl: asString(asRecord(asRecord(page.picture).data).url),
          accessToken,
        });
        const linked = await get("instagram", `/${id}`, {
          fields: "instagram_business_account",
          access_token: userAccessToken,
        });
        const instagramId = asString(asRecord(linked.instagram_business_account).id);
        if (!instagramId) continue;
        const profile = await get("instagram", `/${instagramId}`, {
          fields: "id,username,name,profile_picture_url",
          access_token: accessToken,
        });
        const username = asString(profile.username);
        accounts.push({
          network: "instagram",
          id: instagramId,
          kind: "profile",
          name: asString(profile.name) ?? username ?? "Instagram",
          handle: username,
          avatarUrl: asString(profile.profile_picture_url),
          accessToken,
        });
      }
      return accounts;
    },

    /**
     * Publishes on a Page: text alone, one photo with the text, several photos (each is
     * uploaded unpublished, then attached to one post), one video with the text, or one photo
     * as a story.
     */
    async publishFacebook(input: {
      accessToken: string;
      accountId: string;
      post: PostInput;
      /** A link shown as a preview card under a post without photo (`link`). */
      link?: string;
      /** A story holds one photo or one video, and no text (`photo_stories`, `video_stories`). */
      format?: "post" | "story";
    }): Promise<Published> {
      const issue = validatePost(FACEBOOK_LIMITS, input.post)[0];
      if (issue) throw new SdkError("facebook", "invalid_request", { detail: issue.code });
      const text = input.post.text.trim();
      const media = input.post.media ?? [];
      const page = `/${input.accountId}`;
      const upload = async (item: (typeof media)[number], published: boolean) => {
        const form = new FormData();
        form.set("access_token", input.accessToken);
        form.set("source", new File([item.bytes as BlobPart], item.name, { type: item.mime }));
        if (item.alt?.trim()) form.set("alt_text_custom", item.alt.trim());
        if (published && text) form.set("caption", text);
        if (!published) form.set("published", "false");
        return post("facebook", `${page}/photos`, form, { publishes: published });
      };

      let id: string | null;
      const only = media[0];
      if (input.format === "story") {
        if (media.length !== 1 || !only) {
          throw new SdkError("facebook", "invalid_request", { detail: "story_one_media" });
        }
        if (only.type === "video") {
          // page-stories-api: the upload is opened, the file is sent (or its address given for
          // Facebook to fetch), then the story is published.
          const access = { access_token: input.accessToken };
          const started = await post(
            "facebook",
            `${page}/video_stories`,
            new URLSearchParams({ ...access, upload_phase: "start" }),
          );
          const videoId = asString(started.video_id);
          const uploadUrl = asString(started.upload_url);
          if (!videoId || !uploadUrl) {
            throw new SdkError("facebook", "unavailable", { detail: "story upload not opened" });
          }
          const uploaded = await send(
            "facebook",
            { ...options, timeoutMs: Math.max(options.timeoutMs ?? 0, VIDEO_TIMEOUT_MS) },
            uploadUrl,
            {
              method: "POST",
              headers: {
                authorization: `OAuth ${input.accessToken}`,
                ...(only.url
                  ? { file_url: only.url }
                  : { offset: "0", file_size: String(only.bytes.byteLength) }),
              },
              ...(only.url ? {} : { body: only.bytes as BodyInit }),
            },
          );
          if (uploaded.status !== 200) fail("facebook", uploaded);
          const finished = await post(
            "facebook",
            `${page}/video_stories`,
            new URLSearchParams({ ...access, video_id: videoId, upload_phase: "finish" }),
            { publishes: true },
          );
          id = asString(finished.post_id) ?? videoId;
          return { id, url: null, warnings: [] };
        }
        // The photo is uploaded unpublished, then published as a story.
        const photo = await upload(only, false);
        const story = await post(
          "facebook",
          `${page}/photo_stories`,
          new URLSearchParams({
            access_token: input.accessToken,
            photo_id: asString(photo.id) ?? "",
          }),
          { publishes: true },
        );
        id = asString(story.post_id);
        if (!id) throw new SdkError("facebook", "interrupted", { detail: "story without id" });
        return { id, url: null, warnings: [] };
      }
      if (only?.type === "video") {
        // page/videos: Facebook fetches `file_url` itself, or takes the file as `source`. The
        // video-api overview says the graph-video host is deprecated: this one takes the call.
        const form = new FormData();
        form.set("access_token", input.accessToken);
        if (text) form.set("description", text);
        if (only.url) form.set("file_url", only.url);
        else form.set("source", new File([only.bytes as BlobPart], only.name, { type: only.mime }));
        const sent = await post("facebook", `${page}/videos`, form, {
          timeoutMs: Math.max(options.timeoutMs ?? 0, VIDEO_TIMEOUT_MS),
          publishes: true,
        });
        id = asString(sent.id);
        if (!id) throw new SdkError("facebook", "interrupted", { detail: "video without id" });
        return {
          id,
          url: `https://www.facebook.com/${input.accountId}/videos/${id}`,
          warnings: [],
        };
      }
      if (media.length === 1 && only) {
        const photo = await upload(only, true);
        id = asString(photo.post_id) ?? asString(photo.id);
      } else {
        const body = new URLSearchParams({ access_token: input.accessToken });
        if (text) body.set("message", text);
        // A post shows its photos or a link preview, not both.
        if (media.length === 0 && input.link?.trim()) body.set("link", input.link.trim());
        let index = 0;
        for (const item of media) {
          const photo = await upload(item, false);
          body.set(`attached_media[${index++}]`, JSON.stringify({ media_fbid: photo.id }));
        }
        id = asString((await post("facebook", `${page}/feed`, body, { publishes: true })).id);
      }
      if (!id) throw new SdkError("facebook", "interrupted", { detail: "post without id" });
      // "The URL, or permalink, for a Page post is https://www.facebook.com/ + page_post_id".
      return { id, url: `https://www.facebook.com/${id}`, warnings: [] };
    },

    /**
     * Publishes on an Instagram professional account: one image, one video (a reel), a
     * carousel of images and videos, or one image or video as a story. Instagram fetches each
     * file itself, so every media needs a public `url`.
     */
    async publishInstagram(input: {
      accessToken: string;
      accountId: string;
      post: PostInput;
      /** A story holds one media and no text (`media_type=STORIES`). */
      format?: "post" | "story";
      /** Up to three accounts invited to co-sign the post (`collaborators`); not on a story. */
      collaborators?: string[];
      /** Shows Instagram's AI label on the post (`is_ai_generated`). */
      madeWithAi?: boolean;
      /** The name shown for a reel's own sound (`audio_name`); ignored for anything else. */
      audioName?: string;
    }): Promise<Published> {
      const issue = validatePost(INSTAGRAM_LIMITS, input.post)[0];
      if (issue) throw new SdkError("instagram", "invalid_request", { detail: issue.code });
      const media = input.post.media ?? [];
      if (media.some((item) => !item.url)) {
        throw new SdkError("instagram", "invalid_request", { detail: "media_url_required" });
      }
      const story = input.format === "story";
      if (story && media.length !== 1) {
        throw new SdkError("instagram", "invalid_request", { detail: "story_one_media" });
      }
      const text = story ? "" : input.post.text.trim();
      const names = story
        ? []
        : (input.collaborators ?? []).map((name) => name.trim().replace(/^@/, "")).filter(Boolean);
      if (names.length > 3) {
        throw new SdkError("instagram", "invalid_request", { detail: "too_many_collaborators" });
      }
      const extras: Record<string, string> = {
        ...(text ? { caption: text } : {}),
        ...(names.length > 0 ? { collaborators: JSON.stringify(names) } : {}),
        ...(story ? { media_type: "STORIES" } : {}),
        // "Not available for carousel children": it goes on the post itself.
        ...(input.madeWithAi ? { is_ai_generated: "true" } : {}),
      };
      const user = `/${input.accountId}`;
      const container = async (parameters: Record<string, string>) => {
        const created = await post(
          "instagram",
          `${user}/media`,
          new URLSearchParams({ ...parameters, access_token: input.accessToken }),
        );
        const id = asString(created.id);
        if (!id) throw new SdkError("instagram", "unavailable", { detail: "container without id" });
        await ready(id);
        return id;
      };
      /**
       * Waits until Instagram has fetched and prepared a container (ig-container, `status_code`).
       * Publishing one that is still "IN_PROGRESS" is refused with error 9007.
       */
      const ready = async (id: string) => {
        const deadline = Date.now() + (options.pollTimeoutMs ?? (hasVideo ? 300_000 : 60_000));
        for (;;) {
          const state = await get("instagram", `/${id}`, {
            fields: "status_code,status",
            access_token: input.accessToken,
          });
          const code = asString(state.status_code);
          if (code === "FINISHED" || code === "PUBLISHED") return;
          // Instagram could not use the media (format, ratio, address it cannot read): trying
          // again with the same media would fail the same way.
          if (code === "ERROR" || code === "EXPIRED") {
            throw new SdkError("instagram", "invalid_request", {
              detail: `container ${code}: ${asString(state.status) ?? ""}`.trim(),
            });
          }
          if (Date.now() >= deadline) {
            throw new SdkError("instagram", "unavailable", { detail: "container not ready" });
          }
          await new Promise((resolve) => setTimeout(resolve, options.pollIntervalMs ?? 2000));
        }
      };
      const hasVideo = media.some((item) => item.type === "video");
      /** One file of the post: `alone` when it is the post itself, not a carousel item. */
      const file = (item: (typeof media)[number], alone: boolean): Record<string, string> =>
        item.type === "video"
          ? {
              video_url: item.url ?? "",
              // A video alone is a reel, shown in the feed too; a story keeps `STORIES`.
              ...(story
                ? {}
                : alone
                  ? { media_type: "REELS", share_to_feed: "true" }
                  : { media_type: "VIDEO" }),
            }
          : {
              image_url: item.url ?? "",
              // alt_text: "Reels and stories are not supported."
              ...(item.alt?.trim() && !story ? { alt_text: item.alt.trim().slice(0, 1000) } : {}),
            };

      let creationId: string;
      const only = media[0];
      if (media.length === 1 && only) {
        const audio = only.type === "video" && !story ? input.audioName?.trim() : "";
        creationId = await container({
          ...file(only, true),
          ...extras,
          ...(audio ? { audio_name: audio } : {}),
        });
      } else {
        const children: string[] = [];
        for (const item of media) {
          children.push(await container({ ...file(item, false), is_carousel_item: "true" }));
        }
        creationId = await container({
          media_type: "CAROUSEL",
          children: children.join(","),
          ...extras,
        });
      }
      // shortcut: without a clear answer the person looks on Instagram; read the container's
      // `status_code` ("PUBLISHED") once that happens often.
      const published = await post(
        "instagram",
        `${user}/media_publish`,
        new URLSearchParams({ creation_id: creationId, access_token: input.accessToken }),
        { publishes: true },
      );
      const id = asString(published.id);
      if (!id) throw new SdkError("instagram", "interrupted", { detail: "media without id" });
      // The post is out: a link that cannot be read is no reason to fail (or to publish again).
      const url = await get("instagram", `/${id}`, {
        fields: "permalink",
        access_token: input.accessToken,
      })
        .then((found) => asString(found.permalink))
        .catch(() => null);
      return { id, url, warnings: [] };
    },

    /**
     * Adds a comment under a post that was just published, as the Page or the Instagram account
     * itself (a "first comment"): POST /{post-id}/comments with `message`, on both networks.
     */
    async comment(input: {
      network: "facebook" | "instagram";
      accessToken: string;
      postId: string;
      text: string;
    }): Promise<void> {
      await post(
        input.network,
        `/${input.postId}/comments`,
        new URLSearchParams({ message: input.text.trim(), access_token: input.accessToken }),
      );
    },
  };
}

export type Meta = ReturnType<typeof createMeta>;
