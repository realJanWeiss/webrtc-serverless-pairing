import { WebRtcPairingError } from './pairing-error.js'

// Closing a peer connection can leave native WebRTC promises pending.
export async function interruptible<T>(signal: AbortSignal, operation: Promise<T>): Promise<T> {
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort)
  })
  try {
    const result = await Promise.race([cancelled, operation])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export async function waitForEvent(
  signal: AbortSignal,
  timeoutMs: number,
  timeoutCode: 'ice-timeout' | 'channel-timeout',
  listen: (
    listeners: { signal: AbortSignal },
    done: () => void,
    fail: (error: unknown) => void,
  ) => void,
) {
  signal.throwIfAborted()
  const scope = new AbortController()
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const event = new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new WebRtcPairingError(timeoutCode)), timeoutMs)
      listen({ signal: scope.signal }, resolve, reject)
    })
    await interruptible(signal, event)
  } finally {
    scope.abort()
    clearTimeout(timeout)
  }
}
