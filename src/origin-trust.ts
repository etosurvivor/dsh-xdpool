import type { IncomingMessage } from 'node:http'

export type TrustedHosts = readonly string[]

/** Only loopback browser origins may change plugin configuration. */
export function originTrusted(req: IncomingMessage, _trustedHosts?: TrustedHosts): boolean {
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    const { hostname } = new URL(origin)
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
  } catch {
    return false
  }
}
