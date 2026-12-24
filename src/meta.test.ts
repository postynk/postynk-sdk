import { expect, test } from "bun:test";
import { createMeta, FACEBOOK_SCOPES } from "./meta.ts";
import { fakeFetch } from "./testing.ts";

const app = { appId: "42", appSecret: "secret" };
const jpeg = {
  type: "image" as const,
  bytes: new Uint8Array(8),
  mime: "image/jpeg",
  name: "a.jpg",
};
const target = { accessToken: "PAGE", accountId: "134" };

test("the agreement address carries the app, the return address, the state and the scopes", () => {
  const url = new URL(
    createMeta(app).authorizationUrl({
      redirectUri: "https://app.test/retour",
      state: "abc",
      scopes: FACEBOOK_SCOPES,
    }),
  );
  expect(`${url.origin}${url.pathname}`).toBe("https://www.facebook.com/v27.0/dialog/oauth");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: "42",
    redirect_uri: "https://app.test/retour",
    state: "abc",
    response_type: "code",
    scope:
      "pages_show_list,pages_read_engagement,pages_manage_posts,pages_manage_engagement,business_management",
  });
});

test("the code becomes a long-lived token, in two calls", async () => {
  const { fetch, sent } = fakeFetch([
    { body: { access_token: "SHORT", expires_in: 3600 } },
    { body: { access_token: "LONG", token_type: "bearer", expires_in: 5_183_944 } },
  ]);
  const tokens = await createMeta({ ...app, fetch }).exchangeCode({
    code: "C",
    redirectUri: "https://app.test/retour",
  });
  expect(tokens.accessToken).toBe("LONG");
  expect(new URL(sent[1]?.url ?? "").searchParams.get("fb_exchange_token")).toBe("SHORT");
  expect(new URL(sent[1]?.url ?? "").searchParams.get("grant_type")).toBe("fb_exchange_token");
  // A code that was already used, or expired, means the person must agree again.
  const refused = fakeFetch([{ status: 400, body: { error: { code: 100, message: "used" } } }]);
  await expect(
    createMeta({ ...app, fetch: refused.fetch }).exchangeCode({ code: "C", redirectUri: "x" }),
  ).rejects.toMatchObject({ code: "auth_expired" });
});

test("Pages are listed with the Instagram account linked to each", async () => {
  const { fetch, sent } = fakeFetch([
    {
      body: {
        data: [
          { id: "134", name: "Atelier", access_token: "PAGE", tasks: ["CREATE_CONTENT"] },
          { id: "200", name: "Lecture seule", access_token: "RO", tasks: ["ANALYZE"] },
        ],
      },
    },
    { body: { instagram_business_account: { id: "1784" }, id: "134" } },
    { body: { id: "1784", username: "atelier", name: "Atelier Koffi" } },
  ]);
  const accounts = await createMeta({ ...app, fetch }).listAccounts("USER");
  expect(
    accounts.map(({ network, id, name, handle, accessToken }) => ({
      network,
      id,
      name,
      handle,
      accessToken,
    })),
  ).toEqual([
    { network: "facebook", id: "134", name: "Atelier", handle: null, accessToken: "PAGE" },
    {
      network: "instagram",
      id: "1784",
      name: "Atelier Koffi",
      handle: "atelier",
      accessToken: "PAGE",
    },
  ]);
  expect(sent[1]?.url).toContain("/v27.0/134?fields=instagram_business_account");
});

test("Facebook: text goes to the feed, one photo carries the text, several are attached", async () => {
  const text = fakeFetch([{ body: { id: "134_1" } }]);
  const published = await createMeta({ ...app, fetch: text.fetch }).publishFacebook({
    ...target,
    post: { text: " Bonjour " },
  });
  expect(published).toEqual({ id: "134_1", url: "https://www.facebook.com/134_1", warnings: [] });
  expect(text.sent[0]?.url).toBe("https://graph.facebook.com/v27.0/134/feed");
  expect(text.sent[0]?.body).toBe("access_token=PAGE&message=Bonjour");

  const one = fakeFetch([{ body: { id: "9", post_id: "134_2" } }]);
  const photo = await createMeta({ ...app, fetch: one.fetch }).publishFacebook({
    ...target,
    post: { text: "Photo", media: [{ ...jpeg, alt: "Un carnet" }] },
  });
  expect(photo.id).toBe("134_2");
  expect(one.sent[0]?.body).toBe("form:access_token,source,alt_text_custom,caption");

  const two = fakeFetch([{ body: { id: "9" } }, { body: { id: "10" } }, { body: { id: "134_3" } }]);
  await createMeta({ ...app, fetch: two.fetch }).publishFacebook({
    ...target,
    post: { text: "Photos", media: [jpeg, jpeg] },
  });
  expect(two.sent[0]?.body).toBe("form:access_token,source,published");
  expect(Object.fromEntries(new URLSearchParams(two.sent[2]?.body))).toEqual({
    access_token: "PAGE",
    message: "Photos",
    "attached_media[0]": '{"media_fbid":"9"}',
    "attached_media[1]": '{"media_fbid":"10"}',
  });
});

test("Instagram: a container, then its publication, then the link", async () => {
  const { fetch, sent } = fakeFetch([
    { body: { id: "C1" } },
    { body: { status_code: "FINISHED" } },
    { body: { id: "M1" } },
    { body: { permalink: "https://www.instagram.com/p/abc/", id: "M1" } },
  ]);
  const published = await createMeta({ ...app, fetch }).publishInstagram({
    accessToken: "PAGE",
    accountId: "1784",
    post: {
      text: "Photo",
      media: [{ ...jpeg, url: "https://files.test/a.jpg", alt: "Un carnet" }],
    },
  });
  expect(published).toEqual({ id: "M1", url: "https://www.instagram.com/p/abc/", warnings: [] });
  expect(Object.fromEntries(new URLSearchParams(sent[0]?.body))).toEqual({
    image_url: "https://files.test/a.jpg",
    alt_text: "Un carnet",
    caption: "Photo",
    access_token: "PAGE",
  });
  expect(sent[1]?.url).toBe(
    "https://graph.facebook.com/v27.0/C1?fields=status_code%2Cstatus&access_token=PAGE",
  );
  expect(sent[2]?.url).toBe("https://graph.facebook.com/v27.0/1784/media_publish");
  expect(sent[2]?.body).toBe("creation_id=C1&access_token=PAGE");
});

test("Instagram: a carousel is one container per image, then one for the whole", async () => {
  const { fetch, sent } = fakeFetch([
    { body: { id: "C1" } },
    { body: { status_code: "FINISHED" } },
    { body: { id: "C2" } },
    { body: { status_code: "FINISHED" } },
    { body: { id: "C3" } },
    { body: { status_code: "FINISHED" } },
    { body: { id: "M1" } },
    { status: 500, body: { error: { code: 2, message: "down" } } },
  ]);
  const image = { ...jpeg, url: "https://files.test/a.jpg" };
  const published = await createMeta({ ...app, fetch }).publishInstagram({
    accessToken: "PAGE",
    accountId: "1784",
    post: { text: "Deux photos", media: [image, image] },
  });
  expect(new URLSearchParams(sent[0]?.body).get("is_carousel_item")).toBe("true");
  expect(Object.fromEntries(new URLSearchParams(sent[4]?.body))).toEqual({
    media_type: "CAROUSEL",
    children: "C1,C2",
    caption: "Deux photos",
    access_token: "PAGE",
  });
  // The post is out even though its link could not be read.
  expect(published).toEqual({ id: "M1", url: null, warnings: [] });
});

test("Instagram: the container is published only once it is ready", async () => {
  const photo = { text: "Photo", media: [{ ...jpeg, url: "https://files.test/a.jpg" }] };
  const publish = (answers: Parameters<typeof fakeFetch>[0], pollTimeoutMs = 60_000) => {
    const { fetch, sent } = fakeFetch(answers);
    const meta = createMeta({ ...app, fetch, pollIntervalMs: 0, pollTimeoutMs });
    const result = meta.publishInstagram({ accessToken: "PAGE", accountId: "1784", post: photo });
    return { result, sent };
  };

  const slow = publish([
    { body: { id: "C1" } },
    { body: { status_code: "IN_PROGRESS" } },
    { body: { status_code: "IN_PROGRESS" } },
    { body: { status_code: "FINISHED" } },
    { body: { id: "M1" } },
    { body: { permalink: "https://www.instagram.com/p/abc/" } },
  ]);
  expect((await slow.result).id).toBe("M1");
  expect(slow.sent[4]?.url).toContain("/media_publish");

  // A media Instagram cannot use is a refusal, not something to try again.
  const refused = publish([
    { body: { id: "C1" } },
    { body: { status_code: "ERROR", status: "Error: 2207009" } },
  ]);
  await expect(refused.result).rejects.toMatchObject({
    code: "invalid_request",
    retryable: false,
    detail: "container ERROR: Error: 2207009",
  });
  expect(refused.sent).toHaveLength(2);

  // Still preparing after the limit: nothing is published, and the caller may try later.
  const late = publish([{ body: { id: "C1" } }, { body: { status_code: "IN_PROGRESS" } }], 0);
  await expect(late.result).rejects.toMatchObject({ code: "unavailable", retryable: true });
  expect(late.sent).toHaveLength(2);
});

test("Instagram refuses, before any call, what it cannot publish", async () => {
  const { fetch, sent } = fakeFetch([]);
  const meta = createMeta({ ...app, fetch });
  const publish = (post: Parameters<typeof meta.publishInstagram>[0]["post"]) =>
    meta.publishInstagram({ accessToken: "PAGE", accountId: "1784", post });
  await expect(publish({ text: "Sans image" })).rejects.toMatchObject({ detail: "media_required" });
  await expect(
    publish({ text: "PNG", media: [{ ...jpeg, mime: "image/png", url: "https://f.test/a.png" }] }),
  ).rejects.toMatchObject({ detail: "image_type_unsupported" });
  await expect(publish({ text: "Privée", media: [jpeg] })).rejects.toMatchObject({
    detail: "media_url_required",
  });
  expect(sent).toHaveLength(0);
});

test("a first comment is posted under the post, as the Page or the account", async () => {
  const { fetch, sent } = fakeFetch([{ body: { id: "134_1_9" } }]);
  await createMeta({ ...app, fetch }).comment({
    network: "facebook",
    accessToken: "PAGE",
    postId: "134_1",
    text: " Le lien : https://exemple.com ",
  });
  expect(sent[0]?.url).toBe("https://graph.facebook.com/v27.0/134_1/comments");
  expect(Object.fromEntries(new URLSearchParams(sent[0]?.body))).toEqual({
    message: "Le lien : https://exemple.com",
    access_token: "PAGE",
  });
});

test("Meta's error codes become typed errors", async () => {
  const cases = [
    [{ code: 190, error_subcode: 463 }, "auth_expired"],
    [{ code: 10 }, "permission_denied"],
    [{ code: 200 }, "permission_denied"],
    [{ code: 4 }, "rate_limited"],
    [{ code: 9, error_subcode: 2207042 }, "rate_limited"],
    // A failure on Meta's side, on the call that publishes: the post may be out.
    [{ code: 1 }, "interrupted"],
    [{ code: 2 }, "interrupted"],
    [{ code: 100, is_transient: true }, "interrupted"],
    // Not ready to be published: nothing is out.
    [{ code: 9007, error_subcode: 2207027 }, "unavailable"],
    [{ code: 100 }, "invalid_request"],
  ] as const;
  for (const [error, code] of cases) {
    const { fetch } = fakeFetch([{ status: 400, body: { error: { ...error, message: "x" } } }]);
    const failure = await createMeta({ ...app, fetch })
      .publishFacebook({ ...target, post: { text: "Bonjour" } })
      .catch((caught: unknown) => caught);
    expect(failure).toMatchObject({ code, network: "facebook" });
  }
});

test("Facebook: a link under a text, and one photo as a story", async () => {
  const { fetch, sent } = fakeFetch([
    { body: { id: "134_1" } },
    { body: { id: "9" } },
    { body: { success: true, post_id: "777" } },
  ]);
  const meta = createMeta({ ...app, fetch });
  await meta.publishFacebook({
    ...target,
    post: { text: "Bonjour" },
    link: " https://postynk.test/a ",
  });
  expect(Object.fromEntries(new URLSearchParams(sent[0]?.body))).toEqual({
    access_token: "PAGE",
    message: "Bonjour",
    link: "https://postynk.test/a",
  });
  const story = await meta.publishFacebook({
    ...target,
    post: { text: "Ignoré", media: [jpeg] },
    format: "story",
  });
  expect(sent[1]?.body).toBe("form:access_token,source,published");
  expect(sent[2]?.url).toBe("https://graph.facebook.com/v27.0/134/photo_stories");
  expect(sent[2]?.body).toBe("access_token=PAGE&photo_id=9");
  expect(story).toEqual({ id: "777", url: null, warnings: [] });
  await expect(
    meta.publishFacebook({ ...target, post: { text: "", media: [jpeg, jpeg] }, format: "story" }),
  ).rejects.toMatchObject({ code: "invalid_request" });
});

test("Instagram: collaborators on a post, and a story of one image without text", async () => {
  const done = [
    { body: { id: "C1" } },
    { body: { status_code: "FINISHED" } },
    { body: { id: "M1" } },
    { body: { permalink: null } },
  ];
  const image = { ...jpeg, url: "https://files.test/a.jpg" };
  const publish = (
    fetch: typeof globalThis.fetch,
    more: {
      format?: "post" | "story";
      collaborators?: string[];
      madeWithAi?: boolean;
      media?: (typeof image)[];
    },
  ) =>
    createMeta({ ...app, fetch }).publishInstagram({
      accessToken: "PAGE",
      accountId: "1784",
      post: { text: "Photo", media: more.media ?? [image] },
      format: more.format,
      collaborators: more.collaborators,
      madeWithAi: more.madeWithAi,
    });
  const post = fakeFetch(done);
  await publish(post.fetch, { collaborators: ["@atelier", " koffi "] });
  expect(new URLSearchParams(post.sent[0]?.body).get("collaborators")).toBe('["atelier","koffi"]');

  const story = fakeFetch(done);
  await publish(story.fetch, { format: "story", collaborators: ["atelier"], madeWithAi: true });
  expect(Object.fromEntries(new URLSearchParams(story.sent[0]?.body))).toEqual({
    image_url: "https://files.test/a.jpg",
    media_type: "STORIES",
    is_ai_generated: "true",
    access_token: "PAGE",
  });

  const none = fakeFetch([]);
  await expect(
    publish(none.fetch, { format: "story", media: [image, image] }),
  ).rejects.toMatchObject({ code: "invalid_request" });
  await expect(publish(none.fetch, { collaborators: ["a", "b", "c", "d"] })).rejects.toMatchObject({
    code: "invalid_request",
  });
  expect(none.sent).toHaveLength(0);
});

const mp4 = {
  type: "video" as const,
  bytes: new Uint8Array(8),
  mime: "video/mp4",
  name: "a.mp4",
  url: "https://files.test/a.mp4",
};

test("Facebook: one video carries the text, and never next to photos", async () => {
  const { fetch, sent } = fakeFetch([{ body: { id: "900" } }]);
  const published = await createMeta({ ...app, fetch }).publishFacebook({
    ...target,
    post: { text: "Visite", media: [mp4] },
  });
  expect(sent[0]?.url).toBe("https://graph.facebook.com/v27.0/134/videos");
  expect(sent[0]?.body).toBe("form:access_token,description,file_url");
  expect(published).toEqual({
    id: "900",
    url: "https://www.facebook.com/134/videos/900",
    warnings: [],
  });
  // Without a public address, the file itself is sent.
  const direct = fakeFetch([{ body: { id: "901" } }]);
  const { url: _url, ...local } = mp4;
  await createMeta({ ...app, fetch: direct.fetch }).publishFacebook({
    ...target,
    post: { text: "", media: [local] },
  });
  expect(direct.sent[0]?.body).toBe("form:access_token,source");
  await expect(
    createMeta({ ...app, fetch: fakeFetch([]).fetch }).publishFacebook({
      ...target,
      post: { text: "x", media: [mp4, jpeg] },
    }),
  ).rejects.toMatchObject({ code: "invalid_request", detail: "media_mixed" });
});

test("Instagram: a video alone is a reel, in a carousel a video item, in a story a story", async () => {
  const ready = { body: { status_code: "FINISHED" } };
  const reel = fakeFetch([
    { body: { id: "C1" } },
    ready,
    { body: { id: "M1" } },
    { body: { permalink: "https://www.instagram.com/reel/x/" } },
  ]);
  const published = await createMeta({ ...app, fetch: reel.fetch }).publishInstagram({
    ...target,
    post: { text: "Visite", media: [{ ...mp4, alt: "ignored" }] },
  });
  const sentReel = new URLSearchParams(reel.sent[0]?.body);
  expect(Object.fromEntries(sentReel)).toEqual({
    video_url: "https://files.test/a.mp4",
    media_type: "REELS",
    share_to_feed: "true",
    caption: "Visite",
    access_token: "PAGE",
  });
  expect(published.url).toBe("https://www.instagram.com/reel/x/");

  const image = { ...jpeg, url: "https://files.test/a.jpg" };
  const carousel = fakeFetch([
    { body: { id: "C1" } },
    ready,
    { body: { id: "C2" } },
    ready,
    { body: { id: "C3" } },
    ready,
    { body: { id: "M1" } },
    { body: {} },
  ]);
  await createMeta({ ...app, fetch: carousel.fetch }).publishInstagram({
    ...target,
    post: { text: "", media: [mp4, image] },
  });
  expect(new URLSearchParams(carousel.sent[0]?.body).get("media_type")).toBe("VIDEO");
  expect(new URLSearchParams(carousel.sent[0]?.body).get("is_carousel_item")).toBe("true");

  const story = fakeFetch([{ body: { id: "C1" } }, ready, { body: { id: "M1" } }, { body: {} }]);
  await createMeta({ ...app, fetch: story.fetch }).publishInstagram({
    ...target,
    post: { text: "ignored", media: [mp4] },
    format: "story",
  });
  expect(Object.fromEntries(new URLSearchParams(story.sent[0]?.body))).toEqual({
    video_url: "https://files.test/a.mp4",
    media_type: "STORIES",
    access_token: "PAGE",
  });
});

test("Facebook: a video story is opened, fetched by Facebook, then published", async () => {
  const { fetch, sent } = fakeFetch([
    { body: { video_id: "77", upload_url: "https://rupload.test/77" } },
    { body: { success: true } },
    { body: { success: true, post_id: "555" } },
  ]);
  const published = await createMeta({ ...app, fetch }).publishFacebook({
    ...target,
    post: { text: "ignored", media: [mp4] },
    format: "story",
  });
  expect(new URLSearchParams(sent[0]?.body).get("upload_phase")).toBe("start");
  expect(sent[1]?.url).toBe("https://rupload.test/77");
  expect(sent[1]?.headers.get("authorization")).toBe("OAuth PAGE");
  expect(sent[1]?.headers.get("file_url")).toBe("https://files.test/a.mp4");
  expect(Object.fromEntries(new URLSearchParams(sent[2]?.body))).toEqual({
    access_token: "PAGE",
    video_id: "77",
    upload_phase: "finish",
  });
  expect(published).toEqual({ id: "555", url: null, warnings: [] });
});

test("Instagram: a reel can name its sound, a photo cannot", async () => {
  const ready = { body: { status_code: "FINISHED" } };
  const answers = () => [{ body: { id: "C1" } }, ready, { body: { id: "M1" } }, { body: {} }];
  const reel = fakeFetch(answers());
  await createMeta({ ...app, fetch: reel.fetch }).publishInstagram({
    ...target,
    post: { text: "", media: [mp4] },
    audioName: " Atelier ",
  });
  expect(new URLSearchParams(reel.sent[0]?.body).get("audio_name")).toBe("Atelier");
  const photo = fakeFetch(answers());
  await createMeta({ ...app, fetch: photo.fetch }).publishInstagram({
    ...target,
    post: { text: "x", media: [{ ...jpeg, url: "https://files.test/a.jpg" }] },
    audioName: "Atelier",
  });
  expect(new URLSearchParams(photo.sent[0]?.body).has("audio_name")).toBe(false);
});
