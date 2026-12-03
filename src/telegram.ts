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
export const TELEGRAM_LIMITS: Limits = { textMaxLength: 4096 };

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
    parameters: Record<string, unknown>,
    on400: SdkErrorCode = "invalid_request",
  ): Promise<unknown> {
    const response = await send("telegram", options, `${base}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(parameters),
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

    /** Publishes a text message, sent as plain text (no formatting syntax to escape). */
    async publish(input: {
      accountId: string;
      handle?: string | null;
      post: PostInput;
    }): Promise<Published> {
      const issue = validatePost(TELEGRAM_LIMITS, input.post)[0];
      if (issue) throw new SdkError("telegram", "invalid_request", { detail: issue.code });
      const message = asRecord(
        await call("sendMessage", { chat_id: input.accountId, text: input.post.text.trim() }),
      );
      const id = String(message.message_id);
      // Public chats have t.me/<name>/<message> links (Telegram's convention, not in the API docs).
      return { id, url: input.handle ? `https://t.me/${input.handle}/${id}` : null };
    },

    /** Makes the bot leave a chat, when a channel is disconnected. */
    async leave(chatId: string): Promise<void> {
      await call("leaveChat", { chat_id: chatId });
    },
  };
}

export type Telegram = ReturnType<typeof createTelegram>;
