import { expect, test } from "bun:test";
import { createLinkedIn } from "./linkedin.ts";
import { createTelegram } from "./telegram.ts";
import { fakeFetch } from "./testing.ts";

const app = { clientId: "client", clientSecret: "secret" };
const photo = {
  type: "image" as const,
  bytes: new Uint8Array(8),
  mime: "image/jpeg",
  name: "a.jpg",
};
const video = { ...photo, type: "video" as const, mime: "video/mp4", name: "b.mp4" };
const ok = (result: unknown) => ({ body: { ok: true, result } });

test("LinkedIn: images are uploaded first, then referenced by the post", async () => {
  const upload = { body: { value: { uploadUrl: "https://up.test/1", image: "urn:li:image:1" } } };
  const upload2 = { body: { value: { uploadUrl: "https://up.test/2", image: "urn:li:image:2" } } };
  const created = { status: 201, headers: { "x-restli-id": "urn:li:share:7" } };
  const one = fakeFetch([upload, { status: 201 }, created]);
  await createLinkedIn({ ...app, fetch: one.fetch }).publish({
    accessToken: "AT",
    accountId: "urn:li:person:1",
    post: { text: "Photo", media: [photo] },
    visibility: "connections",
  });
  expect(one.sent.map((call) => `${call.method} ${call.url}`)).toEqual([
    "POST https://api.linkedin.com/rest/images?action=initializeUpload",
    "PUT https://up.test/1",
    "POST https://api.linkedin.com/rest/posts",
  ]);
  expect(one.sent[1]?.headers.get("authorization")).toBe("Bearer AT");
  expect(one.sent[1]?.body).toBe("bytes:8");
  const single = JSON.parse(one.sent[2]?.body ?? "{}");
  expect(single.content).toEqual({ media: { id: "urn:li:image:1" } });
  expect(single.isReshareDisabledByAuthor).toBe(false);
  expect(single.visibility).toBe("CONNECTIONS");

  const two = fakeFetch([upload, { status: 201 }, upload2, { status: 201 }, created]);
  await createLinkedIn({ ...app, fetch: two.fetch }).publish({
    accessToken: "AT",
    accountId: "urn:li:person:1",
    post: { text: "Photos", media: [{ ...photo, alt: " Deux mains qui cousent " }, photo] },
    allowReshare: false,
  });
  const album = JSON.parse(two.sent[4]?.body ?? "{}");
  expect(album.content).toEqual({
    multiImage: {
      images: [
        { id: "urn:li:image:1", altText: "Deux mains qui cousent" },
        { id: "urn:li:image:2" },
      ],
    },
  });
  expect(album.isReshareDisabledByAuthor).toBe(true);
});

test("LinkedIn: a video is refused before any call (not written yet)", async () => {
  const { fetch, sent } = fakeFetch([]);
  await expect(
    createLinkedIn({ ...app, fetch }).publish({
      accessToken: "AT",
      accountId: "urn:li:person:1",
      post: { text: "Vidéo", media: [video] },
    }),
  ).rejects.toMatchObject({ code: "invalid_request", detail: "video_unsupported" });
  expect(sent).toHaveLength(0);
});

test("LinkedIn: a first comment is posted under the post, as the member", async () => {
  const { fetch, sent } = fakeFetch([{ status: 201, body: { id: "c1" } }]);
  await createLinkedIn({ ...app, fetch }).comment({
    accessToken: "AT",
    accountId: "urn:li:person:1",
    postId: "urn:li:share:42",
    text: " Le lien est ici ",
  });
  expect(sent[0]?.url).toBe(
    "https://api.linkedin.com/rest/socialActions/urn%3Ali%3Ashare%3A42/comments",
  );
  expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({
    actor: "urn:li:person:1",
    object: "urn:li:share:42",
    message: { text: "Le lien est ici" },
  });
});

test("Telegram: options become parameters, and a refused pin is only a warning", async () => {
  const refused = {
    status: 400,
    body: { ok: false, error_code: 400, description: "not enough rights" },
  };
  const { fetch, sent } = fakeFetch([ok({ message_id: 3 }), refused]);
  const published = await createTelegram({ botToken: "1:T", fetch }).publish({
    accountId: "-1001",
    post: { text: "Bonjour https://exemple.com" },
    notify: false,
    linkPreview: false,
    protect: true,
    pin: true,
  });
  expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({
    chat_id: "-1001",
    disable_notification: true,
    protect_content: true,
    text: "Bonjour https://exemple.com",
    link_preview_options: { is_disabled: true },
  });
  expect(sent[1]?.url).toBe("https://api.telegram.org/bot1:T/pinChatMessage");
  expect(published).toEqual({ id: "3", url: null, warnings: ["pin_refused"] });
});

test("Telegram: one media goes with its caption, several go as an album", async () => {
  const one = fakeFetch([ok({ message_id: 4 })]);
  await createTelegram({ botToken: "1:T", fetch: one.fetch }).publish({
    accountId: "-1001",
    post: { text: "Légende", media: [photo] },
  });
  expect(one.sent[0]?.url).toBe("https://api.telegram.org/bot1:T/sendPhoto");
  expect(one.sent[0]?.body).toBe("form:chat_id,caption,photo");

  const album = fakeFetch([ok([{ message_id: 5 }, { message_id: 6 }])]);
  const published = await createTelegram({ botToken: "1:T", fetch: album.fetch }).publish({
    accountId: "-1001",
    post: { text: "Album", media: [photo, video] },
  });
  expect(album.sent[0]?.url).toBe("https://api.telegram.org/bot1:T/sendMediaGroup");
  expect(album.sent[0]?.body).toBe("form:chat_id,media,file0,file1");
  expect(published.id).toBe("5");
});

test("Telegram: a caption longer than 1024 characters is refused before any call", async () => {
  const { fetch, sent } = fakeFetch([]);
  await expect(
    createTelegram({ botToken: "1:T", fetch }).publish({
      accountId: "-1001",
      post: { text: "x".repeat(1025), media: [photo] },
    }),
  ).rejects.toMatchObject({ code: "invalid_request", detail: "text_too_long" });
  expect(sent).toHaveLength(0);
});
