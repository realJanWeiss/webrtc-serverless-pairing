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

### Retries and timeouts

If the inviter receives a malformed reply or one meant for another invite, call `acceptAnswer()` again with a corrected code. Once the browser accepts an answer, the invite is spent, even if the connection times out. Create a fresh invite to start over.

The inviter waits up to 20 seconds after applying an answer. The answering browser waits up to 120 seconds from the time it creates the reply, including the time spent sharing it. Pass `connectionTimeoutMs` on either side to override that side's deadline. Gathering local ICE candidates has a separate 12-second limit.

## Send messages

`peer.send()` accepts strings and sends them in order on the default reliable channel. The other browser receives them through the `onMessage` option passed during pairing. Use it for messages such as a chat message or a game move.

| Result         | Meaning                                                                |
| -------------- | ---------------------------------------------------------------------- |
| `queued`       | The browser accepted the message into its send buffer.                 |
| `dropped`      | An unreliable channel has buffered data or could not queue the update. |
| `backpressure` | The reliable channel's send buffer is busy.                            |
| `not-open`     | The selected channel is still opening, closing, or closed.             |
| `too-large`    | The message exceeds the data channel's size limit.                     |

## Open a named channel

After pairing, either browser can call `await peer.openChannel(name, options)` to open a separate bidirectional channel. Each call creates its own channel, even when two channels share a name. Names must be nonempty. The name `webrtc-pairing` is reserved for the default channel.

Register `onChannel` in `createInvite()` or `answerInvite()` to receive channels opened by the other browser. Set `channel.onMessage` inside that callback to receive the first message. When opening a channel yourself, pass `onMessage` to `openChannel()` to register it before the channel opens. Incoming channels are closed automatically if `onChannel` is omitted. Inside the callback, use `channel.close()` to decline a channel. `openChannel()` resolves when the transport opens the channel, so a decline can surface as a rejection or as a close soon after opening.

`openChannel()` rejects with `channel-failed` if the channel closes or reports an error before opening, or with `channel-timeout` if opening takes more than 20 seconds.

Named channels use reliable, ordered delivery by default. Set `delivery: 'unreliable'` for frequent updates where each new value replaces the previous one. Unreliable messages can arrive out of order and the browser skips retransmission. Both channel types use the send results above. `channel.close()` closes that stream, and `peer.close()` closes every stream. Use `channel.onClose` to clean up when either side closes the channel.

### Share a cursor position

On the receiving browser, pass `cursorOptions` to `createInvite()` or `answerInvite()`. Use a sequence number to ignore stale positions that arrive out of order.

```js
const cursorOptions = {
  onChannel(channel) {
    if (channel.name !== 'cursor') {
      channel.close()
      return
    }

    let latestSequence = 0
    channel.onMessage = data => {
      const { seq, x, y } = JSON.parse(data)
      if (seq <= latestSequence) return

      latestSequence = seq
      console.log('Remote cursor position', x, y)
    }
  },
}
```

On the sending browser, open the channel after `acceptAnswer()` or `waitForPeer()` returns a `peer`.

```js
const cursor = await peer.openChannel('cursor', { delivery: 'unreliable' })
let sequence = 0

function sendPosition({ clientX: x, clientY: y }) {
  // The next pointer move replaces any update that could not be queued.
  cursor.send(JSON.stringify({ seq: ++sequence, x, y }))
}

window.addEventListener('pointermove', sendPosition)
cursor.onClose = () => window.removeEventListener('pointermove', sendPosition)
```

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

The entry point in `src/index.ts` controls invitation use and retries. `pairing-code.ts` handles both wire formats and SDP compression. `pairing-connection.ts` owns the WebRTC connection from setup through shutdown. `channels.ts` handles delivery and named channels. Both connection and channel setup use `wait.ts` to clean up timers and listeners on completion, failure, or cancellation.

Run the browser smoke test with Playwright's headless Chromium. It pairs two isolated browser contexts on the same machine and verifies that both peers can open channels, exchange messages, and close individual channels.

```sh
pnpm exec playwright install --only-shell chromium
pnpm test:browser
```
