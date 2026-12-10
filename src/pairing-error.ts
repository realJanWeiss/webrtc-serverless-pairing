const errorMessages = {
  'invalid-invite': 'Invalid invitation.',
  'invalid-code': 'Invalid pairing code.',
  'wrong-invite': 'This answer belongs to a different invitation.',
  'answer-in-progress': 'An answer is already being applied.',
  'invite-used': 'This invitation has already been used.',
  closed: 'Pairing was closed.',
  'ice-timeout': 'Timed out while gathering ICE candidates.',
  'no-candidates': 'No local ICE candidates found.',
  'connection-timeout': 'Timed out while opening the connection.',
  'connection-failed': 'The connection failed.',
  'channel-failed': 'The data channel failed to open.',
  'channel-timeout': 'Timed out while opening the data channel.',
} as const

export class WebRtcPairingError extends Error {
  readonly code: keyof typeof errorMessages

  constructor(code: WebRtcPairingError['code'], options?: ErrorOptions) {
    super(errorMessages[code], options)
    this.name = 'WebRtcPairingError'
    this.code = code
  }
}
