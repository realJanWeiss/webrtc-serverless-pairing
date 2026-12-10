# WebRTC Serverless Pairing

Pair two browsers over WebRTC without a signaling server. Your app shares an invite code and a reply code by QR code, copy and paste, or another channel. The library uses local ICE candidates for peers on the same local network.

## Pair two browsers

On the inviting browser, create an invite and put its `urlToken` in the link you share.

```js
import { createInvite } from 'webrtc-serverless-pairing'

const invite = await createInvite({ onMessage: console.log })
const inviteUrl = new URL(location.href)
inviteUrl.hash = invite.urlToken
// Share inviteUrl with the other browser.

// Once the other browser's reply QR code is scanned:
const peer = await invite.acceptAnswer(scannedReply)
peer.send('Hello from the inviter')
```

On the answering browser, read the invite token from the link and display the reply as a QR code before waiting for the connection.

```js
import { answerInvite } from 'webrtc-serverless-pairing'

const inviteToken = location.hash.slice(1)
const answer = await answerInvite(inviteToken, { onMessage: console.log })
// Pass answer.qrText to your QR generator.

const peer = await answer.waitForPeer()
peer.send('Hello from the answerer')
```

Both invites and replies expose `urlToken` for links or copying and `qrText` for plain-text QR codes. `answerInvite()` and `acceptAnswer()` accept either representation. Use Alphanumeric mode when rendering `qrText` to get the smaller QR size. To make a phone's camera open the app, render the full invite URL as the QR instead.

Use `cancel()` on the invite or answer while pairing and `peer.close()` after the connection opens. Pass an `AbortSignal` to `createInvite()` or `answerInvite()` to cancel setup, or pass `onLost` to handle an unexpected disconnect after the connection opens.

## Send messages

`peer.send()` accepts strings and uses the reliable channel by default. To send updates over an unreliable channel, set the same `unreliableChannel` label on both browsers and call `peer.send(message, 'unreliable')`. That call uses the reliable channel until the unreliable channel opens or whenever it is unavailable.

| Result         | Meaning                                                                         |
| -------------- | ------------------------------------------------------------------------------- |
| `queued`       | The browser accepted the message into its send buffer.                          |
| `dropped`      | The unreliable channel already has buffered data or could not queue the update. |
| `backpressure` | The reliable channel's send buffer is busy.                                     |
| `not-open`     | The connection or data channel is no longer open.                               |
| `too-large`    | The message exceeds the data channel's size limit.                              |

## Development

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm fmt:check
pnpm test
npm pack --dry-run
```

Run `pnpm fmt` to apply formatting.

The TypeScript compiler emits ESM and declarations into `dist/`. Tests import the package through its public export. The `prepack` script builds the distribution before npm packs the compiled files, package metadata, and README.

Run the browser smoke test with Playwright's headless Chromium. It pairs two isolated browser contexts on the same machine and verifies message delivery in both directions.

```sh
pnpm exec playwright install --only-shell chromium
pnpm test:browser
```
