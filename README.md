# @postynk/sdk

Connect social accounts and publish posts, **one network at a time**. Each network is written
from its official documentation (the date it was read is at the top of its file), behind one
contract: the same account shape, the same limits, the same typed errors.

| Network   | Connects                                | Publishes                              | Notes                                                           |
| --------- | --------------------------------------- | -------------------------------------- | --------------------------------------------------------------- |
| LinkedIn  | A member profile, or company Pages      | Text, images, one video, first comment | Pages need the vetted Community Management API product          |
| Telegram  | A channel or a group, through a bot     | Text, photos, videos, albums           | Public chats by `@name`, any chat by numeric id                 |
| Facebook  | Pages, through Facebook Login           | Text, images, one video, first comment | Stories hold one photo or one video                             |
| Instagram | Professional accounts linked to a Page  | Images, reels, carousels, stories      | Every file needs a public address Instagram can fetch           |
| YouTube   | The person's own channel (Google OAuth) | One video, title and privacy           | Refresh tokens last 7 days while the Google app is in "Testing" |
| TikTok    | A creator profile (Login Kit, OAuth v2) | One video, direct post                 | Private accounts and "only me" until TikTok has audited the app |

A video kept on your server goes to TikTok by its `url`, as TikTok asks: TikTok fetches it there, so
the domain must be verified in TikTok's portal and the address must not redirect. A video without a
`url` is uploaded.

## Use

```ts
import { createLinkedIn, createTelegram, SdkError } from "@postynk/sdk";

const linkedin = createLinkedIn({ clientId, clientSecret });
const url = linkedin.authorizationUrl({ redirectUri, state }); // send the member there
const tokens = await linkedin.exchangeCode({ code, redirectUri }); // when they come back
const account = await linkedin.getAccount(tokens.accessToken);
await linkedin.publish({ accessToken: tokens.accessToken, accountId: account.id, post: { text } });

const telegram = createTelegram({ botToken });
const channel = await telegram.getAccount("@mychannel");
await telegram.assertCanPublish(channel); // sends nothing
await telegram.publish({ accountId: channel.id, handle: channel.handle, post: { text } });
```

When a person disconnects their account, YouTube and TikTok want the app to withdraw the agreement
too: `revoke(accessToken)`, with a token that still works (`refresh` gives one). The whole agreement
ends, not one token; at Google, everything the person allowed to the app's Google Cloud project. Call
it once nothing else uses the account.

Every failure is an `SdkError` with a `code` the app can act on (`auth_expired`,
`permission_denied`, `not_found`, `invalid_request`, `rate_limited`, `unavailable`,
`configuration`, `interrupted`), `retryable`, and `retryAfterSeconds` when the network says how long
to wait. `detail` holds the network's own message, for logs only.

`interrupted` means that the call that makes the post public got no clear answer: too late, cut, or
a server error. The post may be out, so it is not `retryable`: look on the network first. A post
that never left (connection refused, no network) is `unavailable`, and may go again.

Tokens and bot tokens are secrets: store them encrypted, never send them to a browser. The SDK
keeps nothing and logs nothing.

## Develop

```bash
bun install
bun run check   # format, types, tests, build
```

Tests never call a real network: `src/testing.ts` scripts the HTTP answers, and
`src/contract.test.ts` holds what every network must honour. To add a network: read its official
documentation today, write `src/<network>.ts` with the sources and the date at the top, add it
to the contract tests.

## Licence

MIT. Written from the networks' public documentation; no code from other projects.
