import type {
  WebRtcChannel,
  WebRtcChannelOptions,
  WebRtcPairingOptions,
  WebRtcPeer,
  WebRtcSendResult,
} from './index.js'
import { decodeSdp, encodePairingCode, parsePairingCode, type SdpPayload } from './pairing-code.js'
import { WebRtcPairingError } from './pairing-error.js'

const iceGatheringTimeoutMs = 12_000
const channelOpeningTimeoutMs = 20_000
const reliableBufferLimit = 128 * 1024
const defaultChannelName = 'webrtc-pairing'

export class PairingConnection {
  private readonly connection: RTCPeerConnection
  private readonly stopped = new AbortController()
  private readonly signal = this.stopped.signal
  private readonly options: WebRtcPairingOptions
  private finishOpening!: () => void
  private readonly opening = new Promise<void>(resolve => {
    this.finishOpening = resolve
  })
  private readonly peer: WebRtcPeer = {
    send: data => this.send(this.defaultChannel, data),
    openChannel: (name, options) => this.openChannel(name, options),
    close: () => this.close(),
  }
  private opened = false
  private defaultChannel?: RTCDataChannel
  private timeout?: ReturnType<typeof setTimeout>

  constructor(options: WebRtcPairingOptions) {
    if (options.signal?.aborted)
      throw new WebRtcPairingError('closed', { cause: options.signal.reason })
    this.options = { ...options }
    this.connection = new RTCPeerConnection({ iceServers: [] })
    options.signal?.addEventListener('abort', this.cancel, { once: true })
    this.connection.ondatachannel = ({ channel }) => this.receiveChannel(channel)
    this.connection.onconnectionstatechange = () => {
      if (this.connection.connectionState === 'failed') this.fail('connection-failed')
    }
  }

  async prepareCode(id: string, remoteOffer?: SdpPayload) {
    try {
      if (remoteOffer !== undefined) {
        await this.applyRemoteDescription('offer', remoteOffer)
      } else {
        this.attachDefaultChannel(this.connection.createDataChannel(defaultChannelName))
      }
      // WebRTC chooses an offer or answer based on whether a remote offer is pending.
      await this.interruptible(this.connection.setLocalDescription())
      await this.waitForIce()
      const sdp = this.connection.localDescription?.sdp
      if (!sdp?.includes('a=candidate:')) throw new WebRtcPairingError('no-candidates')
      return await this.interruptible(encodePairingCode(id, sdp, this.signal))
    } catch (cause) {
      const error =
        cause instanceof WebRtcPairingError
          ? cause
          : new WebRtcPairingError('connection-failed', { cause })
      this.close(error)
      throw error
    }
  }

  async applyAnswer(id: string, text: string) {
    this.throwIfClosed()
    const answer = parsePairingCode(text)
    if (!answer?.payload) throw new WebRtcPairingError('invalid-code')
    if (answer.id !== id) throw new WebRtcPairingError('wrong-invite')
    await this.applyRemoteDescription('answer', answer.payload)
  }

  async waitForPeer() {
    await this.opening
    this.throwIfClosed()
    return this.peer
  }

  startTimeout(defaultMs: number) {
    if (this.opened || this.signal.aborted) return
    this.timeout = setTimeout(
      () => this.fail('connection-timeout'),
      this.options.connectionTimeoutMs ?? defaultMs,
    )
  }

  readonly cancel = () => {
    if (!this.opened)
      this.close(new WebRtcPairingError('closed', { cause: this.options.signal?.reason }))
  }

  private async applyRemoteDescription(type: 'offer' | 'answer', payload: SdpPayload) {
    const sdp = await this.interruptible(decodeSdp(payload, this.signal))
    try {
      this.throwIfClosed()
      await this.interruptible(this.connection.setRemoteDescription({ type, sdp }))
    } catch (cause) {
      this.throwIfClosed()
      throw new WebRtcPairingError('invalid-code', { cause })
    }
  }

  private send(
    channel: RTCDataChannel | undefined,
    data: string,
    unreliable = false,
  ): WebRtcSendResult {
    if (channel?.readyState !== 'open' || this.signal.aborted) return 'not-open'
    if (unreliable && channel.bufferedAmount > 0) return 'dropped'
    if (channel.bufferedAmount > reliableBufferLimit) return 'backpressure'
    try {
      channel.send(data)
      return 'queued'
    } catch (error) {
      if (error instanceof TypeError) return 'too-large'
      if (error instanceof DOMException && error.name === 'InvalidStateError') return 'not-open'
      if (error instanceof DOMException && error.name === 'OperationError') {
        return unreliable ? 'dropped' : 'backpressure'
      }
      throw error
    }
  }

  close(error = new WebRtcPairingError('closed')) {
    if (this.signal.aborted) return
    this.stopped.abort(error)
    this.finishSetup()
    this.connection.close()
  }

  private finishSetup() {
    clearTimeout(this.timeout)
    this.options.signal?.removeEventListener('abort', this.cancel)
    this.finishOpening()
  }

  private fail(code: 'connection-timeout' | 'connection-failed') {
    if (this.signal.aborted) return
    const error = new WebRtcPairingError(code)
    this.close(error)
    if (this.opened) this.options.onLost?.(error)
  }

  throwIfClosed() {
    this.signal.throwIfAborted()
  }

  private async interruptible<T>(operation: Promise<T>) {
    const { signal } = this
    let abort!: () => void
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    try {
      const result = await Promise.race([cancelled, operation])
      signal.throwIfAborted()
      return result
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  private attachDefaultChannel(channel: RTCDataChannel) {
    this.defaultChannel = channel
    channel.onopen = () => {
      if (this.signal.aborted) return
      this.opened = true
      this.finishSetup()
    }
    channel.onclose = channel.onerror = () => this.fail('connection-failed')
    channel.onmessage = ({ data }) => {
      if (!this.signal.aborted && typeof data === 'string') this.options.onMessage?.(data)
    }
  }

  private receiveChannel(channel: RTCDataChannel) {
    if (this.signal.aborted) {
      channel.close()
      return
    }
    if (channel.label === defaultChannelName && !this.defaultChannel) {
      this.attachDefaultChannel(channel)
      return
    }
    const onChannel = this.options.onChannel
    if (!onChannel || !channel.label || channel.label === defaultChannelName) {
      channel.close()
      return
    }
    try {
      onChannel(this.wrapChannel(channel))
    } catch (error) {
      channel.close()
      throw error
    }
  }

  private async openChannel(name: string, options: WebRtcChannelOptions = {}) {
    this.throwIfClosed()
    if (!name || name === defaultChannelName) throw new TypeError('Invalid data channel name.')
    const channel = this.connection.createDataChannel(
      name,
      options.delivery === 'unreliable' ? { ordered: false, maxRetransmits: 0 } : undefined,
    )
    const handle = this.wrapChannel(channel, options)
    const opening = new AbortController()
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await this.interruptible(
        new Promise<void>((resolve, reject) => {
          const listeners = { signal: opening.signal }
          const fail = (cause?: unknown) =>
            reject(new WebRtcPairingError('channel-failed', { cause }))
          channel.addEventListener('open', () => resolve(), listeners)
          channel.addEventListener('close', () => fail(), listeners)
          channel.addEventListener('error', event => fail(event.error), listeners)
          timeout = setTimeout(
            () => reject(new WebRtcPairingError('channel-timeout')),
            channelOpeningTimeoutMs,
          )
        }),
      )
      if (channel.readyState !== 'open') throw new WebRtcPairingError('channel-failed')
      return handle
    } catch (error) {
      channel.close()
      throw error
    } finally {
      opening.abort()
      clearTimeout(timeout)
    }
  }

  private wrapChannel(channel: RTCDataChannel, options: WebRtcChannelOptions = {}): WebRtcChannel {
    const unreliable =
      !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null
    const handle: WebRtcChannel = {
      name: channel.label,
      delivery: unreliable ? 'unreliable' : 'reliable',
      onMessage: options.onMessage,
      onClose: options.onClose,
      send: data => this.send(channel, data, unreliable),
      close: () => channel.close(),
    }
    channel.onmessage = ({ data }) => {
      if (!this.signal.aborted && channel.readyState === 'open' && typeof data === 'string')
        handle.onMessage?.(data)
    }
    const reportClose = () => {
      this.signal.removeEventListener('abort', reportClose)
      channel.removeEventListener('close', reportClose)
      channel.onmessage = null
      handle.onClose?.()
    }
    channel.addEventListener('close', reportClose)
    this.signal.addEventListener('abort', reportClose)
    return handle
  }

  private async waitForIce() {
    const pc = this.connection
    // Each side sends a single code, so wait for all local candidates.
    if (pc.iceGatheringState === 'complete') return
    let check!: () => void
    let timeout: ReturnType<typeof setTimeout> | undefined
    const gathering = new Promise<void>((resolve, reject) => {
      check = () => {
        if (pc.iceGatheringState === 'complete') resolve()
      }
      pc.addEventListener('icegatheringstatechange', check)
      timeout = setTimeout(
        () => reject(new WebRtcPairingError('ice-timeout')),
        iceGatheringTimeoutMs,
      )
      check()
    })
    try {
      await this.interruptible(gathering)
    } finally {
      clearTimeout(timeout)
      pc.removeEventListener('icegatheringstatechange', check)
    }
  }
}
