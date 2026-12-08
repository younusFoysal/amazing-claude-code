/** The envelope the relay sees: 42 bytes of header and a body it cannot read. Mirrors Frame.kt, webview/src/core/frame.ts and relay/src/wire/frame.ts. */
export const HEADER_BYTES = 42
export const ADDRESS_BYTES = 16
export const WIRE_VERSION = 1
/** The relay's ceiling: a frame over it does not arrive, it closes the line. */
export const MAX_FRAME_BYTES = 256 * 1024
export const FRAME_BODY_BYTES = MAX_FRAME_BYTES - HEADER_BYTES - 16

export const SEALED = 0x01
export const CONTROL = 0x02
export const PUSH = 0x03

export interface Envelope { type: number; to: Buffer; from: Buffer; counter: bigint; body: Buffer }

export const buildFrame = (type: number, to: Buffer, from: Buffer, counter: bigint, body: Uint8Array): Buffer => {
  if (to.length !== ADDRESS_BYTES || from.length !== ADDRESS_BYTES) throw new Error('an address is exactly 16 bytes')
  const frame = Buffer.alloc(HEADER_BYTES + body.length)
  frame[0] = WIRE_VERSION
  frame[1] = type
  to.copy(frame, 2)
  from.copy(frame, 18)
  frame.writeBigInt64BE(counter, 34)
  frame.set(body, HEADER_BYTES)
  return frame
}

export const parseFrame = (raw: Buffer): Envelope => {
  if (raw.length < HEADER_BYTES) throw new Error('frame shorter than its header')
  if (raw.length > MAX_FRAME_BYTES) throw new Error('frame over the size limit')
  if (raw[0] !== WIRE_VERSION) throw new Error(`unknown wire version ${raw[0]}`)
  const type = raw[1]!
  if (type !== SEALED && type !== CONTROL && type !== PUSH) throw new Error(`unknown frame type ${type}`)
  // Signed, as in Kotlin: a counter past 2^63 is a negative one, and is refused as that.
  return { type, to: raw.subarray(2, 18), from: raw.subarray(18, 34), counter: raw.readBigInt64BE(34), body: raw.subarray(HEADER_BYTES) }
}

export const encodeAddress = (address: Buffer): string => address.toString('base64url')

export const decodeAddress = (text: string): Buffer => {
  const bytes = /^[A-Za-z0-9_-]{22}$/.test(text) ? Buffer.from(text, 'base64url') : undefined
  if (bytes?.length !== ADDRESS_BYTES) throw new Error('an address is exactly 16 bytes')
  return bytes
}
