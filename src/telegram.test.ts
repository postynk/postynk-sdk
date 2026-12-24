import { expect, test } from "bun:test";
import { createTelegram, parseChatReference } from "./telegram.ts";
import { fakeFetch } from "./testing.ts";

const ok = (result: unknown) => ({ body: { ok: true, result } });
const ko = (error_code: number, parameters?: object) => ({
  status: error_code,
  body: { ok: false, error_code, description: "refused", ...(parameters ? { parameters } : {}) },
});

test("what people type becomes a chat id, invitation links are refused", () => {
  expect(parseChatReference(" @atelierkoffi ")).toBe("@atelierkoffi");
  expect(parseChatReference("https://t.me/atelierkoffi/")).toBe("@atelierkoffi");
  expect(parseChatReference("atelier_koffi")).toBe("@atelier_koffi");
  expect(parseChatReference("-1001234567890")).toBe("-1001234567890");
  expect(parseChatReference("https://t.me/+AbCdEf123")).toBeNull();
  expect(parseChatReference("ab")).toBeNull();
});

test("a channel becomes an account with its numeric id", async () => {
  const { fetch, sent } = fakeFetch([
    ok({ id: -1001, type: "channel", title: "Atelier Koffi, infos", username: "atelierkoffi" }),
  ]);
  const account = await createTelegram({ botToken: "1:T", fetch }).getAccount("@atelierkoffi");
  expect(sent[0]?.url).toBe("https://api.telegram.org/bot1:T/getChat");
  expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({ chat_id: "@atelierkoffi" });
  expect(account).toEqual({
    network: "telegram",
    id: "-1001",
    kind: "channel",
    name: "Atelier Koffi, infos",
    handle: "atelierkoffi",
    avatarUrl: null,
  });
});

test("an unknown chat and a private conversation are both 'not found'", async () => {
  const unknown = fakeFetch([ko(400)]);
  await expect(
    createTelegram({ botToken: "1:T", fetch: unknown.fetch }).getAccount("@nobody"),
  ).rejects.toMatchObject({ code: "not_found" });
  const personal = fakeFetch([ok({ id: 5, type: "private" })]);
  await expect(
    createTelegram({ botToken: "1:T", fetch: personal.fetch }).getAccount("5"),
  ).rejects.toMatchObject({ code: "not_found" });
});

test("a question left without answer posts nothing: it may be asked again", async () => {
  const { fetch } = fakeFetch([new DOMException("The operation timed out.", "TimeoutError")]);
  await expect(
    createTelegram({ botToken: "1:T", fetch }).getAccount("@atelierkoffi"),
  ).rejects.toMatchObject({ code: "unavailable", retryable: true });
});

test("publishing in a channel needs an administrator allowed to post", async () => {
  const channel = { id: "-1001", kind: "channel" } as const;
  const check = (member: object) => {
    const { fetch } = fakeFetch([ok({ id: 77, username: "PostynkBot" }), ok(member)]);
    return createTelegram({ botToken: "1:T", fetch }).assertCanPublish(channel);
  };
  await expect(
    check({ status: "administrator", can_post_messages: true }),
  ).resolves.toBeUndefined();
  await expect(check({ status: "administrator", can_post_messages: false })).rejects.toMatchObject({
    code: "permission_denied",
  });
  await expect(check({ status: "left" })).rejects.toMatchObject({ code: "permission_denied" });
  // In a group, being a member is enough.
  const { fetch } = fakeFetch([ok({ id: 77 }), ok({ status: "member" })]);
  await expect(
    createTelegram({ botToken: "1:T", fetch }).assertCanPublish({ id: "-5", kind: "group" }),
  ).resolves.toBeUndefined();
});

test("publishing sends plain text and returns the public link when there is one", async () => {
  const { fetch, sent } = fakeFetch([ok({ message_id: 12 })]);
  const published = await createTelegram({ botToken: "1:T", fetch }).publish({
    accountId: "-1001",
    handle: "atelierkoffi",
    post: { text: " Promo *-20 %* _ce soir_ " },
  });
  expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({
    chat_id: "-1001",
    text: "Promo *-20 %* _ce soir_",
  });
  expect(published).toEqual({
    id: "12",
    url: "https://t.me/atelierkoffi/12",
    warnings: [],
  });
});

test("a link button and the place of the link preview travel with the message", async () => {
  const { fetch, sent } = fakeFetch([ok({ message_id: 3 })]);
  const telegram = createTelegram({ botToken: "1:T", fetch });
  await telegram.publish({
    accountId: "-1001",
    post: { text: "Inscriptions ouvertes https://exemple.com" },
    linkPreviewAbove: true,
    button: { text: " S’inscrire ", url: "https://exemple.com/atelier" },
  });
  expect(JSON.parse(sent[0]?.body ?? "{}")).toEqual({
    chat_id: "-1001",
    text: "Inscriptions ouvertes https://exemple.com",
    link_preview_options: { show_above_text: true },
    reply_markup: {
      inline_keyboard: [[{ text: "S’inscrire", url: "https://exemple.com/atelier" }]],
    },
  });
  // A button that is not a web link is refused before anything is sent.
  await expect(
    telegram.publish({
      accountId: "-1001",
      post: { text: "Bonjour" },
      button: { text: "Voir", url: "javascript:alert(1)" },
    }),
  ).rejects.toMatchObject({ code: "invalid_request", detail: "button_invalid" });
  expect(sent).toHaveLength(1);
});

test("error codes become typed errors, with the wait asked by Telegram", async () => {
  const cases = [
    [ko(401), "configuration", undefined],
    [ko(403), "permission_denied", undefined],
    [ko(429, { retry_after: 7 }), "rate_limited", 7],
    [ko(400), "invalid_request", undefined],
    // A server error says nothing about the message: it may be out.
    [ko(502), "interrupted", undefined],
  ] as const;
  for (const [answer, code, retryAfterSeconds] of cases) {
    const { fetch } = fakeFetch([answer]);
    const error = await createTelegram({ botToken: "1:T", fetch })
      .publish({ accountId: "-1001", post: { text: "Bonjour" } })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code, retryAfterSeconds, network: "telegram" });
  }
});
