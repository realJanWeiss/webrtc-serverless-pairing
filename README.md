# WebRTC Serverless Pairing

Pair two browsers over WebRTC without signaling server. The library produces an invite and a reply that your app can share by QR code, copy and paste, or any other channel.

## Pair two browsers

On the inviting browser, create an invite and share its code.

```js
import { createInvite } from 'webrtc-serverless-pairing'

const invite = await createInvite({ onMessage: console.log })
// Share invite.code with the other browser.

// Once the other browser sends its reply:
const peer = await invite.acceptAnswer(replyCode)
peer.send('Hello from the inviter')
```

On the answering browser, create a reply from the invitation and share the reply code before waiting for the connection.

```js
import { answerInvite } from 'webrtc-serverless-pairing'

const answer = await answerInvite(inviteCode, { onMessage: console.log })
// Share answer.code with the inviting browser.

const peer = await answer.waitForPeer()
peer.send('Hello from the answerer')
```

Use `cancel()` on the invite or answer while pairing and `peer.close()` after the connection opens. Messages are strings. The library gathers local ICE candidates without STUN or TURN and is intended for peers on the same local network.

## Development

```sh
pnpm install --frozen-lockfile
pnpm test
npm pack --dry-run
```

The TypeScript compiler emits ESM and declarations into `dist/`. The `prepack` script builds the distribution, and npm includes the compiled files, package metadata, and this README.
