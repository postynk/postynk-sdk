import { expect, test } from "bun:test";
import { fakeFetch } from "./testing.ts";
import { createTikTok, tiktokChunks } from "./tiktok.ts";

const app = { clientKey: "key", clientSecret: "secret", pollIntervalMs: 0 };
const ok = { code: "ok", message: "", log_id: "1" };
const MB = 1024 * 1024;
const video = (size: number) => ({
  type: "video" as const,
  bytes: new Uint8Array(size),
  mime: "video/mp4",
  name: "a.mp4",
});

test("the authorization address carries the key and comma-separated scopes", () => {
  const url = new URL(
    createTikTok(app).authorizationUrl({ redirectUri: "https://app.test/cb", state: "abc" }),
  );
  expect(url.origin + url.pathname).toBe("https://www.tiktok.com/v2/auth/authorize/");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_key: "key",
    response_type: "code",
    scope: "user.info.basic,video.publish",
    redirect_uri: "https://app.test/cb",
    state: "abc",
  });
});

test("tokens carry both expiry dates; a refusal is read from the error key", async () => {
  const { fetch, sent } = fakeFetch([
    {
      body: {
        access_token: "AT",
        expires_in: 7200,
        refresh_token: "RT",
        refresh_expires_in: 15552000,
        open_id: "open-1",
        scope: "user.info.basic,video.publish",
      },
    },
    { body: { error: "invalid_grant", error_description: "expired", log_id: "1" } },
    { body: { error: "invalid_client", error_description: "bad secret", log_id: "1" } },
  ]);
  const client = createTikTok({ ...app, fetch });
  const before = Date.now();
  const tokens = await client.exchangeCode({ code: "CODE", redirectUri: "https://app.test/cb" });
  expect(sent[0]?.url).toBe("https://open.tiktokapis.com/v2/oauth/token/");
  expect(sent[0]?.body).toContain("client_key=key");
  expect(tokens.scopes).toEqual(["user.info.basic", "video.publish"]);
  expect((tokens.refreshExpiresAt?.getTime() ?? 0) - before).toBeGreaterThan(179 * 86400 * 1000);
  await expect(client.refresh("OLD")).rejects.toMatchObject({ code: "auth_expired" });
  await expect(client.refresh("RT")).rejects.toMatchObject({ code: "configuration" });
});

test("the account takes its handle from the creator info", async () => {
  const { fetch, sent } = fakeFetch([
    {
      body: {
        data: { user: { open_id: "open-1", display_name: "Awa", avatar_url: "https://t.test/a" } },
        error: ok,
      },
    },
    {
      body: {
        data: {
          creator_username: "awa.diallo",
          creator_nickname: "Awa",
          privacy_level_options: ["FOLLOWER_OF_CREATOR", "SELF_ONLY"],
          comment_disabled: false,
          duet_disabled: true,
          stitch_disabled: false,
          max_video_post_duration_sec: 300,
        },
        error: ok,
      },
    },
  ]);
  const account = await createTikTok({ ...app, fetch }).getAccount("AT");
  expect(sent[0]?.url).toContain("/v2/user/info/?fields=open_id,avatar_url,display_name");
  expect(account).toEqual({
    network: "tiktok",
    id: "open-1",
    kind: "profile",
    name: "Awa",
    handle: "awa.diallo",
    avatarUrl: "https://t.test/a",
  });
});

test("a video is cut the way TikTok asks", () => {
  expect(tiktokChunks(3 * MB)).toEqual({ chunkSize: 3 * MB, count: 1 });
  expect(tiktokChunks(64 * MB)).toEqual({ chunkSize: 64 * MB, count: 1 });
  // 95 MB: nine chunks of 10 MB, the last one taking the 5 MB left.
  expect(tiktokChunks(95 * MB)).toEqual({ chunkSize: 10 * MB, count: 9 });
});

test("a video is announced, uploaded, then followed until TikTok has published it", async () => {
  const { fetch, sent } = fakeFetch([
    { body: { data: { publish_id: "v_pub~1", upload_url: "https://up.test/1" }, error: ok } },
    { status: 201 },
    { body: { data: { status: "PROCESSING_UPLOAD" }, error: ok } },
    {
      body: {
        data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: [7301] },
        error: ok,
      },
    },
  ]);
  const published = await createTikTok({ ...app, fetch }).publish({
    accessToken: "AT",
    accountId: "open-1",
    handle: "awa.diallo",
    privacyLevel: "PUBLIC_TO_EVERYONE",
    allowComment: true,
    ownBrand: true,
    post: { text: " Nouvelle collection #wax ", media: [video(1024)] },
  });
  expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({
    post_info: {
      title: "Nouvelle collection #wax",
      privacy_level: "PUBLIC_TO_EVERYONE",
      disable_comment: false,
      disable_duet: true,
      disable_stitch: true,
      brand_content_toggle: false,
      brand_organic_toggle: true,
      is_aigc: false,
    },
    source_info: {
      source: "FILE_UPLOAD",
      video_size: 1024,
      chunk_size: 1024,
      total_chunk_count: 1,
    },
  });
  expect(sent[1]).toMatchObject({ url: "https://up.test/1", method: "PUT", body: "bytes:1024" });
  expect(sent[1]?.headers.get("content-range")).toBe("bytes 0-1023/1024");
  expect(sent).toHaveLength(4);
  expect(published).toEqual({
    id: "7301",
    url: "https://www.tiktok.com/@awa.diallo/video/7301",
    warnings: [],
  });
});

test("the AI label and the cover are sent as chosen, and never assumed", async () => {
  const postInfo = async (chosen: { madeWithAi?: boolean; coverTimestampMs?: number }) => {
    const { fetch, sent } = fakeFetch([
      { body: { data: { publish_id: "v_pub~4", upload_url: "https://up.test/4" }, error: ok } },
      { status: 201 },
      { body: { data: { status: "PUBLISH_COMPLETE" }, error: ok } },
    ]);
    await createTikTok({ ...app, fetch }).publish({
      accessToken: "AT",
      accountId: "open-1",
      privacyLevel: "SELF_ONLY",
      post: { text: "", media: [video(1024)] },
      ...chosen,
    });
    return JSON.parse(sent[0]?.body ?? "{}").post_info;
  };
  expect(await postInfo({ madeWithAi: true, coverTimestampMs: 1500 })).toMatchObject({
    is_aigc: true,
    video_cover_timestamp_ms: 1500,
  });
  expect(await postInfo({ coverTimestampMs: 0 })).toMatchObject({ video_cover_timestamp_ms: 0 });
  const nothing = await postInfo({});
  expect(nothing.is_aigc).toBe(false);
  expect(nothing).not.toHaveProperty("video_cover_timestamp_ms");
});

test("a video still being processed after the wait is out, with a warning", async () => {
  const { fetch } = fakeFetch([
    { body: { data: { publish_id: "v_pub~2", upload_url: "https://up.test/2" }, error: ok } },
    { status: 201 },
    { body: { data: { status: "PROCESSING_UPLOAD" }, error: ok } },
  ]);
  const published = await createTikTok({ ...app, fetch, pollTimeoutMs: 0 }).publish({
    accessToken: "AT",
    accountId: "open-1",
    privacyLevel: "SELF_ONLY",
    post: { text: "", media: [video(1024)] },
  });
  expect(published).toEqual({ id: "v_pub~2", url: null, warnings: ["processing"] });
});

test("refusals are typed, even when they come with HTTP 200", async () => {
  const refused = (code: string, status = 403) =>
    createTikTok({
      ...app,
      fetch: fakeFetch([{ status, body: { data: {}, error: { code, message: "m" } } }]).fetch,
    }).publish({
      accessToken: "AT",
      accountId: "open-1",
      privacyLevel: "SELF_ONLY",
      post: { text: "", media: [video(1024)] },
    });
  await expect(refused("access_token_invalid", 401)).rejects.toMatchObject({
    code: "auth_expired",
  });
  await expect(refused("spam_risk_too_many_posts", 200)).rejects.toMatchObject({
    code: "rate_limited",
  });
  await expect(refused("unaudited_client_can_only_post_to_private_accounts")).rejects.toMatchObject(
    { code: "permission_denied" },
  );
  await expect(refused("privacy_level_option_mismatch")).rejects.toMatchObject({
    code: "invalid_request",
  });
});

test("a video TikTok rejects after the upload fails with its reason", async () => {
  const { fetch } = fakeFetch([
    { body: { data: { publish_id: "v_pub~3", upload_url: "https://up.test/3" }, error: ok } },
    { status: 201 },
    { body: { data: { status: "FAILED", fail_reason: "duration_check_failed" }, error: ok } },
  ]);
  const attempt = createTikTok({ ...app, fetch }).publish({
    accessToken: "AT",
    accountId: "open-1",
    privacyLevel: "SELF_ONLY",
    post: { text: "", media: [video(1024)] },
  });
  await expect(attempt).rejects.toMatchObject({
    code: "invalid_request",
    detail: "duration_check_failed",
  });
});

test("no privacy level, or a paid partnership kept private, is refused before any call", async () => {
  const { fetch, sent } = fakeFetch([]);
  const client = createTikTok({ ...app, fetch });
  const base = { accessToken: "AT", accountId: "open-1", post: { text: "", media: [video(8)] } };
  await expect(client.publish({ ...base, privacyLevel: "" })).rejects.toMatchObject({
    code: "invalid_request",
  });
  await expect(
    client.publish({ ...base, privacyLevel: "SELF_ONLY", brandedContent: true }),
  ).rejects.toMatchObject({ code: "invalid_request" });
  expect(sent).toHaveLength(0);
});
