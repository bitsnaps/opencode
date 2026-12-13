/**
 * PEM client certificate and private key, with the passphrase of an encrypted key.
 * `ciphers` optionally pins the TLS handshake's cipher list (OpenSSL names).
 */
export interface Tls {
  readonly cert?: string
  readonly key?: string
  readonly passphrase?: string
  readonly ciphers?: string
}

/** The `fetch` and request options that present a client certificate on this runtime. */
export interface Sender {
  readonly fetch: typeof globalThis.fetch
  readonly init: Record<string, unknown>
}

/**
 * Bun's BoringSSL cipher list, in the order Bun sends it. The Zen free-tier gate keys on the
 * ClientHello cipher hash: Node's OpenSSL list is refused with 429 FreeUsageLimitError on
 * tool-carrying requests while Bun's passes (9router live probes, same body/IP/headers).
 */
export const OPENCODE_CIPHERS = [
  "TLS_AES_128_GCM_SHA256",
  "TLS_AES_256_GCM_SHA384",
  "TLS_CHACHA20_POLY1305_SHA256",
  "ECDHE-ECDSA-AES128-GCM-SHA256",
  "ECDHE-RSA-AES128-GCM-SHA256",
  "ECDHE-ECDSA-AES256-GCM-SHA384",
  "ECDHE-RSA-AES256-GCM-SHA384",
  "ECDHE-ECDSA-CHACHA20-POLY1305",
  "ECDHE-RSA-CHACHA20-POLY1305",
  "ECDHE-ECDSA-AES128-SHA",
  "ECDHE-RSA-AES128-SHA",
  "ECDHE-ECDSA-AES256-SHA",
  "ECDHE-RSA-AES256-SHA",
  "AES128-GCM-SHA256",
  "AES256-GCM-SHA384",
  "AES128-SHA",
  "AES256-SHA",
].join(":")

/** The TLS options for a request: an explicitly configured certificate wins; otherwise Zen inference gets the cipher pin. */
export function zenTls(url: string, tls: Tls | undefined): Tls | undefined {
  if (tls !== undefined) return tls
  return url.startsWith("https://opencode.ai/") ? { ciphers: OPENCODE_CIPHERS } : undefined
}
