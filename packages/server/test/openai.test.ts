import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { serveRoutes } from "./fixture/routes"

const options = {
  app: { version: "test-version" },
  database: { path: ":memory:" },
  config: { project: false },
  models: { fetch: false },
  fs: { filewatcher: false },
} as const

it.live("keeps OpenAI-compatible routes disabled by default", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make(options)
    const response = yield* Effect.promise(() => handler(new Request("http://opencode.local/v1/models")))
    expect(response.status).toBe(404)
  }),
)

it.live("uses bearer server auth and lists available models", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({ ...options, password: "secret", openaiCompatible: true })
    const request = (authorization?: string) =>
      Effect.promise(() =>
        handler(
          new Request("http://opencode.local/v1/models", {
            headers: authorization ? { authorization } : undefined,
          }),
        ),
      )
    expect((yield* request()).status).toBe(401)
    expect((yield* request("Bearer invalid")).status).toBe(401)
    const response = yield* request("Bearer secret")
    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toEqual({
      object: "list",
      data: expect.any(Array),
    })
  }),
)

it.live("rejects unsupported Chat Completions fields without executing a session", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({ ...options, password: "secret", openaiCompatible: true })
    const response = yield* Effect.promise(() =>
      handler(
        new Request("http://opencode.local/v1/chat/completions", {
          method: "POST",
          headers: { authorization: "Bearer secret", "content-type": "application/json" },
          body: JSON.stringify({
            model: "provider/model",
            messages: [{ role: "user", content: "hello" }],
            unsupported_option: true,
          }),
        }),
      ),
    )
    expect(response.status).toBe(400)
    expect(yield* Effect.promise(() => response.json())).toEqual({
      error: { message: 'Unsupported request field: "unsupported_option".', type: "invalid_request_error" },
    })
  }),
)

it.live("validates and applies supported Chat Completions generation parameters", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture
    const invalid = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Say hello" }],
      max_tokens: 0,
    })
    expect(invalid.status).toBe(400)

    const invalidEffort = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Say hello" }],
      reasoning_effort: "extreme",
    })
    expect(invalidEffort.status).toBe(400)

    const invalidTemperature = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Say hello" }],
      temperature: 2.1,
    })
    expect(invalidTemperature.status).toBe(400)

    const conflicting = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Say hello" }],
      max_tokens: 7,
      max_completion_tokens: 9,
    })
    expect(conflicting.status).toBe(400)

    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Say hello" }],
      max_tokens: 7,
      reasoning_effort: "high",
      temperature: 0.4,
      top_p: 0.8,
      presence_penalty: 0.2,
      frequency_penalty: -0.3,
      seed: 123,
      stop: ["END", "DONE"],
      verbosity: "low",
      service_tier: "default",
      n: 1,
    })
    expect(response.status).toBe(200)
    expect(fixture.requests.at(-1)).toMatchObject({
      max_completion_tokens: 7,
      reasoning_effort: "high",
      temperature: 0.4,
      top_p: 0.8,
      presence_penalty: 0.2,
      frequency_penalty: -0.3,
      seed: 123,
      stop: ["END", "DONE"],
      verbosity: "low",
      service_tier: "default",
    })

    const alias = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Say hello" }],
      max_completion_tokens: 9,
    })
    expect(alias.status).toBe(200)
    expect(fixture.requests.at(-1)).toMatchObject({ max_completion_tokens: 9 })

    const multiple = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Say hello" }],
      n: 2,
    })
    expect(multiple.status).toBe(400)
  }),
  15_000,
)

it.live("returns a non-streaming completion from a fresh OpenCode session", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [
        { role: "system", content: "Answer concisely." },
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer" },
        { role: "user", content: "Latest question" },
      ],
    })
    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      object: "chat.completion",
      model: "fixture/chat",
      choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    })
    const history = fixture.requests.find((body) => (JSON.stringify(body) ?? "").includes("Answer concisely."))
    expect(history).toMatchObject({
      model: "chat",
      messages: expect.arrayContaining([
        expect.objectContaining({ role: "system", content: expect.stringContaining("Answer concisely.") }),
        expect.objectContaining({
          role: "user",
          content: expect.stringContaining('"role":"assistant","content":"Earlier answer"'),
        }),
        expect.objectContaining({ role: "user", content: expect.stringContaining("Latest question") }),
      ]),
    })
  }),
  15_000,
)

it.live("streams completion chunks through the session event stream", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Say hello" }],
      stream: true,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const body = yield* Effect.promise(() => response.text())
    expect(body).toContain('"delta":{"role":"assistant"}')
    expect(body).toContain('"delta":{"content":"Hello"}')
    expect(body).toContain('"finish_reason":"stop"')
    expect(body).toContain('"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}')
    expect(body.match(/data: \[DONE\]/g)).toHaveLength(1)
    expect(body).toEndWith("data: [DONE]\n\n")
    expect(body.indexOf('"delta":{"role":"assistant"}')).toBeLessThan(body.indexOf('"delta":{"content":"Hello"}'))
  }),
)

const completionFixture = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped("opencode-openai-api-")
  const requests: unknown[] = []
  const server = yield* serveRoutes({
    ...options,
    openaiCompatible: true,
    config: {
      directory: tmp.path,
      project: false,
      content: JSON.stringify({
        providers: {
          fixture: {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "http://provider.test/v1", apiKey: "fixture-key" },
            models: { chat: {} },
          },
        },
      }),
    },
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      requests.push(await request.clone().json())
      return new Response(
        [
          `data: ${JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: "chat",
            choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }],
          })}\n\n`,
          `data: ${JSON.stringify({
            id: "fixture",
            object: "chat.completion.chunk",
            created: 1,
            model: "chat",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          })}\n\n`,
          "data: [DONE]\n\n",
        ].join(""),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  yield* server.pluginsLoaded(tmp.path)
  return {
    requests,
    request: (body: unknown) => {
      const url = new URL("/v1/chat/completions", "http://opencode.local")
      url.searchParams.set("location[directory]", tmp.path)
      return Effect.promise(() =>
        server.fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    },
  }
})
