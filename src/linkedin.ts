/*
 * LinkedIn, written from the official documentation read on 2026-12-03
 * (https://learn.microsoft.com/en-us/linkedin):
 * - shared/authentication/authorization-code-flow (3-legged OAuth, 60-day access tokens);
 * - consumer/integrations/self-serve/sign-in-with-linkedin-v2 (OpenID Connect, /v2/userinfo);
 * - marketing/community-management/shares/posts-api and little-text-format (POST /rest/posts);
 * - shares/images-api, vector-asset-api and multiimage-post-api (2 to 20 images),
 *   shares/comments-api (socialActions);
 * - shared/api-guide/concepts/error-handling and marketing/versioning.
 * Scope: a member's own profile ("Sign In with LinkedIn using OpenID Connect" and "Share on
 * LinkedIn" products), and the company Pages the member administers.
 *
 * Pages, read on 2026-12-07: marketing/community-management/community-management-overview,
 * organizations/organization-access-control-by-role and organization-lookup-api, shares/posts-api.
 * They need the vetted "Community Management API" product on the developer app. LinkedIn's
 * overview says to request it on an app "that doesn't have access to other API products":
 * ask for it first, then add the profile products.
 */
import { SdkError } from "./errors.ts";
import { asRecord, asString, send, type HttpResponse } from "./http.ts";
import {
  validatePost,
  type Account,
  type ClientOptions,
  type Limits,
  type MediaInput,
  type PostInput,
  type Published,
  type Tokens,
} from "./types.ts";

export type LinkedInOptions = ClientOptions & {
  clientId: string;
  clientSecret: string;
  /**
   * API version sent as `Linkedin-Version` (YYYYMM). A version is supported for at least a
   * year, then answers 426: raise this default when a newer version has been read and tested.
   */
  version?: string;
  /** Override the hosts (tests and local sandboxes only). */
  authBaseUrl?: string;
  apiBaseUrl?: string;
  /**
   * How often and how long a video is read until LinkedIn has processed it (defaults: every
   * 3 seconds, 3 minutes).
   */
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
};

/** 202611 was the latest version on 2026-12-03 (sunset 2027-11-16). */
export const LINKEDIN_VERSION = "202611";

/** What Postynk needs for a member profile: identity, and posting as the member. */
export const LINKEDIN_SCOPES = ["openid", "profile", "w_member_social"] as const;

/**
 * What a Page needs: listing the organizations the member administers and reading their name,
 * and posting as the organization. "w_organization_social" also covers its comments ("Create,
 * modify, and delete posts, comments, and reactions on your organization's behalf"). The
 * "_feed" variants are not granted to every Community Management app, and LinkedIn refuses
 * the whole agreement when one requested scope is missing.
 */
export const LINKEDIN_PAGE_SCOPES = ["rw_organization_admin", "w_organization_social"] as const;

/** Roles of a Page that may post with `w_organization_social` (Posts API). */
const POSTING_ROLES = ["ADMINISTRATOR", "CONTENT_ADMINISTRATOR", "DIRECT_SPONSORED_CONTENT_POSTER"];

/**
 * The documentation gives no figure for `commentary`; 3000 is the limit LinkedIn applies in
 * its own editor. A longer text is refused by the API with FIELD_LENGTH_TOO_LONG.
 */
export const LINKEDIN_LIMITS: Limits = {
  textMaxLength: 3000,
  captionMaxLength: 3000,
  // MultiImage API: "minimum of 2 images and maximum of 20 images".
  mediaMaxCount: 20,
  // The Images API gives a pixel limit, not a weight; 10 MB keeps uploads reasonable.
  imageMaxBytes: 10 * 1024 * 1024,
  // Videos API: "75 KB to 500 MB" for a video sent through the API.
  videoMaxBytes: 500 * 1024 * 1024,
  // A post holds images or one video, never both.
  videoAlone: true,
};

/** Who sees a member's post. */
export type LinkedInVisibility = "public" | "connections";

/**
 * `commentary` uses the "little text format": every reserved character must be escaped with
 * a backslash, even when it is not part of a mention or a hashtag template.
 */
export function escapeLittleText(text: string): string {
  return text.replace(/[|{}@[\]()<>#\\*_~]/g, (character) => `\\${character}`);
}

/** Longest alternative text LinkedIn keeps for an image. */
const ALT_TEXT_MAX = 4086;

export function createLinkedIn(options: LinkedInOptions) {
  const authBase = options.authBaseUrl ?? "https://www.linkedin.com";
  const apiBase = options.apiBaseUrl ?? "https://api.linkedin.com";
  const version = options.version ?? LINKEDIN_VERSION;

  function fail(response: HttpResponse): never {
    const body = asRecord(response.body);
    const detail = asString(body.message) ?? asString(body.error_description) ?? undefined;
    const base = { status: response.status, ...(detail ? { detail } : {}) };
    switch (response.status) {
      case 401:
        // "Expired access token", "The token has been revoked".
        throw new SdkError("linkedin", "auth_expired", base);
      case 403:
        throw new SdkError("linkedin", "permission_denied", base);
      case 404:
        throw new SdkError("linkedin", "not_found", base);
      case 426:
        // The pinned Linkedin-Version was sunset: the SDK must be updated.
        throw new SdkError("linkedin", "configuration", base);
      case 429:
        // Daily limits reset at midnight UTC; LinkedIn sends no Retry-After.
        throw new SdkError("linkedin", "rate_limited", base);
      default:
        throw new SdkError(
          "linkedin",
          response.status >= 500 ? "unavailable" : "invalid_request",
          base,
        );
    }
  }

  const jsonHeaders = (accessToken: string) => ({
    authorization: `Bearer ${accessToken}`,
    "content-type": "application/json",
    "linkedin-version": version,
    "x-restli-protocol-version": "2.0.0",
  });

  async function requestToken(parameters: Record<string, string>): Promise<Tokens> {
    const response = await send("linkedin", options, `${authBase}/oauth/v2/accessToken`, {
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
    if (response.status !== 200 || !accessToken) {
      const error = asString(body.error);
      if (error === "invalid_client") {
        throw new SdkError("linkedin", "configuration", { status: response.status, detail: error });
      }
      // A code or refresh token that is invalid, expired or revoked: the member must agree again.
      if (response.status === 400) {
        throw new SdkError("linkedin", "auth_expired", {
          status: 400,
          detail: asString(body.error_description) ?? error ?? "token refused",
        });
      }
      fail(response);
    }
    const now = Date.now();
    const seconds = (value: unknown) => (typeof value === "number" ? value : null);
    const refreshToken = asString(body.refresh_token);
    const refreshLifetime = seconds(body.refresh_token_expires_in);
    return {
      accessToken,
      expiresAt: new Date(now + (seconds(body.expires_in) ?? 0) * 1000),
      refreshToken,
      refreshExpiresAt:
        refreshToken && refreshLifetime ? new Date(now + refreshLifetime * 1000) : null,
      scopes: (asString(body.scope) ?? "").split(/[\s,]+/).filter(Boolean),
    };
  }

  /**
   * An address for a Page's logo, valid a short time, or null. The Page only carries an asset
   * URN: the Images API turns it into an address; when it refuses (it does for some logos),
   * the unversioned API still expands the logo into its stored pictures.
   */
  async function pageLogo(
    id: string,
    asset: string | null,
    headers: Record<string, string>,
  ): Promise<string | null> {
    const key = asset?.split(":").pop();
    if (key) {
      const image = await send("linkedin", options, `${apiBase}/rest/images/urn:li:image:${key}`, {
        headers,
      }).catch(() => null);
      const url = image?.status === 200 ? asString(asRecord(image.body).downloadUrl) : null;
      if (url) return url;
    }
    const expanded = await send(
      "linkedin",
      options,
      `${apiBase}/v2/organizations/${id}?projection=(logoV2(original~:playableStreams))`,
      {
        headers: {
          authorization: headers.authorization ?? "",
          "x-restli-protocol-version": "2.0.0",
        },
      },
    ).catch(() => null);
    if (expanded?.status !== 200) return null;
    const pictures = asRecord(asRecord(asRecord(expanded.body).logoV2)["original~"]).elements;
    // The pictures go from the smallest to the largest: the last one is the sharpest.
    const last = Array.isArray(pictures) ? asRecord(pictures.at(-1)) : {};
    const identifiers = last.identifiers;
    return Array.isArray(identifiers) ? asString(asRecord(identifiers[0]).identifier) : null;
  }

  return {
    id: "linkedin" as const,
    limits: LINKEDIN_LIMITS,

    /**
     * Where to send the member to give their agreement. `state` must be random, kept on the
     * server and compared when the member comes back. `redirectUri` must be registered in the
     * LinkedIn app and match exactly.
     */
    authorizationUrl(input: {
      redirectUri: string;
      state: string;
      /** `LINKEDIN_PAGE_SCOPES` for company Pages; the member profile's scopes when left out. */
      scopes?: readonly string[];
    }): string {
      const url = new URL(`${authBase}/oauth/v2/authorization`);
      url.search = new URLSearchParams({
        response_type: "code",
        client_id: options.clientId,
        redirect_uri: input.redirectUri,
        state: input.state,
        scope: (input.scopes ?? LINKEDIN_SCOPES).join(" "),
      }).toString();
      return url.toString();
    },

    /** Trades the `code` received on the redirect URI (valid 30 minutes) for tokens. */
    exchangeCode(input: { code: string; redirectUri: string }): Promise<Tokens> {
      return requestToken({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
      });
    },

    /**
     * New tokens from a refresh token. Only approved partner apps receive refresh tokens:
     * for the others, `Tokens.refreshToken` is null and the member agrees again every 60 days.
     */
    refresh(refreshToken: string): Promise<Tokens> {
      return requestToken({ grant_type: "refresh_token", refresh_token: refreshToken });
    },

    /** The member behind an access token (OpenID Connect userinfo). */
    async getAccount(accessToken: string): Promise<Account> {
      const response = await send("linkedin", options, `${apiBase}/v2/userinfo`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      if (response.status !== 200) fail(response);
      const body = asRecord(response.body);
      const sub = asString(body.sub);
      if (!sub) throw new SdkError("linkedin", "unavailable", { detail: "userinfo without sub" });
      return {
        network: "linkedin",
        // The Posts API expects the author as a person URN built from the OpenID `sub`.
        id: `urn:li:person:${sub}`,
        kind: "profile",
        name: asString(body.name) ?? "LinkedIn",
        handle: null,
        avatarUrl: asString(body.picture),
      };
    },

    /**
     * The company Pages the member may post on, each as an account whose id is the
     * organization URN. One lookup per Page: batch lookups are closed to apps in LinkedIn's
     * "Development" tier.
     */
    async listPages(accessToken: string): Promise<Account[]> {
      const headers = jsonHeaders(accessToken);
      const acls = await send(
        "linkedin",
        options,
        `${apiBase}/rest/organizationAcls?q=roleAssignee&state=APPROVED&count=100`,
        { headers },
      );
      if (acls.status !== 200) fail(acls);
      const elements = asRecord(acls.body).elements;
      const urns = new Set<string>();
      for (const element of Array.isArray(elements) ? elements : []) {
        const acl = asRecord(element);
        const urn = asString(acl.organization) ?? asString(acl.organizationTarget);
        if (urn && POSTING_ROLES.includes(asString(acl.role) ?? "")) urns.add(urn);
      }
      const pages: Account[] = [];
      for (const urn of urns) {
        const id = urn.split(":").pop() ?? "";
        // A role that posts without administering cannot read the Page's details (403).
        const found = await send("linkedin", options, `${apiBase}/rest/organizations/${id}`, {
          headers,
        }).catch(() => null);
        const page = found?.status === 200 ? asRecord(found.body) : {};
        const avatarUrl = await pageLogo(id, asString(asRecord(page.logoV2).original), headers);
        pages.push({
          network: "linkedin",
          id: urn,
          kind: "page",
          name: asString(page.localizedName) ?? `Page ${id}`,
          handle: asString(page.vanityName),
          avatarUrl,
        });
      }
      return pages;
    },

    /**
     * Publishes a post on the member's profile, or on a Page when `accountId` is an
     * organization URN: text, with one image, several, or one video. Files are
     * uploaded first; if the post is then refused, nothing is visible on LinkedIn.
     */
    async publish(input: {
      accessToken: string;
      accountId: string;
      post: PostInput;
      visibility?: LinkedInVisibility;
      /** False stops other members from reposting it (`isReshareDisabledByAuthor`). */
      allowReshare?: boolean;
    }): Promise<Published> {
      const issue = validatePost(LINKEDIN_LIMITS, input.post)[0];
      if (issue) throw new SdkError("linkedin", "invalid_request", { detail: issue.code });
      const headers = jsonHeaders(input.accessToken);
      /**
       * Videos API: the upload is announced, each part is sent to its own address, then the
       * parts are declared with the `etag` each upload answered. Returns the video's URN.
       */
      const uploadVideo = async (item: MediaInput): Promise<string> => {
        const started = await send(
          "linkedin",
          options,
          `${apiBase}/rest/videos?action=initializeUpload`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              initializeUploadRequest: {
                owner: input.accountId,
                fileSizeBytes: item.bytes.byteLength,
                uploadCaptions: false,
                uploadThumbnail: false,
              },
            }),
          },
        );
        const value = asRecord(asRecord(started.body).value);
        const urn = asString(value.video);
        const parts = Array.isArray(value.uploadInstructions) ? value.uploadInstructions : [];
        if (started.status !== 200 || !urn || parts.length === 0) fail(started);
        const etags: string[] = [];
        for (const instruction of parts) {
          const part = asRecord(instruction);
          const uploadUrl = asString(part.uploadUrl);
          const from = typeof part.firstByte === "number" ? part.firstByte : 0;
          const to = typeof part.lastByte === "number" ? part.lastByte : item.bytes.byteLength - 1;
          if (!uploadUrl) fail(started);
          const uploaded = await send(
            "linkedin",
            { ...options, timeoutMs: Math.max(options.timeoutMs ?? 0, 10 * 60_000) },
            uploadUrl,
            {
              method: "PUT",
              headers: { "content-type": "application/octet-stream" },
              body: item.bytes.subarray(from, to + 1) as BodyInit,
            },
          );
          const etag = uploaded.headers.get("etag");
          if (uploaded.status >= 300 || !etag) fail(uploaded);
          etags.push(etag.replaceAll('"', ""));
        }
        const finished = await send(
          "linkedin",
          options,
          `${apiBase}/rest/videos?action=finalizeUpload`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              finalizeUploadRequest: {
                video: urn,
                uploadToken: asString(value.uploadToken) ?? "",
                uploadedPartIds: etags,
              },
            }),
          },
        );
        if (finished.status >= 300) fail(finished);
        // The documentation does not say a post may carry a video still "PROCESSING": wait for
        // "AVAILABLE". Past the limit the post is sent anyway rather than uploading it all again.
        const deadline = Date.now() + (options.pollTimeoutMs ?? 180_000);
        for (;;) {
          const read = await send(
            "linkedin",
            options,
            `${apiBase}/rest/videos/${encodeURIComponent(urn)}`,
            { headers },
          );
          const status = asString(asRecord(read.body).status);
          if (status === "AVAILABLE" || Date.now() >= deadline) break;
          if (status === "PROCESSING_FAILED") {
            throw new SdkError("linkedin", "invalid_request", {
              detail: "video processing failed",
            });
          }
          await new Promise((resolve) => setTimeout(resolve, options.pollIntervalMs ?? 3000));
        }
        return urn;
      };
      const images: { id: string; altText?: string }[] = [];
      const first = input.post.media?.[0];
      const video = first?.type === "video" ? await uploadVideo(first) : null;
      for (const item of video ? [] : (input.post.media ?? [])) {
        const started = await send(
          "linkedin",
          options,
          `${apiBase}/rest/images?action=initializeUpload`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ initializeUploadRequest: { owner: input.accountId } }),
          },
        );
        const value = asRecord(asRecord(started.body).value);
        const uploadUrl = asString(value.uploadUrl);
        const image = asString(value.image);
        if (started.status !== 200 || !uploadUrl || !image) fail(started);
        // "Use a PUT method"; "The upload call requires a valid OAuth token" (vector-asset-api).
        const uploaded = await send("linkedin", options, uploadUrl, {
          method: "PUT",
          headers: { authorization: `Bearer ${input.accessToken}` },
          body: item.bytes as BodyInit,
        });
        if (uploaded.status >= 300) fail(uploaded);
        const alt = item.alt?.trim();
        // "altText" is the image's accessibility text (Posts API, media and multiImage content).
        images.push({ id: image, ...(alt ? { altText: alt.slice(0, ALT_TEXT_MAX) } : {}) });
      }
      const content = video
        ? { content: { media: { id: video } } }
        : images.length === 1
          ? { content: { media: images[0] } }
          : images.length > 1
            ? { content: { multiImage: { images } } }
            : {};
      const publishing = { ...options, publishes: true };
      const response = await send("linkedin", publishing, `${apiBase}/rest/posts`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          author: input.accountId,
          commentary: escapeLittleText(input.post.text.trim()),
          // A Page has followers, not connections: its posts are public.
          visibility:
            input.visibility === "connections" && !input.accountId.includes(":organization:")
              ? "CONNECTIONS"
              : "PUBLIC",
          ...content,
          distribution: {
            feedDistribution: "MAIN_FEED",
            targetEntities: [],
            thirdPartyDistributionChannels: [],
          },
          lifecycleState: "PUBLISHED",
          isReshareDisabledByAuthor: input.allowReshare === false,
        }),
      });
      if (response.status !== 201) fail(response);
      const id = response.headers.get("x-restli-id");
      if (!id) throw new SdkError("linkedin", "interrupted", { detail: "post without id" });
      return { id, url: `https://www.linkedin.com/feed/update/${id}/`, warnings: [] };
    },

    /** Adds a comment under a post, as the member or the Page (used for a "first comment"). */
    async comment(input: {
      accessToken: string;
      accountId: string;
      postId: string;
      text: string;
    }): Promise<void> {
      const response = await send(
        "linkedin",
        options,
        `${apiBase}/rest/socialActions/${encodeURIComponent(input.postId)}/comments`,
        {
          method: "POST",
          headers: jsonHeaders(input.accessToken),
          body: JSON.stringify({
            actor: input.accountId,
            object: input.postId,
            message: { text: input.text.trim() },
          }),
        },
      );
      if (response.status !== 201) fail(response);
    },
  };
}

export type LinkedIn = ReturnType<typeof createLinkedIn>;
