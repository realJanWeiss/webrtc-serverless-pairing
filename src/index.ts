import { createPairingId, parsePairingCode } from './pairing-code.js'
import { PairingConnection } from './pairing-connection.js'
import { WebRtcPairingError } from './pairing-error.js'
import type { WebRtcAnswer, WebRtcInvite, WebRtcPairingOptions } from './types.js'

export { WebRtcPairingError }
export type * from './types.js'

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
      pairing.throwIfClosed()
      const answer = parsePairingCode(text)
      if (!answer) throw new WebRtcPairingError('invalid-code')
      if (answer.id !== id) throw new WebRtcPairingError('wrong-invite')
      state = 'applying'
      try {
        await pairing.applyRemoteDescription('answer', answer.payload)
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
  if (!invite) throw new WebRtcPairingError('invalid-invite')
  const pairing = new PairingConnection(options)
  const code = await pairing.prepareCode(invite.id, invite.payload)
  // The guest cannot learn that an invitation was cancelled before the channel opens.
  pairing.startTimeout(120_000)
  return { ...code, cancel: pairing.cancel, waitForPeer: () => pairing.waitForPeer() }
}
