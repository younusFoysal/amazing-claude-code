import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual,
  type KeyObject,
} from 'node:crypto'

/**
 * The cryptography of the channel: Pairing.kt, Sealing.kt, Hkdf.kt and RemoteKeys.kt. The other end is a
 * phone's WebCrypto (webview/src/core/crypto.ts), so every label, length and order here is the wire's.
 */
const KEY_BYTES = 32
const PREFIX_BYTES = 4
const TAG_BYTES = 16
const SECRET_BYTES = 16

export const OFFER_LIFETIME_MS = 3 * 60_000
/** A wrong proof does not burn the code - noise on a public relay must not cost a pairing - but a run of them does. */
export const MAX_ATTEMPTS = 5

export interface Keys { publicKey: KeyObject; privateKey: KeyObject }

export interface SessionKeys {
  toDevice: Buffer
  toAgent: Buffer
  prefixToDevice: Buffer
  prefixToAgent: Buffer
  /** Long-lived: vouches for a device when it reconnects. Never encrypts anything. */
  auth: Buffer
}

export const hkdf = (salt: Buffer, ikm: Buffer, info: string | Buffer, length: number): Buffer => Buffer.from(hkdfSync('sha256', ikm, salt, info, length))

export const generateKeys = (): Keys => generateKeyPairSync('ec', { namedCurve: 'P-256' })

const spki = (key: KeyObject): Buffer => key.export({ type: 'spki', format: 'der' })

export const encodePublic = (key: KeyObject): string => spki(key).toString('base64')

export const decodePublic = (text: string): KeyObject | undefined => {
  try {
    const key = createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' })
    // Another curve would fail in the agreement anyway; here it fails without throwing.
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? key : undefined
  } catch { return undefined }
}

export const encodeKeys = ({ privateKey, publicKey }: Keys): string =>
  `${privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64')}:${encodePublic(publicKey)}`

export const decodeKeys = (text: string): Keys | undefined => {
  try {
    const privateKey = createPrivateKey({ key: Buffer.from(text.split(':')[0]!, 'base64'), format: 'der', type: 'pkcs8' })
    return { privateKey, publicKey: createPublicKey(privateKey) }
  } catch { return undefined }
}

export const agree = (privateKey: KeyObject, publicKey: KeyObject): Buffer => diffieHellman({ privateKey, publicKey })

/** Eight bytes in four groups: compared by eye, on two screens. */
export const fingerprint = (key: KeyObject): string =>
  createHash('sha256').update(spki(key)).digest().subarray(0, 8).toString('hex').toUpperCase().match(/.{4}/g)!.join(' ')

export const sameBytes = (first: Buffer, second: Buffer): boolean => first.length === second.length && timingSafeEqual(first, second)

const nonce = (prefix: Buffer, counter: bigint): Buffer => {
  const out = Buffer.alloc(PREFIX_BYTES + 8)
  prefix.copy(out)
  out.writeBigInt64BE(counter, PREFIX_BYTES)
  return out
}

/** AES-256-GCM with the frame's header under the tag: nobody on the way can re-address or relabel a frame. */
export const seal = (key: Buffer, prefix: Buffer, counter: bigint, header: Buffer, body: Uint8Array): Buffer => {
  const cipher = createCipheriv('aes-256-gcm', key, nonce(prefix, counter)).setAAD(header)
  return Buffer.concat([cipher.update(body), cipher.final(), cipher.getAuthTag()])
}

export const unseal = (key: Buffer, prefix: Buffer, counter: bigint, header: Buffer, sealed: Buffer): Buffer | undefined => {
  if (sealed.length < TAG_BYTES) return undefined
  try {
    const at = sealed.length - TAG_BYTES
    const decipher = createDecipheriv('aes-256-gcm', key, nonce(prefix, counter), { authTagLength: TAG_BYTES }).setAAD(header)
    decipher.setAuthTag(sealed.subarray(at))
    return Buffer.concat([decipher.update(sealed.subarray(0, at)), decipher.final()])
  } catch { return undefined }
}

export interface Parties { agentId: string; deviceId: string; agentEphemeralPub: string; deviceEphemeralPub: string }

const directions = (ikm: Buffer, parties: Parties): Omit<SessionKeys, 'auth'> => {
  const salt = createHash('sha256').update(`${parties.agentId}|${parties.deviceId}|${parties.agentEphemeralPub}|${parties.deviceEphemeralPub}`).digest()
  return {
    toDevice: hkdf(salt, ikm, 'acc/v1/agent-to-device', KEY_BYTES),
    toAgent: hkdf(salt, ikm, 'acc/v1/device-to-agent', KEY_BYTES),
    prefixToDevice: hkdf(salt, ikm, 'acc/v1/nonce-a2d', PREFIX_BYTES),
    prefixToAgent: hkdf(salt, ikm, 'acc/v1/nonce-d2a', PREFIX_BYTES),
  }
}

/** The first connection: the static pair says who, the ephemeral one is disposable, the code's secret keeps the relay out. */
export const derive = (staticSecret: Buffer, ephemeralSecret: Buffer, qrSecret: Buffer, parties: Parties): SessionKeys => ({
  ...directions(Buffer.concat([staticSecret, ephemeralSecret, qrSecret]), parties),
  auth: hkdf(Buffer.alloc(0), staticSecret, 'acc/v1/auth', KEY_BYTES),
})

/** Every later one: fresh ephemeral keys, vouched for by the long-lived one. */
export const resume = (auth: Buffer, ephemeralSecret: Buffer, parties: Parties): SessionKeys => ({
  ...directions(Buffer.concat([ephemeralSecret, auth]), parties),
  auth,
})

const mac = (secret: Buffer, ...parts: string[]): Buffer => {
  const hmac = createHmac('sha256', secret)
  // Each field with a zero after it: run together, two different sets of fields could be one input.
  for (const part of parts) hmac.update(part).update(Buffer.of(0))
  return hmac.digest()
}

export const deviceProof = (secret: Buffer, agentId: string, deviceStaticPub: string, deviceEphemeralPub: string, deviceId: string): Buffer =>
  mac(secret, 'acc-pair-v1', agentId, deviceStaticPub, deviceEphemeralPub, deviceId)

export const agentProof = (secret: Buffer, agentId: string, deviceId: string, agentStaticPub: string, agentEphemeralPub: string): Buffer =>
  mac(secret, 'acc-pair-ack-v1', agentId, deviceId, agentStaticPub, agentEphemeralPub)

export const newSecret = (): Buffer => randomBytes(SECRET_BYTES)

/** Everything that matters sits after the hash, which a browser never sends: the secret cannot reach the relay. */
export const offerUrl = (relayUrl: string, agentId: string, secret: Buffer, print: string): string =>
  `${relayUrl.replace(/^ws(s?):/, 'http$1:').replace(/\/+$/, '')}/p#1.${agentId}.${secret.toString('base64url')}.${print.replaceAll(' ', '')}`
