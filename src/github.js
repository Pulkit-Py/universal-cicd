import { createHmac, timingSafeEqual } from "node:crypto"

export function verifySignature(body, header, secret) {
  if (!secret) return false
  if (typeof header !== "string" || !/^sha256=[a-f0-9]{64}$/.test(header)) return false
  const expected = createHmac("sha256", secret).update(body).digest()
  const received = Buffer.from(header.slice(7), "hex")
  return timingSafeEqual(expected, received)
}

/** Returns the commit SHA when the push is for this service, otherwise null. */
export function validatePush(payload, service) {
  if (payload?.repository?.full_name !== service.repository) return null
  if (payload.ref !== `refs/heads/${service.branch}` || payload.deleted === true) return null
  const sha = payload.after
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha) || /^0+$/.test(sha)) return null
  return sha
}
