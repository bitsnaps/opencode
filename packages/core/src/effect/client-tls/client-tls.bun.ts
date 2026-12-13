import type { Sender, Tls } from "./client-tls.js"

// Bun's fetch takes the client certificate per request. Its BoringSSL handshake already offers
// the cipher list some upstreams pin to, so `ciphers` is a Node-side concern only.
export function sender(tls: Tls): Sender | undefined {
  if (tls.cert === undefined) return { fetch: globalThis.fetch, init: {} }
  return { fetch: globalThis.fetch, init: { tls: { cert: tls.cert, key: tls.key, passphrase: tls.passphrase } } }
}

export { zenTls } from "./client-tls.js"

export * as ClientTls from "./client-tls.bun.js"
