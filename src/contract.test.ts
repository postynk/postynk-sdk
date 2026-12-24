import { expect, spyOn, test } from "bun:test";
import {
  NETWORK_LIMITS,
  SdkError,
  createLinkedIn,
  createMeta,
  createTelegram,
  createTikTok,
  createYouTube,
  validatePost,
  type MediaInput,
} from "./index.ts";
import { fakeFetch } from "./testing.ts";

const video = {
  type: "video" as const,
  bytes: new Uint8Array(8),
  mime: "video/mp4",
  name: "a.mp4",
};

/*
 * What every network must honour, whatever its API looks like. A new network is added to
 * `clients` and must pass without changing these tests.
 */
const clients = {
  linkedin: (fetch: typeof globalThis.fetch) => {
    const client = createLinkedIn({ clientId: "c", clientSecret: "s", fetch });
    return {
      client,
      publish: (text: string) =>
        client.publish({ accessToken: "AT", accountId: "urn:li:person:1", post: { text } }),
    };
  },
  telegram: (fetch: typeof globalThis.fetch) => {
    const client = createTelegram({ botToken: "1:T", fetch });
    return {
      client,
      publish: (text: string) => client.publish({ accountId: "-1001", post: { text } }),
    };
  },
  youtube: (fetch: typeof globalThis.fetch) => {
    const client = createYouTube({ clientId: "c", clientSecret: "s", fetch });
    return {
      client,
      publish: (text: string) =>
        client.publish({ accessToken: "AT", title: "Titre", post: { text, media: [video] } }),
    };
  },
  tiktok: (fetch: typeof globalThis.fetch) => {
    const client = createTikTok({ clientKey: "c", clientSecret: "s", fetch });
    return {
      client,
      publish: (text: string) =>
        client.publish({
          accessToken: "AT",
          accountId: "open-1",
          privacyLevel: "SELF_ONLY",
          post: { text, media: [video] },
        }),
    };
  },
};

/** What `fetch` throws for a failed connection: the code is on the error, or on its cause. */
const onBun = (code: string) => Object.assign(new TypeError(code), { code });
const onNode = (code: string) => new TypeError("fetch failed", { cause: onBun(code) });

for (const [network, create] of Object.entries(clients)) {
  test(`${network}: declares its id and its limits`, () => {
    const { client } = create(fakeFetch([]).fetch);
    expect(client.id as string).toBe(network);
    expect(client.limits).toBe(NETWORK_LIMITS[client.id]);
    expect(client.limits.textMaxLength).toBeGreaterThan(0);
  });

  test(`${network}: refuses an empty or too long post without calling the network`, async () => {
    const { fetch, sent } = fakeFetch([]);
    const { client, publish } = create(fetch);
    // A video can go without a text: only the networks that take text alone refuse an empty one.
    const empty = client.limits.videoOnly ? [] : ["", "   "];
    for (const text of [...empty, "x".repeat(client.limits.textMaxLength + 1)]) {
      const error = await publish(text).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SdkError);
      expect(error).toMatchObject({ code: "invalid_request", retryable: false });
    }
    expect(sent).toHaveLength(0);
  });

  test(`${network}: an unreachable network is a retryable error, never a raw exception`, async () => {
    const error = await create(fakeFetch([onBun("ECONNREFUSED")]).fetch)
      .publish("Bonjour")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SdkError);
    expect(error).toMatchObject({ code: "unavailable", retryable: true, network });
  });
}

type Fetch = typeof globalThis.fetch;
const image = { ...video, type: "image" as const, mime: "image/jpeg" };
const hosted = (media: MediaInput) => ({ ...media, url: "https://app.test/1" });
const onTelegram = (media: MediaInput[]) => (fetch: Fetch) =>
  createTelegram({ botToken: "1:T", fetch }).publish({
    accountId: "-1001",
    post: { text: "Bonjour", media },
  });
const onFacebook = (media: MediaInput[], format?: "story") => (fetch: Fetch) =>
  createMeta({ appId: "a", appSecret: "s", fetch }).publishFacebook({
    accessToken: "PAGE",
    accountId: "134",
    post: { text: "Bonjour", media },
    format,
  });
const onLinkedIn = (media: MediaInput[]) => (fetch: Fetch) =>
  createLinkedIn({ clientId: "c", clientSecret: "s", fetch }).publish({
    accessToken: "AT",
    accountId: "urn:li:person:1",
    post: { text: "Bonjour", media },
  });
const onTikTok = (media: MediaInput) => (fetch: Fetch) =>
  createTikTok({ clientKey: "c", clientSecret: "s", fetch }).publish({
    accessToken: "AT",
    accountId: "open-1",
    privacyLevel: "SELF_ONLY",
    post: { text: "", media: [media] },
  });

/*
 * Every way to publish: what the network answers before the call that makes the post public,
 * then the publication itself. A new network adds its own here.
 */
const uploaded = { body: { id: "9" } };
const publications = {
  "telegram, text": { before: [], publish: onTelegram([]) },
  "telegram, photo": { before: [], publish: onTelegram([image]) },
  "telegram, video": { before: [], publish: onTelegram([video]) },
  "telegram, album": { before: [], publish: onTelegram([image, video]) },
  "facebook, text": { before: [], publish: onFacebook([]) },
  "facebook, photo": { before: [], publish: onFacebook([image]) },
  "facebook, photos": { before: [uploaded, uploaded], publish: onFacebook([image, image]) },
  "facebook, video": { before: [], publish: onFacebook([video]) },
  "facebook, photo story": { before: [uploaded], publish: onFacebook([image], "story") },
  "facebook, video story": {
    before: [{ body: { video_id: "9", upload_url: "https://up.test/1" } }, { body: {} }],
    publish: onFacebook([video], "story"),
  },
  "instagram, photo": {
    before: [uploaded, { body: { status_code: "FINISHED" } }],
    publish: (fetch: Fetch) =>
      createMeta({ appId: "a", appSecret: "s", fetch }).publishInstagram({
        accessToken: "PAGE",
        accountId: "17",
        post: { text: "Bonjour", media: [hosted(image)] },
      }),
  },
  "linkedin, text": { before: [], publish: onLinkedIn([]) },
  "linkedin, photo": {
    before: [
      { body: { value: { uploadUrl: "https://up.test/1", image: "urn:li:image:1" } } },
      { status: 201 },
    ],
    publish: onLinkedIn([image]),
  },
  "youtube, video": {
    before: [{ headers: { location: "https://up.test/1" } }],
    publish: (fetch: Fetch) => clients.youtube(fetch).publish("Bonjour"),
  },
  "tiktok, video at its address": { before: [], publish: onTikTok(hosted(video)) },
  "tiktok, video in six chunks": {
    before: [
      { body: { data: { publish_id: "p", upload_url: "https://up.test/1" } } },
      ...Array.from({ length: 5 }, () => ({ status: 206 })),
    ],
    publish: onTikTok({ ...video, bytes: new Uint8Array(65 * 1024 * 1024) }),
  },
} satisfies Record<
  string,
  { before: Parameters<typeof fakeFetch>[0]; publish: (fetch: Fetch) => Promise<unknown> }
>;

const late = new DOMException("The operation timed out.", "TimeoutError");

for (const [way, { before, publish }] of Object.entries(publications)) {
  test(`${way}: without a clear answer the post may be out, so it never goes again`, async () => {
    const doubts = [
      late,
      onBun("ECONNRESET"),
      onNode("UND_ERR_SOCKET"),
      { status: 500, body: {} },
      { status: 504, body: "Gateway Timeout" },
    ];
    for (const doubt of doubts) {
      const { fetch, sent } = fakeFetch([...before, doubt]);
      const error = await publish(fetch).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SdkError);
      expect(error).toMatchObject({ code: "interrupted", retryable: false });
      expect(sent).toHaveLength(before.length + 1);
    }
  });

  test(`${way}: a post that never left, or whose files did not, may go again`, async () => {
    const safe = [
      [...before, onBun("ECONNREFUSED")],
      [...before, onNode("ECONNREFUSED")],
      ...before.map((_, index) => [...before.slice(0, index), late]),
    ];
    for (const answers of safe) {
      const { fetch, sent } = fakeFetch(answers);
      const error = await publish(fetch).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "unavailable", retryable: true });
      expect(sent).toHaveLength(answers.length);
    }
  });
}

test("the call that publishes waits longer for its answer, since it is not tried again", async () => {
  const { before, publish } = publications["linkedin, photo"];
  const { fetch } = fakeFetch([
    ...before,
    { status: 201, headers: { "x-restli-id": "urn:li:share:1" } },
  ]);
  const timeout = spyOn(AbortSignal, "timeout");
  await publish(fetch);
  expect(timeout.mock.calls).toEqual([[15_000], [15_000], [60_000]]);
  timeout.mockRestore();
});

test("an answer that stops halfway, or accepts a post without naming it, is no clear answer", async () => {
  const halfway = (async () =>
    new Response(new ReadableStream({ start: (body) => body.error(late) }))) as unknown as Fetch;
  await expect(publications["telegram, text"].publish(halfway)).rejects.toMatchObject({
    code: "interrupted",
  });
  const nameless = [
    ["facebook, text", 200],
    ["facebook, video", 200],
    ["facebook, photo story", 200],
    ["instagram, photo", 200],
    ["linkedin, text", 201],
    ["youtube, video", 200],
    ["tiktok, video at its address", 200],
  ] as const;
  for (const [way, status] of nameless) {
    const { before, publish } = publications[way];
    const { fetch } = fakeFetch([...before, { status, body: {} }]);
    await expect(publish(fetch)).rejects.toMatchObject({ code: "interrupted" });
  }
});

test("a video-only network refuses a text alone, an image, or two videos", () => {
  for (const media of [[], [image], [video, video]]) {
    expect(validatePost(NETWORK_LIMITS.tiktok, { text: "Bonjour", media })).toContainEqual({
      code: "video_required",
    });
  }
  expect(validatePost(NETWORK_LIMITS.youtube, { text: "", media: [video] })).toEqual([]);
});

test("limits count characters the way people do", () => {
  const limits = { ...NETWORK_LIMITS.telegram, textMaxLength: 3 };
  expect(validatePost(limits, { text: "🎉🎉🎉" })).toEqual([]);
  expect(validatePost(limits, { text: "abcd" })).toEqual([{ code: "text_too_long", limit: 3 }]);
});
