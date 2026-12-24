import { expect, test } from "bun:test";
import { SdkError } from "./errors.ts";
import { LINKEDIN_PAGE_SCOPES, createLinkedIn, escapeLittleText } from "./linkedin.ts";
import { fakeFetch } from "./testing.ts";

const app = { clientId: "client", clientSecret: "secret" };

test("the authorization address carries the app, the redirect, the state and the scopes", () => {
  const url = new URL(
    createLinkedIn(app).authorizationUrl({ redirectUri: "https://app.test/cb", state: "abc" }),
  );
  expect(url.origin + url.pathname).toBe("https://www.linkedin.com/oauth/v2/authorization");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    response_type: "code",
    client_id: "client",
    redirect_uri: "https://app.test/cb",
    state: "abc",
    scope: "openid profile w_member_social",
  });
});

test("a code becomes tokens with real expiry dates", async () => {
  const { fetch, sent } = fakeFetch([
    { body: { access_token: "AT", expires_in: 5184000, scope: "openid,profile,w_member_social" } },
  ]);
  const before = Date.now();
  const tokens = await createLinkedIn({ ...app, fetch }).exchangeCode({
    code: "CODE",
    redirectUri: "https://app.test/cb",
  });
  expect(sent[0]?.url).toBe("https://www.linkedin.com/oauth/v2/accessToken");
  expect(sent[0]?.body).toContain("grant_type=authorization_code");
  expect(sent[0]?.body).toContain("client_secret=secret");
  expect(tokens.accessToken).toBe("AT");
  expect(tokens.refreshToken).toBeNull();
  expect(tokens.scopes).toEqual(["openid", "profile", "w_member_social"]);
  expect(tokens.expiresAt.getTime() - before).toBeGreaterThan(59 * 24 * 3600 * 1000);
});

test("a refused code asks for a new agreement, a wrong secret is a configuration error", async () => {
  const refused = fakeFetch([{ status: 400, body: { error: "invalid_request" } }]);
  const first = createLinkedIn({ ...app, fetch: refused.fetch }).exchangeCode({
    code: "OLD",
    redirectUri: "https://app.test/cb",
  });
  await expect(first).rejects.toMatchObject({ code: "auth_expired" });
  const wrong = fakeFetch([{ status: 401, body: { error: "invalid_client" } }]);
  const second = createLinkedIn({ ...app, fetch: wrong.fetch }).refresh("RT");
  await expect(second).rejects.toMatchObject({ code: "configuration" });
});

test("the member becomes an account whose id is the person URN", async () => {
  const { fetch, sent } = fakeFetch([
    { body: { sub: "782bbtaQ", name: "Awa Diallo", picture: "https://media.test/awa.jpg" } },
  ]);
  const account = await createLinkedIn({ ...app, fetch }).getAccount("AT");
  expect(sent[0]?.url).toBe("https://api.linkedin.com/v2/userinfo");
  expect(sent[0]?.headers.get("authorization")).toBe("Bearer AT");
  expect(account).toEqual({
    network: "linkedin",
    id: "urn:li:person:782bbtaQ",
    kind: "profile",
    name: "Awa Diallo",
    handle: null,
    avatarUrl: "https://media.test/awa.jpg",
  });
});

test("publishing sends an escaped public post with the version headers", async () => {
  const { fetch, sent } = fakeFetch([
    { status: 201, headers: { "x-restli-id": "urn:li:share:42" } },
  ]);
  const published = await createLinkedIn({ ...app, fetch }).publish({
    accessToken: "AT",
    accountId: "urn:li:person:782bbtaQ",
    post: { text: " Promo -20 % (jusqu'à dimanche) #soldes " },
  });
  expect(published).toEqual({
    id: "urn:li:share:42",
    url: "https://www.linkedin.com/feed/update/urn:li:share:42/",
    warnings: [],
  });
  expect(sent[0]?.url).toBe("https://api.linkedin.com/rest/posts");
  expect(sent[0]?.headers.get("linkedin-version")).toBe("202611");
  expect(sent[0]?.headers.get("x-restli-protocol-version")).toBe("2.0.0");
  const body = JSON.parse(sent[0]?.body ?? "{}");
  expect(body.author).toBe("urn:li:person:782bbtaQ");
  expect(body.commentary).toBe("Promo -20 % \\(jusqu'à dimanche\\) \\#soldes");
  expect(body.lifecycleState).toBe("PUBLISHED");
});

test("network answers become typed errors", async () => {
  const cases = [
    [401, "auth_expired", false],
    [403, "permission_denied", false],
    [426, "configuration", false],
    [429, "rate_limited", true],
    // A server error to the call that publishes: nobody knows whether the post is out.
    [503, "interrupted", false],
    [422, "invalid_request", false],
  ] as const;
  for (const [status, code, retryable] of cases) {
    const { fetch } = fakeFetch([{ status, body: { message: "x", status } }]);
    const error = await createLinkedIn({ ...app, fetch })
      .publish({ accessToken: "AT", accountId: "urn:li:person:1", post: { text: "Bonjour" } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SdkError);
    expect(error).toMatchObject({ code, retryable, network: "linkedin", status });
  }
});

test("a post that is empty or too long is refused before any call", async () => {
  const { fetch, sent } = fakeFetch([]);
  const linkedin = createLinkedIn({ ...app, fetch });
  const target = { accessToken: "AT", accountId: "urn:li:person:1" };
  await expect(linkedin.publish({ ...target, post: { text: "  " } })).rejects.toMatchObject({
    code: "invalid_request",
  });
  await expect(
    linkedin.publish({ ...target, post: { text: "a".repeat(3001) } }),
  ).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(sent).toHaveLength(0);
});

test("every reserved character of the little text format is escaped", () => {
  expect(escapeLittleText("a|b{c}d@e[f]g(h)i<j>k#l\\m*n_o~p")).toBe(
    "a\\|b\\{c\\}d\\@e\\[f\\]g\\(h\\)i\\<j\\>k\\#l\\\\m\\*n\\_o\\~p",
  );
});

test("the Pages the member may post on become accounts, with their name and logo", async () => {
  const { fetch, sent } = fakeFetch([
    {
      body: {
        elements: [
          { role: "ADMINISTRATOR", organization: "urn:li:organization:101", state: "APPROVED" },
          { role: "ANALYST", organization: "urn:li:organization:202", state: "APPROVED" },
          { role: "CONTENT_ADMINISTRATOR", organizationTarget: "urn:li:organization:303" },
        ],
      },
    },
    {
      body: {
        localizedName: "Atelier Koffi",
        vanityName: "atelier-koffi",
        logoV2: { original: "urn:li:digitalmediaAsset:C4D0" },
      },
    },
    { body: { downloadUrl: "https://media.test/logo.png" } },
    { status: 403, body: { message: "ADMIN_ONLY" } },
    // No asset URN for this Page: the logo is asked from the unversioned API.
    {
      body: {
        logoV2: {
          "original~": {
            elements: [
              { identifiers: [{ identifier: "https://media.test/small.png" }] },
              { identifiers: [{ identifier: "https://media.test/large.png" }] },
            ],
          },
        },
      },
    },
  ]);
  const pages = await createLinkedIn({ ...app, fetch }).listPages("AT");
  expect(sent[0]?.url).toBe(
    "https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&state=APPROVED&count=100",
  );
  expect(sent[1]?.url).toBe("https://api.linkedin.com/rest/organizations/101");
  expect(sent[2]?.url).toBe("https://api.linkedin.com/rest/images/urn:li:image:C4D0");
  expect(sent[4]?.url).toBe(
    "https://api.linkedin.com/v2/organizations/303?projection=(logoV2(original~:playableStreams))",
  );
  expect(pages).toEqual([
    {
      network: "linkedin",
      id: "urn:li:organization:101",
      kind: "page",
      name: "Atelier Koffi",
      handle: "atelier-koffi",
      avatarUrl: "https://media.test/logo.png",
    },
    // A role that posts without reading the Page's details keeps a name to recognise it by.
    {
      network: "linkedin",
      id: "urn:li:organization:303",
      kind: "page",
      name: "Page 303",
      handle: null,
      avatarUrl: "https://media.test/large.png",
    },
  ]);
});

test("a Page asks for its own scopes and always posts in public", async () => {
  const url = new URL(
    createLinkedIn(app).authorizationUrl({
      redirectUri: "https://app.test/cb",
      state: "abc",
      scopes: LINKEDIN_PAGE_SCOPES,
    }),
  );
  expect(url.searchParams.get("scope")).toBe("rw_organization_admin w_organization_social");
  const { fetch, sent } = fakeFetch([
    { status: 201, headers: { "x-restli-id": "urn:li:share:9" } },
  ]);
  await createLinkedIn({ ...app, fetch }).publish({
    accessToken: "AT",
    accountId: "urn:li:organization:101",
    post: { text: "Bonjour" },
    visibility: "connections",
  });
  expect(JSON.parse(sent[0]?.body ?? "{}")).toMatchObject({
    author: "urn:li:organization:101",
    visibility: "PUBLIC",
  });
});

test("a video is announced, sent part by part, declared, then attached to the post", async () => {
  const { fetch, sent } = fakeFetch([
    {
      body: {
        value: {
          video: "urn:li:video:7",
          uploadToken: "TOKEN",
          uploadInstructions: [
            { uploadUrl: "https://up.test/1", firstByte: 0, lastByte: 4 },
            { uploadUrl: "https://up.test/2", firstByte: 5, lastByte: 7 },
          ],
        },
      },
    },
    { headers: { etag: '"e1"' } },
    { headers: { etag: '"e2"' } },
    {},
    { body: { status: "PROCESSING" } },
    { body: { status: "AVAILABLE" } },
    { status: 201, headers: { "x-restli-id": "urn:li:ugcPost:9" } },
  ]);
  const video = { type: "video" as const, bytes: new Uint8Array(8), mime: "video/mp4", name: "a" };
  await createLinkedIn({ ...app, fetch, pollIntervalMs: 0 }).publish({
    accessToken: "AT",
    accountId: "urn:li:person:1",
    post: { text: "Visite", media: [video] },
  });
  expect(sent[0]?.url).toBe("https://api.linkedin.com/rest/videos?action=initializeUpload");
  expect(JSON.parse(sent[0]?.body ?? "{}").initializeUploadRequest.fileSizeBytes).toBe(8);
  expect(sent.slice(1, 3).map((call) => call.body)).toEqual(["bytes:5", "bytes:3"]);
  expect(JSON.parse(sent[3]?.body ?? "{}").finalizeUploadRequest).toEqual({
    video: "urn:li:video:7",
    uploadToken: "TOKEN",
    uploadedPartIds: ["e1", "e2"],
  });
  expect(sent[4]?.url).toBe("https://api.linkedin.com/rest/videos/urn%3Ali%3Avideo%3A7");
  expect(JSON.parse(sent[6]?.body ?? "{}").content).toEqual({ media: { id: "urn:li:video:7" } });
  // A video does not share a post with images.
  const image = { ...video, type: "image" as const, mime: "image/jpeg" };
  await expect(
    createLinkedIn({ ...app, fetch: fakeFetch([]).fetch }).publish({
      accessToken: "AT",
      accountId: "urn:li:person:1",
      post: { text: "x", media: [video, image] },
    }),
  ).rejects.toMatchObject({ detail: "media_mixed" });
});
