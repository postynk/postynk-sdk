import { expect, test } from "bun:test";
import {
  NETWORK_LIMITS,
  SdkError,
  createLinkedIn,
  createTelegram,
  createTikTok,
  createYouTube,
  validatePost,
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
    const down = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof globalThis.fetch;
    const error = await create(down)
      .publish("Bonjour")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SdkError);
    expect(error).toMatchObject({ code: "unavailable", retryable: true, network });
  });
}

test("a video-only network refuses a text alone, an image, or two videos", () => {
  const image = { ...video, type: "image" as const, mime: "image/jpeg" };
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
