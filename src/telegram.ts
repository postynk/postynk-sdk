/*
 * Telegram, written from the official Bot API documentation read on 2026-12-03
 * (https://core.telegram.org/bots/api, Bot API 10.5 of 2026-11-22, and /bots/faq).
 * No OAuth here: the app owns one bot (created with @BotFather); people add it to their
 * channel or group as an administrator, and the bot publishes.
 * Errors are read from `error_code` only: the documentation does not fix their wording.
 */
import { SdkError, type SdkErrorCode } from "./errors.ts";
import { asRecord, asString, send } from "./http.ts";
import {
  validatePost,
  type Account,
  type ClientOptions,
  type Limits,
  type PostInput,
  type Published,
} from "./types.ts";

export type TelegramOptions = ClientOptions & {
  /** The bot's token, from @BotFather. It gives full control of the bot: keep it server-side. */
  botToken: string;
  /** Override the host (tests and local sandboxes only). */
  apiBaseUrl?: string;
};

/** sendMessage: "1-4096 characters after entities parsing". */
export const TELEGRAM_LIMITS: Limits = {
  textMaxLength: 4096,
  // sendPhoto / sendVideo: caption "0-1024 characters after entities parsing".
  captionMaxLength: 1024,
  // sendMediaGroup: "must include 2-10 items".
  mediaMaxCount: 10,
  // "Sending files": 10 MB for photos, 50 MB for other files, by multipart upload.
  imageMaxBytes: 10 * 1024 * 1024,
  videoMaxBytes: 50 * 1024 * 1024,
};

/** What a post does in the chat besides appearing. All optional; defaults are Telegram's. */
export type TelegramPublishOptions = {
  /** False sends silently (`disable_notification`). */
  notify?: boolean;
  /** False hides link previews (`link_preview_options.is_disabled`); text-only messages. */
  linkPreview?: boolean;
  /** True forbids forwarding and saving (`protect_content`). */
  protect?: boolean;
  /** True pins the message; needs `can_edit_messages` (channel) or `can_pin_messages` (group). */
  pin?: boolean;
  /** True shows the link preview above the text (`link_preview_options.show_above_text`). */
  linkPreviewAbove?: boolean;
  /** True hides photos and videos until tapped (`has_spoiler`). */
  spoiler?: boolean;
  /** True shows the text above the photo or video (`show_caption_above_media`). */
  captionAbove?: boolean;
  /**
   * A button under the message that opens a link (`reply_markup.inline_keyboard`). Albums
   * cannot carry one: it is then left out and reported as the warning "button_unsupported".
   */
  button?: { text: string; url: string };
};

/** A button needs a label and a web address; anything else is refused before sending. */
function inlineKeyboard(button: TelegramPublishOptions["button"]) {
  if (!button) return null;
  const text = button.text.trim();
  if (!text || text.length > 64 || !/^https?:\/\/\S+$/i.test(button.url.trim())) {
    throw new SdkError("telegram", "invalid_request", { detail: "button_invalid" });
  }
  return { inline_keyboard: [[{ text, url: button.url.trim() }]] };
}

/**
 * What a person types to name their chat: "@name", "name", "t.me/name" or a numeric id.
 * Returns the `chat_id` the Bot API expects, or null when it cannot be one (invitation links
 * of private chats cannot be resolved by a bot).
 */
export function parseChatReference(input: string): string | null {
  const value = input.trim();
  if (/^-?\d{5,}$/.test(value)) return value;
  const name = value
    .replace(/^https?:\/\//i, "")
    .replace(/^(t\.me|telegram\.me)\//i, "")
    .replace(/^@/, "")
    .replace(/\/+$/, "");
  return /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(name) ? `@${name}` : null;
}

export function createTelegram(options: TelegramOptions) {
  const base = `${options.apiBaseUrl ?? "https://api.telegram.org"}/bot${options.botToken}`;
  const fileBase = `${options.apiBaseUrl ?? "https://api.telegram.org"}/file/bot${options.botToken}`;

  /** Calls one Bot API method; `on400` says what a refusal means for this method. */
  async function call(
    method: string,
    parameters: Record<string, unknown> | FormData,
    on400: SdkErrorCode = "invalid_request",
  ): Promise<unknown> {
    const form = parameters instanceof FormData;
    // Every "send…" method used here puts a message in the chat.
    const publishes = method.startsWith("send");
    const response = await send("telegram", { ...options, publishes }, `${base}/${method}`, {
      method: "POST",
      // Files travel as multipart/form-data (the runtime writes that header with its boundary).
      ...(form ? {} : { headers: { "content-type": "application/json" } }),
      body: form ? parameters : JSON.stringify(parameters),
    });
    const body = asRecord(response.body);
    if (body.ok === true) return body.result;
    const status = typeof body.error_code === "number" ? body.error_code : response.status;
    const detail = asString(body.description) ?? undefined;
    const retryAfter = asRecord(body.parameters).retry_after;
    const extra = {
      status,
      ...(detail ? { detail } : {}),
      ...(typeof retryAfter === "number" ? { retryAfterSeconds: retryAfter } : {}),
    };
    const code: SdkErrorCode =
      status === 401 || status === 404
        ? "configuration" // the bot token is wrong or was revoked
        : status === 403
          ? "permission_denied" // the bot was removed or may not write there
          : status === 429
            ? "rate_limited"
            : status === 400
              ? on400
              : status >= 500
                ? "unavailable"
                : "invalid_request";
    throw new SdkError("telegram", code, extra);
  }

  let bot: Promise<{ id: number; username: string | null }> | undefined;
  /** The bot itself; asked once, the answer never changes for a token. */
  function getBot() {
    bot ??= call("getMe", {}).then((result) => {
      const me = asRecord(result);
      return { id: Number(me.id), username: asString(me.username) };
    });
    bot.catch(() => {
      bot = undefined;
    });
    return bot;
  }

  return {
    id: "telegram" as const,
    limits: TELEGRAM_LIMITS,
    getBot,

    /** The channel or group behind a `chat_id` ("@name" or a number). */
    async getAccount(chatId: string): Promise<Account> {
      const chat = asRecord(await call("getChat", { chat_id: chatId }, "not_found"));
      const type = asString(chat.type);
      if (type !== "channel" && type !== "group" && type !== "supergroup") {
        // A private conversation with a person is not a place to publish to.
        throw new SdkError("telegram", "not_found", { detail: "not a channel or a group" });
      }
      return {
        network: "telegram",
        // The numeric id never changes; the @name can.
        id: String(chat.id),
        kind: type === "channel" ? "channel" : "group",
        name: asString(chat.title) ?? "Telegram",
        handle: asString(chat.username),
        avatarUrl: null,
      };
    },

    /**
     * Checks that the bot may publish in a chat, without sending anything: administrator
     * with the "post messages" right in a channel, member or administrator in a group.
     * Throws `permission_denied` otherwise.
     */
    async assertCanPublish(account: Pick<Account, "id" | "kind">): Promise<void> {
      const me = await getBot();
      const member = asRecord(
        await call("getChatMember", { chat_id: account.id, user_id: me.id }, "permission_denied"),
      );
      const status = asString(member.status);
      const allowed =
        account.kind === "channel"
          ? status === "creator" ||
            (status === "administrator" && member.can_post_messages === true)
          : status === "creator" || status === "administrator" || status === "member";
      if (!allowed)
        throw new SdkError("telegram", "permission_denied", { detail: `status ${status}` });
    },

    /** The chat's picture (640 px), or null. The address would expose the token, hence bytes. */
    async downloadAvatar(chatId: string): Promise<{ bytes: Uint8Array; type: string } | null> {
      const chat = asRecord(await call("getChat", { chat_id: chatId }, "not_found"));
      const fileId = asString(asRecord(chat.photo).big_file_id);
      if (!fileId) return null;
      const file = asRecord(await call("getFile", { file_id: fileId }, "not_found"));
      const path = asString(file.file_path);
      if (!path) return null;
      const doFetch = options.fetch ?? fetch;
      const response = await doFetch(`${fileBase}/${path}`, {
        signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
      }).catch(() => null);
      if (!response?.ok) return null;
      return { bytes: new Uint8Array(await response.arrayBuffer()), type: "image/jpeg" };
    },

    /**
     * Publishes a message, sent as plain text (no formatting syntax to escape): text alone,
     * one photo or video with the text as its caption, or an album of 2 to 10.
     */
    async publish(
      input: {
        accountId: string;
        handle?: string | null;
        post: PostInput;
      } & TelegramPublishOptions,
    ): Promise<Published> {
      const issue = validatePost(TELEGRAM_LIMITS, input.post)[0];
      if (issue) throw new SdkError("telegram", "invalid_request", { detail: issue.code });
      const text = input.post.text.trim();
      const media = input.post.media ?? [];
      const keyboard = inlineKeyboard(input.button);
      const warnings: string[] = [];
      const common = {
        chat_id: input.accountId,
        ...(input.notify === false ? { disable_notification: true } : {}),
        ...(input.protect === true ? { protect_content: true } : {}),
      };

      let sent: unknown;
      if (media.length === 0) {
        sent = await call("sendMessage", {
          ...common,
          text,
          ...(input.linkPreview === false
            ? { link_preview_options: { is_disabled: true } }
            : input.linkPreviewAbove === true
              ? { link_preview_options: { show_above_text: true } }
              : {}),
          ...(keyboard ? { reply_markup: keyboard } : {}),
        });
      } else {
        const form = new FormData();
        for (const [key, value] of Object.entries(common)) form.set(key, String(value));
        const file = (item: (typeof media)[number]) =>
          new File([item.bytes as BlobPart], item.name, { type: item.mime });
        const first = media[0];
        if (media.length === 1 && first) {
          if (text) form.set("caption", text);
          if (input.spoiler === true) form.set("has_spoiler", "true");
          if (input.captionAbove === true && text) form.set("show_caption_above_media", "true");
          if (keyboard) form.set("reply_markup", JSON.stringify(keyboard));
          form.set(first.type === "video" ? "video" : "photo", file(first));
          sent = await call(first.type === "video" ? "sendVideo" : "sendPhoto", form);
        } else {
          // An album: each file is a multipart field named by "attach://<name>"; the caption
          // of the first item is the one shown under the album.
          form.set(
            "media",
            JSON.stringify(
              media.map((item, index) => ({
                type: item.type === "video" ? "video" : "photo",
                media: `attach://file${index}`,
                ...(index === 0 && text ? { caption: text } : {}),
                ...(index === 0 && text && input.captionAbove === true
                  ? { show_caption_above_media: true }
                  : {}),
                ...(input.spoiler === true ? { has_spoiler: true } : {}),
              })),
            ),
          );
          media.forEach((item, index) => form.set(`file${index}`, file(item)));
          sent = await call("sendMediaGroup", form);
          if (keyboard) warnings.push("button_unsupported");
        }
      }

      const message = asRecord(Array.isArray(sent) ? sent[0] : sent);
      const id = String(message.message_id);
      if (input.pin === true) {
        // The message is out: a refused pin is reported, never thrown.
        await call("pinChatMessage", {
          chat_id: input.accountId,
          message_id: message.message_id,
          disable_notification: true,
        }).catch(() => warnings.push("pin_refused"));
      }
      // Public chats have t.me/<name>/<message> links (Telegram's convention, not in the API docs).
      return { id, url: input.handle ? `https://t.me/${input.handle}/${id}` : null, warnings };
    },

    /** Makes the bot leave a chat, when a channel is disconnected. */
    async leave(chatId: string): Promise<void> {
      await call("leaveChat", { chat_id: chatId });
    },
  };
}

export type Telegram = ReturnType<typeof createTelegram>;
