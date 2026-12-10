import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { answerInvite, createInvite } from 'webrtc-serverless-pairing'

const sdpWithoutCandidates = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n'
const sdp = `${sdpWithoutCandidates}a=candidate:1 1 udp 1 127.0.0.1 9 typ host\r\n`

function mockConnections(t, localSdp = sdp) {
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

    createDataChannel(label, options) {
      const channel = new (class extends EventTarget {
        label = label
        ordered = options?.ordered ?? true
        maxRetransmits = options?.maxRetransmits ?? null
        maxPacketLifeTime = options?.maxPacketLifeTime ?? null
        readyState = 'connecting'
        bufferedAmount = 0
        messages = []

        send(data) {
          if (data.length > 16) throw new TypeError('Message exceeds the negotiated size')
          this.messages.push(data)
        }
        open() {
          this.readyState = 'open'
          this.onopen?.()
          this.dispatchEvent(new Event('open'))
        }
        close() {
          if (this.readyState === 'closed') return
          this.readyState = 'closed'
          this.onclose?.()
          this.dispatchEvent(new Event('close'))
        }
      })()
      this.channels.push(channel)
      return channel
    }

    async setLocalDescription() {
      this.localDescription = {
        type: this.remoteDescription?.type === 'offer' ? 'answer' : 'offer',
        sdp: localSdp,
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
  const [firstId] = first.urlToken.split('.')
  const [secondId] = second.urlToken.split('.')
  assert.notEqual(firstId, secondId)
  const answer = await answerInvite(first.urlToken)
  t.after(answer.cancel)
  await assert.rejects(second.acceptAnswer(answer.qrText), { code: 'wrong-invite' })
  await assert.rejects(first.acceptAnswer(`${firstId}.invalid`), { code: 'invalid-code' })

  const browserError = new DOMException('Could not apply the answer', 'OperationError')
  t.mock.method(
    connections[0],
    'setRemoteDescription',
    async () => {
      throw browserError
    },
    { times: 1 },
  )
  await assert.rejects(
    first.acceptAnswer(answer.qrText, {
      onConnecting: () => assert.fail('The browser rejected the answer'),
    }),
    { code: 'invalid-code', cause: browserError },
  )

  const { promise: connecting, resolve: onConnecting } = Promise.withResolvers()
  const opening = first.acceptAnswer(answer.qrText, { onConnecting })
  await assert.rejects(first.acceptAnswer(answer.qrText), { code: 'answer-in-progress' })
  await connecting
  await assert.rejects(first.acceptAnswer(answer.qrText), { code: 'invite-used' })
  assert.equal(connections[0].remoteDescription.type, 'answer')
  assert.equal(connections[0].channels[0].readyState, 'connecting')
  connections[0].channels[0].open()
  const peer = await opening
  t.after(peer.close)
  assert.equal(peer.send('ready'), 'queued')
  assert.deepEqual(connections[0].channels[0].messages, ['ready'])
})

test('a QR invitation preserves Base45 spaces and periods and accepts a URL reply', async t => {
  const localSdp = `${sdp}a=sctp-port:5000\r\n`
  const connections = mockConnections(t, localSdp)
  // The first two Base45 groups for this ID are " 00" and ".00".
  t.mock.method(crypto, 'getRandomValues', bytes => {
    bytes.set([0, 36, 0, 42, 0, 0, 0, 0])
    return bytes
  })
  const invite = await createInvite()
  t.after(invite.cancel)
  assert.match(invite.qrText, /^1 00\.00[0-9A-Z $%*+\-./:]*:$/)
  assert.match(invite.urlToken, /^0024002a00000000\.[A-Za-z0-9_-]+$/)
  await assert.rejects(answerInvite(invite.qrText.replace(' 00', '?00')), {
    code: 'invalid-invite',
  })
  await assert.rejects(answerInvite(invite.qrText.replace(' 00', ':::')), {
    code: 'invalid-invite',
  })

  const answer = await answerInvite(`\n${invite.qrText}\t`)
  t.after(answer.cancel)
  assert.deepEqual(connections[1].remoteDescription, { type: 'offer', sdp: localSdp })
  const { promise: connecting, resolve: onConnecting } = Promise.withResolvers()
  const opening = invite.acceptAnswer(answer.urlToken, { onConnecting })
  await connecting
  assert.deepEqual(connections[0].remoteDescription, { type: 'answer', sdp: localSdp })
  connections[0].channels[0].open()
  const peer = await opening
  t.after(peer.close)
})

test('an invitation without ICE candidates rejects and closes the connection', async t => {
  const connections = mockConnections(t, sdpWithoutCandidates)

  await assert.rejects(createInvite(), { code: 'no-candidates' })
  assert.equal(connections[0].closed, true)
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
    addListener(event, listener)
    if (event === 'icegatheringstatechange') started()
  })
  await listening

  controller.abort()
  await assert.rejects(invite, { code: 'closed' })
  assert.deepEqual(getEventListeners(connection, 'icegatheringstatechange'), [])
  assert.equal(connection.closed, true)
})

test('cancelling an answer rejects the pending guest peer', async t => {
  const connections = mockConnections(t)
  const invite = await createInvite()
  t.after(invite.cancel)
  const answer = await answerInvite(invite.urlToken)
  const waiting = answer.waitForPeer()
  answer.cancel()
  await assert.rejects(waiting, { code: 'closed' })
  assert.equal(connections[1].closed, true)
})

test('a connection timeout consumes an applied answer and closes the pending connection', async t => {
  const connections = mockConnections(t)
  const invite = await createInvite({ connectionTimeoutMs: 0 })
  t.after(invite.cancel)
  const answer = await answerInvite(invite.urlToken)
  t.after(answer.cancel)

  await assert.rejects(invite.acceptAnswer(answer.urlToken), { code: 'connection-timeout' })
  await assert.rejects(invite.acceptAnswer(answer.urlToken), { code: 'invite-used' })
  assert.equal(connections[0].closed, true)
})

test('a connected peer receives early messages and reports send failures without closing', async t => {
  const connections = mockConnections(t)
  const received = []
  const failures = []
  const invite = await createInvite()
  t.after(invite.cancel)
  const controller = new AbortController()
  const answer = await answerInvite(invite.urlToken, {
    signal: controller.signal,
    onMessage: data => received.push(data),
    onLost: error => failures.push(error.code),
  })
  t.after(answer.cancel)
  const connection = connections[1]
  const reliable = connection.createDataChannel('webrtc-pairing')
  connection.ondatachannel({ channel: reliable })
  reliable.open()
  reliable.onmessage({ data: 'initial state' })
  const peer = await answer.waitForPeer()
  t.after(peer.close)
  controller.abort()
  assert.deepEqual(received, ['initial state'])

  assert.equal(peer.send('x'.repeat(17)), 'too-large')
  reliable.bufferedAmount = 128 * 1024 + 1
  assert.equal(peer.send('reliable'), 'backpressure')
  assert.deepEqual(reliable.messages, [])
  const unexpected = connection.createDataChannel('unexpected')
  unexpected.open()
  connection.ondatachannel({ channel: unexpected })
  assert.equal(unexpected.readyState, 'closed')
  assert.deepEqual(failures, [])
  assert.equal(connection.closed, false)
  reliable.onclose()
  assert.deepEqual(failures, ['connection-failed'])
  assert.equal(peer.send('after close'), 'not-open')
})

test('named channels have independent delivery, messages, and lifetimes', async t => {
  const connections = mockConnections(t)
  const received = []
  const incoming = []
  const closed = []
  const invite = await createInvite()
  t.after(invite.cancel)
  const answer = await answerInvite(invite.urlToken, {
    onChannel(channel) {
      incoming.push(channel)
      channel.onMessage = data => received.push(data)
      channel.onClose = () => closed.push(channel.name)
    },
  })
  const connection = connections[1]
  const reliable = connection.createDataChannel('webrtc-pairing')
  connection.ondatachannel({ channel: reliable })
  reliable.open()
  const peer = await answer.waitForPeer()
  t.after(peer.close)

  await assert.rejects(peer.openChannel('webrtc-pairing'), TypeError)
  await assert.rejects(peer.openChannel(''), TypeError)
  const opening = peer.openChannel('cursor', {
    delivery: 'unreliable',
    onMessage: data => received.push(data),
    onClose: () => closed.push('cursor'),
  })
  const rawCursor = connection.channels.at(-1)
  assert.equal(rawCursor.ordered, false)
  assert.equal(rawCursor.maxRetransmits, 0)
  rawCursor.open()
  rawCursor.onmessage({ data: 'first cursor' })
  const cursor = await opening
  assert.equal(cursor.delivery, 'unreliable')
  assert.equal(cursor.send('update'), 'queued')
  rawCursor.bufferedAmount = 1
  assert.equal(cursor.send('next update'), 'dropped')
  assert.deepEqual(rawCursor.messages, ['update'])

  for (let i = 0; i < 2; i++) {
    const rawNotes = connection.createDataChannel('notes')
    rawNotes.open()
    connection.ondatachannel({ channel: rawNotes })
    rawNotes.onmessage({ data: `first note ${i}` })
  }
  assert.notEqual(incoming[0], incoming[1])
  assert.equal(incoming[0].name, 'notes')
  assert.equal(incoming[0].delivery, 'reliable')
  assert.deepEqual(received, ['first cursor', 'first note 0', 'first note 1'])

  cursor.close()
  assert.equal(cursor.send('after close'), 'not-open')
  assert.equal(peer.send('still open'), 'queued')
  assert.equal(incoming[0].send('still open'), 'queued')

  const rejected = peer.openChannel('rejected')
  connection.channels.at(-1).close()
  await assert.rejects(rejected, { code: 'channel-failed' })

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stalled = peer.openChannel('stalled')
  const rawStalled = connection.channels.at(-1)
  t.mock.timers.tick(20_000)
  await assert.rejects(stalled, { code: 'channel-timeout' })
  assert.equal(rawStalled.readyState, 'closed')

  const pending = peer.openChannel('pending')
  peer.close()
  await assert.rejects(pending, { code: 'closed' })
  await assert.rejects(peer.openChannel('after close'), { code: 'closed' })
  assert.deepEqual(closed, ['cursor', 'notes', 'notes'])
})
