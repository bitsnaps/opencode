import { describe, expect, test } from "bun:test"
import { OPENCODE_CIPHERS, zenTls } from "../src/effect/client-tls/client-tls"

describe("zenTls", () => {
  test("pins Bun ciphers for Zen inference requests without a certificate", () => {
    expect(zenTls("https://opencode.ai/zen/v1/chat/completions", undefined)).toEqual({ ciphers: OPENCODE_CIPHERS })
    expect(OPENCODE_CIPHERS.startsWith("TLS_AES_128_GCM_SHA256:")).toBe(true)
  })

  test("leaves other hosts alone", () => {
    expect(zenTls("https://example.com/v1/chat/completions", undefined)).toBeUndefined()
    expect(zenTls("http://opencode.ai/zen/v1/chat/completions", undefined)).toBeUndefined()
  })

  test("an explicitly configured certificate wins over the pin", () => {
    const tls = { cert: "cert", key: "key" }
    expect(zenTls("https://opencode.ai/zen/v1/chat/completions", tls)).toBe(tls)
  })
})
