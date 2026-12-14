import { WebRtcPairingError } from './pairing-error.js'

const pairingIdLength = 8
const maxCompressedSdpLength = 24_000
const maxUrlSdpLength = (maxCompressedSdpLength * 4) / 3
const maxQrPayloadLength = ((pairingIdLength + maxCompressedSdpLength) * 3) / 2
const maxDecodedSdpLength = 64_000
const base45Alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'
const qrVersion = '1'
const qrTerminator = ':'

export type SdpPayload = Uint8Array<ArrayBuffer>

export function createPairingId() {
  return formatPairingId(crypto.getRandomValues(new Uint8Array(pairingIdLength)))
}

export async function encodePairingCode(id: string, sdp: string, signal: AbortSignal) {
  if (sdp.length > maxDecodedSdpLength) throw new WebRtcPairingError('invalid-code')
  const stream = new Blob([sdp]).stream().pipeThrough(new CompressionStream('deflate'), { signal })
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
  if (bytes.length > maxCompressedSdpLength) throw new WebRtcPairingError('invalid-code')
  const urlSdp = btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')

  const qrBytes = new Uint8Array(pairingIdLength + bytes.length)
  for (let i = 0; i < pairingIdLength; i++) {
    qrBytes[i] = Number.parseInt(id.slice(i * 2, i * 2 + 2), 16)
  }
  qrBytes.set(bytes, pairingIdLength)

  return {
    urlToken: `${id}.${urlSdp}`,
    qrText: `${qrVersion}${encodeBase45(qrBytes)}${qrTerminator}`,
  }
}

export async function decodeSdp(payload: SdpPayload, signal: AbortSignal) {
  try {
    const reader = new Blob([payload])
      .stream()
      .pipeThrough(new DecompressionStream('deflate'), { signal })
      .getReader()
    const decoder = new TextDecoder('utf-8', { fatal: true })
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

export function parsePairingCode(text: string): { id: string; payload: SdpPayload } | undefined {
  const code = text.trim()
  if (code.startsWith(qrVersion) && code.endsWith(qrTerminator)) {
    const encoded = code.slice(qrVersion.length, -qrTerminator.length)
    if (encoded.length > maxQrPayloadLength) return
    const bytes = decodeBase45(encoded)
    if (!bytes || bytes.length <= pairingIdLength) return
    return {
      id: formatPairingId(bytes.subarray(0, pairingIdLength)),
      payload: bytes.subarray(pairingIdLength),
    }
  }

  // Check the fixed-width prefix before decoding or allocating the payload.
  if (!/^[a-f\d]{16}\./.test(code)) return
  const id = code.slice(0, pairingIdLength * 2)
  const payload = code.slice(id.length + 1)
  if (payload.length > maxUrlSdpLength || !/^[A-Za-z0-9_-]+$/.test(payload)) {
    throw new WebRtcPairingError('invalid-code')
  }
  try {
    const binary = atob(payload.replaceAll('-', '+').replaceAll('_', '/'))
    return { id, payload: Uint8Array.from(binary, char => char.charCodeAt(0)) }
  } catch (cause) {
    throw new WebRtcPairingError('invalid-code', { cause })
  }
}

function formatPairingId(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function encodeBase45(bytes: Uint8Array) {
  let encoded = ''
  for (let i = 0; i < bytes.length; i += 2) {
    const hasPair = i + 1 < bytes.length
    const value = hasPair ? bytes[i] * 256 + bytes[i + 1] : bytes[i]
    encoded += base45Alphabet[value % 45] + base45Alphabet[Math.floor(value / 45) % 45]
    if (hasPair) encoded += base45Alphabet[Math.floor(value / (45 * 45))]
  }
  return encoded
}

function decodeBase45(encoded: string) {
  if (encoded.length % 3 === 1) return
  const bytes = new Uint8Array(Math.floor((encoded.length * 2) / 3))
  for (let i = 0, offset = 0; i < encoded.length; i += 3) {
    const low = base45Alphabet.indexOf(encoded[i])
    const middle = base45Alphabet.indexOf(encoded[i + 1])
    if (low < 0 || middle < 0) return
    const lowValue = low + middle * 45

    if (i + 2 === encoded.length) {
      if (lowValue > 255) return
      bytes[offset] = lowValue
    } else {
      const high = base45Alphabet.indexOf(encoded[i + 2])
      const value = lowValue + high * 45 * 45
      if (high < 0 || value > 65_535) return
      bytes[offset++] = Math.floor(value / 256)
      bytes[offset++] = value % 256
    }
  }
  return bytes
}
