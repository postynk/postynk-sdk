import { expect, test } from "bun:test";
import { SdkError } from "./errors.ts";
import { createLinkedIn, escapeLittleText } from "./linkedin.ts";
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
    [503, "unavailable", true],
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
