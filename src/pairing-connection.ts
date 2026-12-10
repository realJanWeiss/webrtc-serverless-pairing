import type { WebRtcPairingOptions, WebRtcPeer, WebRtcSendResult } from './index.js'
import { decodeSdp, encodePairingCode, parsePairingCode, type SdpPayload } from './pairing-code.js'
import { WebRtcPairingError } from './pairing-error.js'

const iceGatheringTimeoutMs = 12_000
const reliableBufferLimit = 128 * 1024

export class PairingConnection {
  private readonly connection: RTCPeerConnection
  private readonly stopped = new AbortController()
  private readonly signal = this.stopped.signal
  private readonly options: WebRtcPairingOptions
  private readonly reliableLabel: string
  private finishOpening!: () => void
  private readonly opening = new Promise<void>(resolve => {
    this.finishOpening = resolve
  })
  private readonly peer: WebRtcPeer = {
    send: (data, delivery) => this.send(data, delivery),
    close: () => this.close(),
  }
  private opened = false
  private reliable?: RTCDataChannel
  private unreliable?: RTCDataChannel
  private timeout?: ReturnType<typeof setTimeout>

  constructor(options: WebRtcPairingOptions) {
    if (options.signal?.aborted)
      throw new WebRtcPairingError('closed', { cause: options.signal.reason })
    this.options = { ...options }
    this.reliableLabel = options.reliableChannel ?? 'webrtc-pairing'
    if (this.reliableLabel === options.unreliableChannel)
      throw new TypeError('Data channel labels must be distinct.')
    this.connection = new RTCPeerConnection({ iceServers: [] })
    options.signal?.addEventListener('abort', this.cancel, { once: true })
    this.connection.ondatachannel = ({ channel }) => this.attach(channel)
    this.connection.onconnectionstatechange = () => {
      if (this.connection.connectionState === 'failed') this.fail('connection-failed')
    }
  }

  async prepareCode(id: string, remoteOffer?: SdpPayload) {
    try {
      if (remoteOffer !== undefined) {
        await this.applyRemoteDescription('offer', remoteOffer)
      } else {
        this.attach(this.connection.createDataChannel(this.reliableLabel))
        const label = this.options.unreliableChannel
        if (label !== undefined)
          this.attach(
            this.connection.createDataChannel(label, { ordered: false, maxRetransmits: 0 }),
          )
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

  private send(data: string, delivery: 'reliable' | 'unreliable' = 'reliable'): WebRtcSendResult {
    if (this.reliable?.readyState !== 'open' || this.signal.aborted) return 'not-open'
    const channel =
      delivery === 'unreliable' && this.unreliable?.readyState === 'open'
        ? this.unreliable
        : this.reliable
    if (channel === this.unreliable && channel.bufferedAmount > 0) return 'dropped'
    if (channel.bufferedAmount > reliableBufferLimit) return 'backpressure'
    try {
      channel.send(data)
      return 'queued'
    } catch (error) {
      if (error instanceof TypeError) return 'too-large'
      if (error instanceof DOMException && error.name === 'InvalidStateError') return 'not-open'
      if (error instanceof DOMException && error.name === 'OperationError') {
        return channel === this.unreliable ? 'dropped' : 'backpressure'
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

  private attach(channel: RTCDataChannel) {
    if (channel.label === this.reliableLabel && !this.reliable) {
      this.reliable = channel
      channel.onopen = () => {
        if (this.signal.aborted) return
        this.opened = true
        this.finishSetup()
      }
      channel.onclose = channel.onerror = () => this.fail('connection-failed')
    } else if (channel.label === this.options.unreliableChannel && !this.unreliable) {
      this.unreliable = channel
    } else {
      channel.close()
      return
    }
    channel.onmessage = ({ data }) => {
      if (!this.signal.aborted && typeof data === 'string') this.options.onMessage?.(data)
    }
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
