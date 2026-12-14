import { defaultChannelName, isReliable, openChannel, receiveChannel, send } from './channels.js'
import { decodeSdp, encodePairingCode, type SdpPayload } from './pairing-code.js'
import { WebRtcPairingError } from './pairing-error.js'
import type { WebRtcPairingOptions, WebRtcPeer } from './types.js'
import { interruptible, waitForEvent } from './wait.js'

const iceGatheringTimeoutMs = 12_000

export class PairingConnection {
  private readonly connection: RTCPeerConnection
  private readonly stopped = new AbortController()
  private readonly signal = this.stopped.signal
  private readonly options: WebRtcPairingOptions
  private defaultChannel?: RTCDataChannel
  private opened = false
  private timeout?: ReturnType<typeof setTimeout>

  // Store failure as a value so a timeout before the first waitForPeer()
  // cannot cause an unhandled rejection.
  private finishOpening!: (result: WebRtcPeer | WebRtcPairingError) => void
  private readonly opening = new Promise<WebRtcPeer | WebRtcPairingError>(resolve => {
    this.finishOpening = resolve
  })

  constructor(options: WebRtcPairingOptions) {
    if (options.signal?.aborted)
      throw new WebRtcPairingError('closed', { cause: options.signal.reason })
    this.options = { ...options }
    const connection = new RTCPeerConnection({ iceServers: [] })
    this.connection = connection
    const listeners = { signal: this.signal }
    options.signal?.addEventListener('abort', this.cancel, { once: true })
    connection.addEventListener(
      'datachannel',
      ({ channel }) => {
        if (channel.label === defaultChannelName && !this.defaultChannel) {
          if (!isReliable(channel)) this.fail()
          else this.attachDefaultChannel(channel)
        } else {
          receiveChannel(channel, this.signal, this.options.onChannel)
        }
      },
      listeners,
    )
    connection.addEventListener(
      'connectionstatechange',
      () => {
        if (connection.connectionState === 'failed') this.fail()
      },
      listeners,
    )
  }

  async prepareCode(id: string, remoteOffer?: SdpPayload) {
    const pc = this.connection
    try {
      if (remoteOffer !== undefined) {
        await this.applyRemoteDescription('offer', remoteOffer)
      } else {
        this.attachDefaultChannel(pc.createDataChannel(defaultChannelName))
      }
      // WebRTC chooses an offer or answer based on whether a remote offer is pending.
      await interruptible(this.signal, pc.setLocalDescription())
      await waitForIce(pc, this.signal)
      this.throwIfClosed()
      const sdp = pc.localDescription?.sdp
      if (!sdp?.includes('a=candidate:')) throw new WebRtcPairingError('no-candidates')
      return await interruptible(this.signal, encodePairingCode(id, sdp, this.signal))
    } catch (cause) {
      this.throwIfClosed()
      const error =
        cause instanceof WebRtcPairingError
          ? cause
          : new WebRtcPairingError('connection-failed', { cause })
      this.close(error)
      throw error
    }
  }

  async applyRemoteDescription(type: 'offer' | 'answer', payload: SdpPayload) {
    this.throwIfClosed()
    const sdp = await interruptible(this.signal, decodeSdp(payload, this.signal))
    this.throwIfClosed()
    try {
      await interruptible(this.signal, this.connection.setRemoteDescription({ type, sdp }))
    } catch (cause) {
      this.throwIfClosed()
      throw new WebRtcPairingError('invalid-code', { cause })
    }
  }

  startTimeout(defaultMs: number) {
    this.throwIfClosed()
    if (this.opened) return
    this.timeout = setTimeout(
      () => this.close(new WebRtcPairingError('connection-timeout')),
      this.options.connectionTimeoutMs ?? defaultMs,
    )
  }

  async waitForPeer(): Promise<WebRtcPeer> {
    const result = await this.opening
    if (result instanceof WebRtcPairingError) throw result
    this.throwIfClosed()
    return result
  }

  readonly cancel = () => {
    if (!this.opened)
      this.close(new WebRtcPairingError('closed', { cause: this.options.signal?.reason }))
  }

  throwIfClosed() {
    this.signal.throwIfAborted()
  }

  close(error = new WebRtcPairingError('closed')) {
    if (this.signal.aborted) return
    this.stopped.abort(error)
    if (!this.opened) this.finishSetup(error)
    this.connection.close()
  }

  private finishSetup(result: WebRtcPeer | WebRtcPairingError) {
    clearTimeout(this.timeout)
    this.options.signal?.removeEventListener('abort', this.cancel)
    this.finishOpening(result)
  }

  private readonly fail = () => {
    if (this.signal.aborted) return
    const error = new WebRtcPairingError('connection-failed')
    this.close(error)
    if (this.opened) this.options.onLost?.(error)
  }

  private attachDefaultChannel(channel: RTCDataChannel) {
    this.defaultChannel = channel
    const { signal, connection } = this
    const listeners = { signal }
    const opened = () => {
      this.opened = true
      this.finishSetup({
        send: data => send(channel, signal, data),
        openChannel: (name, options) => openChannel(connection, signal, name, options),
        close: () => this.close(),
      })
    }
    channel.addEventListener('close', this.fail, listeners)
    channel.addEventListener('error', this.fail, listeners)
    channel.addEventListener(
      'message',
      ({ data }) => {
        if (typeof data === 'string') this.options.onMessage?.(data)
      },
      listeners,
    )
    if (channel.readyState === 'open') opened()
    else channel.addEventListener('open', opened, { signal, once: true })
  }
}

// Each side sends a single code, so include all local candidates.
async function waitForIce(pc: RTCPeerConnection, signal: AbortSignal) {
  if (pc.iceGatheringState === 'complete') return
  await waitForEvent(signal, iceGatheringTimeoutMs, 'ice-timeout', (listeners, done) => {
    const check = () => {
      if (pc.iceGatheringState === 'complete') done()
    }
    pc.addEventListener('icegatheringstatechange', check, listeners)
  })
}
