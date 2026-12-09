import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerInvite, createInvite } from 'webrtc-serverless-pairing'

const sdp =
  'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 1 127.0.0.1 9 typ host\r\n'

function mockConnections(t) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection')
  const connections = []
  globalThis.RTCPeerConnection = class extends EventTarget {
    iceGatheringState = 'complete'
    channels = []
    closed = false

    constructor() {
      super()
      connections.push(this)
    }

    createDataChannel(label) {
      const channel = {
        label,
        readyState: 'connecting',
        bufferedAmount: 0,
        messages: [],
        send(data) {
          if (data.length > 16) throw new TypeError('Message exceeds the negotiated size')
          this.messages.push(data)
        },
        open() {
          this.readyState = 'open'
          this.onopen?.()
        },
      }
      this.channels.push(channel)
      return channel
    }

    async setLocalDescription() {
      this.localDescription = {
        type: this.remoteDescription?.type === 'offer' ? 'answer' : 'offer',
        sdp,
      }
    }
    async setRemoteDescription(description) {
      this.remoteDescription = description
    }
    close() {
      this.closed = true
    }
  }
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'RTCPeerConnection', original)
    else delete globalThis.RTCPeerConnection
  })
  return connections
}

test('invitations are independent and consume one valid answer after allowing retries', async t => {
  const connections = mockConnections(t)
  const [first, second] = await Promise.all([createInvite(), createInvite()])
  t.after(() => {
    first.cancel()
    second.cancel()
  })
  const [firstId] = first.code.split('.')
  const [secondId] = second.code.split('.')
  assert.notEqual(firstId, secondId)
  const answer = await answerInvite(first.code)
  t.after(answer.cancel)
  assert.equal(connections[0].localDescription.type, 'offer')
  assert.equal(connections[2].localDescription.type, 'answer')
  await assert.rejects(second.acceptAnswer(answer.code), { code: 'wrong-invite' })
  await assert.rejects(first.acceptAnswer(`${firstId}.invalid`), { code: 'invalid-code' })

  const { promise: connecting, resolve: onConnecting } = Promise.withResolvers()
  const opening = first.acceptAnswer(answer.code, { onConnecting })
  await assert.rejects(first.acceptAnswer(answer.code), { code: 'answer-in-progress' })
  await connecting
  await assert.rejects(first.acceptAnswer(answer.code), { code: 'invite-used' })
  assert.equal(connections[0].remoteDescription.type, 'answer')
  assert.equal(connections[0].channels[0].readyState, 'connecting')
  connections[0].channels[0].open()
  const peer = await opening
  t.after(peer.close)
  assert.equal(peer.send('ready'), 'queued')
})

test('aborting during compression rejects setup without issuing an invitation', async t => {
  const connections = mockConnections(t)
  const controller = new AbortController()
  const { promise: started, resolve: begin } = Promise.withResolvers()
  const { promise: blocked, resolve: release } = Promise.withResolvers()
  const Original = globalThis.CompressionStream
  globalThis.CompressionStream = class {
    constructor(format) {
      const native = new Original(format)
      const readable = native.readable.pipeThrough(
        new TransformStream({
          flush() {
            begin()
            return blocked
          },
        }),
      )
      return { writable: native.writable, readable }
    }
  }
  t.after(() => {
    globalThis.CompressionStream = Original
    release()
  })

  const invite = createInvite({ signal: controller.signal })
  await started
  controller.abort()
  await assert.rejects(invite, { code: 'closed' })
  assert.equal(connections[0].closed, true)
})

test('aborting during ICE gathering removes its state listener and closes the connection', async t => {
  const connections = mockConnections(t)
  const controller = new AbortController()
  const invite = createInvite({ signal: controller.signal })
  const [connection] = connections
  connection.iceGatheringState = 'gathering'
  const { promise: listening, resolve: started } = Promise.withResolvers()
  const addListener = connection.addEventListener.bind(connection)
  t.mock.method(connection, 'addEventListener', (event, listener) => {
    started(listener)
    addListener(event, listener)
  })
  const removeListener = t.mock.method(connection, 'removeEventListener')
  const listener = await listening

  controller.abort()
  await assert.rejects(invite, { code: 'closed' })
  assert.deepEqual(removeListener.mock.calls[0].arguments, ['icegatheringstatechange', listener])
  assert.equal(connection.closed, true)
})

test('cancelling an answer rejects the pending guest peer', async t => {
  const connections = mockConnections(t)
  const invite = await createInvite()
  t.after(invite.cancel)
  const answer = await answerInvite(invite.code)
  const waiting = answer.waitForPeer()
  answer.cancel()
  await assert.rejects(waiting, { code: 'closed' })
  assert.equal(connections[1].closed, true)
})

test('a connection timeout consumes an applied answer and closes the pending connection', async t => {
  const connections = mockConnections(t)
  const invite = await createInvite({ connectionTimeoutMs: 0 })
  t.after(invite.cancel)
  const answer = await answerInvite(invite.code)
  t.after(answer.cancel)

  await assert.rejects(invite.acceptAnswer(answer.code), { code: 'connection-timeout' })
  await assert.rejects(invite.acceptAnswer(answer.code), { code: 'invite-used' })
  assert.equal(connections[0].closed, true)
})

test('a connected peer receives early messages and reports send failures without closing', async t => {
  const connections = mockConnections(t)
  const received = []
  const failures = []
  const invite = await createInvite()
  t.after(invite.cancel)
  const controller = new AbortController()
  const answer = await answerInvite(invite.code, {
    signal: controller.signal,
    unreliableChannel: 'updates',
    onMessage: data => received.push(data),
    onLost: error => failures.push(error.code),
  })
  t.after(answer.cancel)
  const connection = connections[1]
  const reliable = connection.createDataChannel('webrtc-pairing')
  const unreliable = connection.createDataChannel('updates')
  connection.ondatachannel({ channel: reliable })
  connection.ondatachannel({ channel: unreliable })
  reliable.open()
  reliable.onmessage({ data: 'initial state' })
  const peer = await answer.waitForPeer()
  t.after(peer.close)
  controller.abort()
  assert.deepEqual(received, ['initial state'])

  assert.equal(peer.send('x'.repeat(17)), 'too-large')
  assert.equal(peer.send('fallback', 'unreliable'), 'queued')
  assert.deepEqual(reliable.messages, ['fallback'])
  reliable.bufferedAmount = 128 * 1024 + 1
  assert.equal(peer.send('reliable'), 'backpressure')
  unreliable.open()
  unreliable.bufferedAmount = 1
  assert.equal(peer.send('update', 'unreliable'), 'dropped')
  assert.deepEqual(failures, [])
  assert.equal(connection.closed, false)
  reliable.onclose()
  assert.deepEqual(failures, ['connection-failed'])
  assert.equal(peer.send('after close'), 'not-open')
})
