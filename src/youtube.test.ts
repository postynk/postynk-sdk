import { expect, test } from "bun:test";
import { fakeFetch } from "./testing.ts";
import { YOUTUBE_SCOPES, createYouTube, youtubeTextIssue } from "./youtube.ts";

const app = { clientId: "client", clientSecret: "secret" };
const video = {
  type: "video" as const,
  bytes: new Uint8Array(1024),
  mime: "video/mp4",
  name: "a.mp4",
};

test("the authorization address asks for offline access and a fresh consent", () => {
  const url = new URL(
    createYouTube(app).authorizationUrl({ redirectUri: "https://app.test/cb", state: "abc" }),
  );
  expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    response_type: "code",
    client_id: "client",
    redirect_uri: "https://app.test/cb",
    state: "abc",
    scope: YOUTUBE_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
  });
});

test("a code becomes tokens; a refresh keeps the stored refresh token", async () => {
  const { fetch, sent } = fakeFetch([
    {
      body: {
        access_token: "AT",
        expires_in: 3599,
        refresh_token: "RT",
        refresh_token_expires_in: 604799,
        scope: YOUTUBE_SCOPES.join(" "),
      },
    },
    { body: { access_token: "AT2", expires_in: 3599, scope: YOUTUBE_SCOPES.join(" ") } },
  ]);
  const client = createYouTube({ ...app, fetch });
  const before = Date.now();
  const tokens = await client.exchangeCode({ code: "CODE", redirectUri: "https://app.test/cb" });
  expect(sent[0]?.url).toBe("https://oauth2.googleapis.com/token");
  expect(sent[0]?.body).toContain("grant_type=authorization_code");
  expect(tokens.refreshToken).toBe("RT");
  // An app in "Testing" gets an agreement of seven days.
  expect((tokens.refreshExpiresAt?.getTime() ?? 0) - before).toBeGreaterThan(6 * 24 * 3600 * 1000);
  expect(tokens.scopes).toHaveLength(2);
  const renewed = await client.refresh("RT");
  expect(sent[1]?.body).toContain("grant_type=refresh_token");
  expect(renewed).toMatchObject({ accessToken: "AT2", refreshToken: null, refreshExpiresAt: null });
});

test("a revoked agreement asks to reconnect, a wrong secret is a configuration error", async () => {
  const revoked = fakeFetch([{ status: 400, body: { error: "invalid_grant" } }]);
  await expect(createYouTube({ ...app, fetch: revoked.fetch }).refresh("RT")).rejects.toMatchObject(
    { code: "auth_expired" },
  );
  const wrong = fakeFetch([{ status: 401, body: { error: "invalid_client" } }]);
  await expect(createYouTube({ ...app, fetch: wrong.fetch }).refresh("RT")).rejects.toMatchObject({
    code: "configuration",
  });
});

test("the agreement is withdrawn with the token in the body, never in the address", async () => {
  const { fetch, sent } = fakeFetch([
    { body: {} },
    { status: 400, body: { error: "invalid_token", error_description: "Token expired" } },
    { status: 503, body: { error: "backend_error" } },
  ]);
  const client = createYouTube({ ...app, fetch });
  await client.revoke("AT");
  expect(sent[0]).toMatchObject({
    url: "https://oauth2.googleapis.com/revoke",
    method: "POST",
    body: "token=AT",
  });
  expect(sent[0]?.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
  await expect(client.revoke("OLD")).rejects.toMatchObject({ code: "auth_expired" });
  await expect(client.revoke("AT")).rejects.toMatchObject({ code: "unavailable" });
});

test("the channel becomes an account; a Google account without channel is not found", async () => {
  const { fetch, sent } = fakeFetch([
    {
      body: {
        items: [
          {
            id: "UC123",
            snippet: {
              title: "Atelier Koffi",
              customUrl: "@atelierkoffi",
              thumbnails: { default: { url: "https://yt.test/s.jpg" } },
            },
          },
        ],
      },
    },
    { body: { pageInfo: { totalResults: 0 } } },
  ]);
  const client = createYouTube({ ...app, fetch });
  expect(await client.getAccount("AT")).toEqual({
    network: "youtube",
    id: "UC123",
    kind: "channel",
    name: "Atelier Koffi",
    handle: "atelierkoffi",
    avatarUrl: "https://yt.test/s.jpg",
  });
  expect(sent[0]?.url).toBe(
    "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
  );
  expect(sent[0]?.headers.get("authorization")).toBe("Bearer AT");
  await expect(client.getAccount("AT")).rejects.toMatchObject({ code: "not_found" });
});

test("a video is announced, then uploaded to the session address", async () => {
  const { fetch, sent } = fakeFetch([
    { headers: { location: "https://upload.test/session?upload_id=1" } },
    { status: 201, body: { id: "dQw4" } },
  ]);
  const published = await createYouTube({ ...app, fetch }).publish({
    accessToken: "AT",
    title: " Visite de l’atelier ",
    privacy: "unlisted",
    post: { text: "La description", media: [video] },
  });
  expect(sent[0]?.url).toBe(
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
  );
  expect(sent[0]?.headers.get("x-upload-content-length")).toBe("1024");
  expect(sent[0]?.headers.get("x-upload-content-type")).toBe("video/mp4");
  expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({
    snippet: { title: "Visite de l’atelier", description: "La description" },
    status: { privacyStatus: "unlisted", selfDeclaredMadeForKids: false },
  });
  expect(sent[1]).toMatchObject({
    url: "https://upload.test/session?upload_id=1",
    method: "PUT",
    body: "bytes:1024",
  });
  expect(published).toEqual({
    id: "dQw4",
    url: "https://www.youtube.com/watch?v=dQw4",
    warnings: [],
  });
});

test("a missing title or an angle bracket is refused before any call", async () => {
  expect(youtubeTextIssue({ title: " ", description: "" })).toBe("title_empty");
  expect(youtubeTextIssue({ title: "x".repeat(101), description: "" })).toBe("title_too_long");
  expect(youtubeTextIssue({ title: "Titre", description: "a < b" })).toBe("angle_brackets");
  expect(youtubeTextIssue({ title: "Titre", description: "ok" })).toBeNull();
  const { fetch, sent } = fakeFetch([]);
  const attempt = createYouTube({ ...app, fetch }).publish({
    accessToken: "AT",
    title: "",
    post: { text: "", media: [video] },
  });
  await expect(attempt).rejects.toMatchObject({ code: "invalid_request", detail: "title_empty" });
  expect(sent).toHaveLength(0);
});

test("YouTube's reasons become errors the app can act on", async () => {
  const cases = [
    [403, "quotaExceeded", "rate_limited"],
    [400, "uploadLimitExceeded", "rate_limited"],
    [401, "authError", "auth_expired"],
    [401, "youtubeSignupRequired", "not_found"],
    [403, "forbidden", "permission_denied"],
    [400, "invalidTitle", "invalid_request"],
    [503, "backendError", "unavailable"],
  ] as const;
  for (const [status, reason, code] of cases) {
    const { fetch } = fakeFetch([
      { status, body: { error: { code: status, message: "m", errors: [{ reason }] } } },
    ]);
    const attempt = createYouTube({ ...app, fetch }).publish({
      accessToken: "AT",
      title: "Titre",
      post: { text: "", media: [video] },
    });
    await expect(attempt).rejects.toMatchObject({ code, status });
  }
});
