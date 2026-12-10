import { createPairingId, parsePairingCode } from './pairing-code.js'
import { PairingConnection } from './pairing-connection.js'
import { WebRtcPairingError } from './pairing-error.js'

export { WebRtcPairingError } from './pairing-error.js'

export type WebRtcPairingOptions = {
  /** Cancels the attempt up to the point where the peer opens. */
  signal?: AbortSignal
  /** Defaults to 20 seconds after applying an answer or 120 seconds after creating one. */
  connectionTimeoutMs?: number
  /** Registered during setup so it can receive the peer's first message. */
  onMessage?: (data: string) => void
  /** Called for each channel opened by the other peer. Set its onMessage here to receive the first message. */
  onChannel?: (channel: WebRtcChannel) => void
  /** Reports an unexpected disconnect after the peer has opened. */
  onLost?: (error: WebRtcPairingError) => void
}

export type WebRtcSendResult = 'queued' | 'dropped' | 'backpressure' | 'not-open' | 'too-large'

export type WebRtcChannelDelivery = 'reliable' | 'unreliable'

export type WebRtcChannelOptions = {
  /** Defaults to reliable, ordered delivery. */
  delivery?: WebRtcChannelDelivery
  onMessage?: (data: string) => void
  onClose?: () => void
}

export type WebRtcChannel = {
  readonly name: string
  readonly delivery: WebRtcChannelDelivery
  onMessage?: (data: string) => void
  onClose?: () => void
  send(data: string): WebRtcSendResult
  close(): void
}

export type WebRtcPeer = {
  /** Sends on the default reliable channel. */
  send(data: string): WebRtcSendResult
  /** Opens a separate, bidirectional channel. Resolves when the transport opens it. */
  openChannel(name: string, options?: WebRtcChannelOptions): Promise<WebRtcChannel>
  close(): void
}

type PairingCode = {
  /** Base64url token to put into a URL or copy as text. */
  readonly urlToken: string
  /** Base45 text to pass directly to a QR generator in Alphanumeric mode. */
  readonly qrText: string
}

export type WebRtcInvite = PairingCode & {
  /** Resolves when the peer opens. An invalid answer can be retried until a valid one is applied. */
  acceptAnswer(code: string, options?: { onConnecting?: () => void }): Promise<WebRtcPeer>
  /** Cancels the pending attempt. Close the peer after it opens. */
  cancel(): void
}

export type WebRtcAnswer = PairingCode & {
  /** Waits for the inviter to apply the answer and for the peer to open. */
  waitForPeer(): Promise<WebRtcPeer>
  /** Cancels the pending attempt. Close the peer after it opens. */
  cancel(): void
}

/** Create an independent invitation for a browser-to-browser LAN connection. */
export async function createInvite(options: WebRtcPairingOptions = {}): Promise<WebRtcInvite> {
  const id = createPairingId()
  const pairing = new PairingConnection(options)
  const code = await pairing.prepareCode(id)
  pairing.throwIfClosed()
  let state: 'waiting' | 'applying' | 'used' = 'waiting'
  return {
    ...code,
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
      pairing.startTimeout(20_000)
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
export async function answerInvite(
  text: string,
  options: WebRtcPairingOptions = {},
): Promise<WebRtcAnswer> {
  const invite = parsePairingCode(text)
  if (!invite || !/^[a-f\d]{16}$/.test(invite.id)) throw new WebRtcPairingError('invalid-invite')
  const pairing = new PairingConnection(options)
  const code = await pairing.prepareCode(invite.id, invite.payload)
  pairing.throwIfClosed()
  // The guest cannot learn that an invitation was cancelled before the channel opens.
  pairing.startTimeout(120_000)
  return { ...code, cancel: pairing.cancel, waitForPeer: () => pairing.waitForPeer() }
}
