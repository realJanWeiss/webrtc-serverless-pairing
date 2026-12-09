const errorMessages = {
  'invalid-invite': 'Invalid invitation.',
  'invalid-code': 'Invalid pairing code.',
  'wrong-invite': 'This answer belongs to a different invitation.',
  'answer-in-progress': 'An answer is already being applied.',
  'invite-used': 'This invitation has already been used.',
  'closed': 'Pairing was closed.',
  'ice-timeout': 'Timed out while gathering ICE candidates.',
  'no-candidates': 'No local ICE candidates found.',
  'connection-timeout': 'Timed out while opening the connection.',
  'connection-failed': 'The connection failed.',
} as const

export class WebRtcPairingError extends Error {
  readonly code: keyof typeof errorMessages

  constructor(code: WebRtcPairingError['code'], options?: ErrorOptions) {
    super(errorMessages[code], options)
    this.name = 'WebRtcPairingError'
    this.code = code
  }
}

async function encodeSdp(sdp: string, signal: AbortSignal) {
  const stream = new Blob([sdp]).stream().pipeThrough(new CompressionStream('deflate'), { signal })
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

async function decodeSdp(encoded: string, signal: AbortSignal) {
  if (!encoded || encoded.length > 32000) throw new WebRtcPairingError('invalid-code')
  try {
    const bytes = Uint8Array.from(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'), { signal }).getReader()
    const decoder = new TextDecoder()
    let sdp = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      sdp += decoder.decode(value, { stream: true })
      if (sdp.length > 64000) {
        await reader.cancel()
        throw new Error()
      }
    }
    sdp += decoder.decode()
    if (!sdp.startsWith('v=0') || !sdp.includes('m=application ')) throw new Error()
    return sdp
  } catch (cause) {
    throw new WebRtcPairingError('invalid-code', { cause })
  }
}

function splitCode(text: string) {
  const [id, encoded, ...extra] = text.trim().split('.')
  if (encoded !== undefined && !extra.length) return { id, encoded }
}

export type WebRtcPairingOptions = {
  /** Cancels the attempt up to the point where the peer opens. */
  signal?: AbortSignal
  /** Defaults to 20 seconds after applying an answer or 120 seconds after creating one. */
  connectionTimeoutMs?: number
  reliableChannel?: string
  unreliableChannel?: string
  /** Registered during setup so it can receive the peer's first message. */
  onMessage?: (data: string) => void
  /** Reports an unexpected disconnect after the peer has opened. */
  onLost?: (error: WebRtcPairingError) => void
}

export type WebRtcSendResult = 'queued' | 'dropped' | 'backpressure' | 'not-open' | 'too-large'

export type WebRtcPeer = {
  /** Unreliable sends use the reliable channel when the unreliable channel is unavailable. */
  send(data: string, delivery?: 'reliable' | 'unreliable'): WebRtcSendResult
  close(): void
}

export type WebRtcInvite = {
  readonly code: string
  /** Resolves when the peer opens. An invalid answer can be retried until a valid one is applied. */
  acceptAnswer(code: string, options?: { onConnecting?: () => void }): Promise<WebRtcPeer>
  /** Cancels the pending attempt. Close the peer after it opens. */
  cancel(): void
}

export type WebRtcAnswer = {
  readonly code: string
  /** Waits for the inviter to apply the answer and for the peer to open. */
  waitForPeer(): Promise<WebRtcPeer>
  /** Cancels the pending attempt. Close the peer after it opens. */
  cancel(): void
}

/** Create an independent invitation for a browser-to-browser LAN connection. */
export async function createInvite(options: WebRtcPairingOptions = {}): Promise<WebRtcInvite> {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('')
  const pairing = new PairingConnection(options)
  const code = await pairing.prepareCode(id)
  pairing.throwIfClosed()
  let state: 'waiting' | 'applying' | 'used' = 'waiting'
  return {
    code,
    cancel: pairing.cancel,
    async acceptAnswer(text, { onConnecting } = {}) {
      if (state === 'used') throw new WebRtcPairingError('invite-used')
      if (state === 'applying') throw new WebRtcPairingError('answer-in-progress')
      state = 'applying'
      try {
        await pairing.applyAnswer(id, text)
      } catch (error) {
        state = 'waiting'
        throw error
      }
      state = 'used'
      pairing.startTimeout(20000)
      try {
        onConnecting?.()
      } catch (error) {
        pairing.close()
        throw error
      }
      return pairing.waitForPeer()
    },
  }
}

/** Create a reply to share with the inviter, then wait for the connection to open. */
export async function answerInvite(text: string, options: WebRtcPairingOptions = {}): Promise<WebRtcAnswer> {
  const invite = splitCode(text)
  if (!invite || !/^[a-f\d]{16}$/.test(invite.id)) throw new WebRtcPairingError('invalid-invite')
  const pairing = new PairingConnection(options)
  const code = await pairing.prepareCode(invite.id, invite.encoded)
  pairing.throwIfClosed()
  // The guest cannot learn that an invitation was cancelled before the channel opens.
  pairing.startTimeout(120000)
  return { code, cancel: pairing.cancel, waitForPeer: () => pairing.waitForPeer() }
}

class PairingConnection {
  private readonly connection: RTCPeerConnection
  private readonly stopped = new AbortController()
  private readonly signal = this.stopped.signal
  private readonly options: WebRtcPairingOptions
  private readonly reliableLabel: string
  private finishOpening!: () => void
  private readonly opening = new Promise<void>(resolve => { this.finishOpening = resolve })
  private readonly peer: WebRtcPeer = {
    send: (data, delivery) => this.send(data, delivery),
    close: () => this.close(),
  }
  private opened = false
  private reliable?: RTCDataChannel
  private unreliable?: RTCDataChannel
  private timeout?: ReturnType<typeof setTimeout>

  constructor(options: WebRtcPairingOptions) {
    if (options.signal?.aborted) throw new WebRtcPairingError('closed', { cause: options.signal.reason })
    this.options = { ...options }
    this.reliableLabel = options.reliableChannel ?? 'webrtc-pairing'
    if (this.reliableLabel === options.unreliableChannel) throw new TypeError('Data channel labels must be distinct.')
    this.connection = new RTCPeerConnection({ iceServers: [] })
    options.signal?.addEventListener('abort', this.cancel, { once: true })
    this.connection.ondatachannel = ({ channel }) => this.attach(channel)
    this.connection.onconnectionstatechange = () => {
      if (this.connection.connectionState === 'failed') this.fail('connection-failed')
    }
  }

  async prepareCode(id: string, remoteOffer?: string) {
    try {
      if (remoteOffer !== undefined) {
        await this.applyRemoteDescription('offer', remoteOffer)
      } else {
        this.attach(this.connection.createDataChannel(this.reliableLabel))
        const label = this.options.unreliableChannel
        if (label !== undefined) this.attach(this.connection.createDataChannel(label, { ordered: false, maxRetransmits: 0 }))
      }
      // WebRTC chooses an offer or answer based on whether a remote offer is pending.
      await this.interruptible(this.connection.setLocalDescription())
      await this.waitForIce()
      const sdp = this.connection.localDescription?.sdp
      if (!sdp?.includes('a=candidate:')) throw new WebRtcPairingError('no-candidates')
      return `${id}.${await this.interruptible(encodeSdp(sdp, this.signal))}`
    } catch (cause) {
      const error = cause instanceof WebRtcPairingError ? cause : new WebRtcPairingError('connection-failed', { cause })
      this.close(error)
      throw error
    }
  }

  async applyAnswer(id: string, text: string) {
    this.throwIfClosed()
    const answer = splitCode(text)
    if (!answer?.encoded) throw new WebRtcPairingError('invalid-code')
    if (answer.id !== id) throw new WebRtcPairingError('wrong-invite')
    await this.applyRemoteDescription('answer', answer.encoded)
  }

  async waitForPeer() {
    await this.opening
    this.throwIfClosed()
    return this.peer
  }

  startTimeout(defaultMs: number) {
    if (this.opened || this.signal.aborted) return
    this.timeout = setTimeout(() => this.fail('connection-timeout'), this.options.connectionTimeoutMs ?? defaultMs)
  }

  readonly cancel = () => {
    if (!this.opened) this.close(new WebRtcPairingError('closed', { cause: this.options.signal?.reason }))
  }

  private async applyRemoteDescription(type: 'offer' | 'answer', encoded: string) {
    const sdp = await this.interruptible(decodeSdp(encoded, this.signal))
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
    const channel = delivery === 'unreliable' && this.unreliable?.readyState === 'open' ? this.unreliable : this.reliable
    if (channel === this.unreliable && channel.bufferedAmount > 0) return 'dropped'
    if (channel.bufferedAmount > 128 * 1024) return 'backpressure'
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
      check = () => { if (pc.iceGatheringState === 'complete') resolve() }
      pc.addEventListener('icegatheringstatechange', check)
      timeout = setTimeout(() => reject(new WebRtcPairingError('ice-timeout')), 12000)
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
