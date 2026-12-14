import type { WebRtcChannel, WebRtcChannelOptions, WebRtcSendResult } from './types.js'
import { WebRtcPairingError } from './pairing-error.js'
import { waitForEvent } from './wait.js'

export const defaultChannelName = 'webrtc-pairing'
const reliableBufferLimit = 128 * 1024
const channelOpeningTimeoutMs = 20_000

export function isReliable(channel: RTCDataChannel) {
  return channel.ordered && channel.maxRetransmits === null && channel.maxPacketLifeTime === null
}

function validName(name: string) {
  return !!name && name !== defaultChannelName
}

export function send(channel: RTCDataChannel, signal: AbortSignal, data: string): WebRtcSendResult {
  if (signal.aborted || channel.readyState !== 'open') return 'not-open'
  const reliable = isReliable(channel)
  if (!reliable && channel.bufferedAmount > 0) return 'dropped'
  if (channel.bufferedAmount > reliableBufferLimit) return 'backpressure'
  try {
    channel.send(data)
    return 'queued'
  } catch (error) {
    if (error instanceof TypeError) return 'too-large'
    if (error instanceof DOMException && error.name === 'InvalidStateError') return 'not-open'
    if (error instanceof DOMException && error.name === 'OperationError') {
      return reliable ? 'backpressure' : 'dropped'
    }
    throw error
  }
}

function wrapChannel(
  channel: RTCDataChannel,
  signal: AbortSignal,
  options: WebRtcChannelOptions = {},
): WebRtcChannel {
  const handle: WebRtcChannel = {
    name: channel.label,
    delivery: isReliable(channel) ? 'reliable' : 'unreliable',
    onMessage: options.onMessage,
    onClose: options.onClose,
    send: data => send(channel, signal, data),
    close: () => channel.close(),
  }
  const receive = ({ data }: MessageEvent) => {
    if (!signal.aborted && channel.readyState === 'open' && typeof data === 'string')
      handle.onMessage?.(data)
  }
  const reportClose = () => {
    signal.removeEventListener('abort', reportClose)
    channel.removeEventListener('close', reportClose)
    channel.removeEventListener('message', receive)
    handle.onClose?.()
  }
  channel.addEventListener('message', receive)
  channel.addEventListener('close', reportClose)
  signal.addEventListener('abort', reportClose)
  return handle
}

export function receiveChannel(
  channel: RTCDataChannel,
  signal: AbortSignal,
  onChannel?: (channel: WebRtcChannel) => void,
) {
  if (!onChannel || !validName(channel.label)) {
    channel.close()
    return
  }
  try {
    onChannel(wrapChannel(channel, signal))
  } catch (error) {
    channel.close()
    throw error
  }
}

export async function openChannel(
  connection: RTCPeerConnection,
  signal: AbortSignal,
  name: string,
  options: WebRtcChannelOptions = {},
) {
  signal.throwIfAborted()
  if (!validName(name)) throw new TypeError('Invalid data channel name.')
  const channel = connection.createDataChannel(
    name,
    options.delivery === 'unreliable' ? { ordered: false, maxRetransmits: 0 } : undefined,
  )
  const handle = wrapChannel(channel, signal, options)
  try {
    await waitForEvent(
      signal,
      channelOpeningTimeoutMs,
      'channel-timeout',
      (listeners, done, reject) => {
        const fail = (cause?: unknown) =>
          reject(new WebRtcPairingError('channel-failed', { cause }))
        channel.addEventListener('open', done, listeners)
        channel.addEventListener('close', () => fail(), listeners)
        channel.addEventListener('error', event => fail(event.error), listeners)
      },
    )
    signal.throwIfAborted()
    if (channel.readyState !== 'open') throw new WebRtcPairingError('channel-failed')
    return handle
  } catch (error) {
    channel.close()
    throw error
  }
}
