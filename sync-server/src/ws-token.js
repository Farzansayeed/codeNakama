import { createHmac, timingSafeEqual } from 'node:crypto'

export function signWsToken({ userId, room, expiresAt }, secret) {
  const payloadPart = Buffer.from(JSON.stringify({
    sub: userId,
    room,
    exp: expiresAt,
  })).toString('base64url')
  const signature = createHmac('sha256', secret).update(payloadPart).digest('base64url')
  return `${payloadPart}.${signature}`
}

export function verifyWsToken(token, {
  secret,
  room,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (typeof token !== 'string') return false
  const parts = token.split('.')
  if (parts.length !== 2) return false
  const [payloadPart, signaturePart] = parts
  if (!payloadPart || !signaturePart) return false

  // Check the signature over the raw payload part before decoding or parsing it.
  const expected = createHmac('sha256', secret).update(payloadPart).digest()
  const provided = Buffer.from(signaturePart, 'base64url')
  if (provided.length !== expected.length) return false
  if (!timingSafeEqual(provided, expected)) return false
  if (provided.toString('base64url') !== signaturePart) return false

  let payload
  try {
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'))
  } catch {
    return false
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false
  if (!Number.isInteger(payload.sub) || payload.sub <= 0) return false
  if (payload.room !== room) return false
  if (!Number.isInteger(payload.exp) || payload.exp <= nowSeconds) return false
  return true
}
