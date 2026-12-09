import { WebRtcPairingError } from './pairing-error.js'

const maxEncodedSdpLength = 32_000
const maxDecodedSdpLength = 64_000

export async function encodeSdp(sdp: string, signal: AbortSignal) {
  const stream = new Blob([sdp]).stream().pipeThrough(new CompressionStream('deflate'), { signal })
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

export async function decodeSdp(encoded: string, signal: AbortSignal) {
  if (!encoded || encoded.length > maxEncodedSdpLength) throw new WebRtcPairingError('invalid-code')
  try {
    const bytes = Uint8Array.from(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), char =>
      char.charCodeAt(0),
    )
    const reader = new Blob([bytes])
      .stream()
      .pipeThrough(new DecompressionStream('deflate'), { signal })
      .getReader()
    const decoder = new TextDecoder()
    let sdp = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      sdp += decoder.decode(value, { stream: true })
      if (sdp.length > maxDecodedSdpLength) {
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

export function splitCode(text: string) {
  const [id, encoded, ...extra] = text.trim().split('.')
  if (encoded !== undefined && !extra.length) return { id, encoded }
}
