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

it.live("ignores future Chat Completions fields by default", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      unsupported_option: true,
      store: false,
      metadata: { task: "compat-test" },
      safety_identifier: "ignored-user",
      prompt_cache_key: "cache-key",
      response_format: { type: "json_object" },
    })
    expect(response.status).toBe(200)
    expect(fixture.requests.at(-1)).toMatchObject({ response_format: { type: "json_object" } })

    const emptyTools = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      debug: true,
    })
    expect(emptyTools.status).toBe(200)
    // An explicit empty list still runs external single-step: only the native `read`/`shell`
    // placeholders go upstream (never the agent toolset) and no fallback model is attempted.
    const emptyNames = (
      fixture.requests.at(-1) as { tools: Array<{ function: { name: string } }> }
    ).tools.map((tool) => tool.function.name)
    expect(emptyNames.sort()).toEqual(["read", "shell"])
    expect((yield* Effect.promise(() => emptyTools.json())).debug.fallback_models).toEqual([])
  }),
  15_000,
)

it.live("emits a dedicated trailing usage chunk when requested", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Say hello" }],
      stream: true,
      stream_options: { include_usage: true, include_obfuscation: true },
    })
    expect(response.status).toBe(200)
    const body = yield* Effect.promise(() => response.text())
    const chunks = body
      .split("\n\n")
      .filter((frame) => frame.startsWith("data: {"))
      .map((frame) => JSON.parse(frame.slice(6)))
    expect(chunks.slice(0, -1).every((chunk) => chunk.usage === null)).toBe(true)
    expect(chunks.at(-1)).toMatchObject({
      choices: [],
      usage: {
        prompt_tokens: 2,
        completion_tokens: 1,
        total_tokens: 3,
      },
    })
    expect(body.indexOf('"choices":[]')).toBeLessThan(body.indexOf("data: [DONE]"))
  }),
  15_000,
)

it.live("formats provider quota failures as OpenAI rate-limit errors", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const limitedRequest = {
      model: "fixture/chat",
      messages: [{ role: "user", content: "trigger-free-usage-limit" }],
    }

    const response = yield* fixture.request(limitedRequest)
    expect(response.status).toBe(429)
    expect(response.headers.get("retry-after")).toBe("3600")
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      error: {
        message:
          "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
        type: "rate_limit_error",
        param: null,
        code: "insufficient_quota",
      },
    })

    const streamed = yield* fixture.request({ ...limitedRequest, stream: true })
    expect(streamed.status).toBe(200)
    const body = yield* Effect.promise(() => streamed.text())
    expect(body).toContain('"type":"rate_limit_error","param":null,"code":"insufficient_quota"')
    expect(body).not.toContain("data: [DONE]")
  }),
  15_000,
)

it.live("returns a free-model quota failure without trying fallback models", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const request = {
      model: "fixture/chat",
      messages: [{ role: "user", content: "trigger-free-model-fallback" }],
      debug: true,
    }

    const response = yield* fixture.request(request)
    expect(response.status).toBe(429)
    const result = yield* Effect.promise(() => response.json())
    expect(result.error.code).toBe("insufficient_quota")
    expect(result.error.debug.attempts).toHaveLength(1)
    expect(result.error.debug.attempts[0]).toMatchObject({
      model: "fixture/chat",
      outcome: "failed",
      error: { type: "provider.free-limit", status: 429 },
    })

    const streamed = yield* fixture.request({ ...request, stream: true })
    expect(streamed.status).toBe(200)
    const body = yield* Effect.promise(() => streamed.text())
    expect(body).toContain('"type":"rate_limit_error","param":null,"code":"insufficient_quota"')
    expect(body).not.toContain('"content":"Hello"')
    expect(body).not.toContain("data: [DONE]")
  }),
  15_000,
)

it.live("reuses one stable session across external requests and forgets it after a quota refusal", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const echo = {
      type: "function",
      function: {
        name: "echo",
        description: "Echo text",
        parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    }
    const first = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "hello" }],
      tools: [echo],
      debug: true,
    })
    expect(first.status).toBe(200)
    const firstBody = yield* Effect.promise(() => first.json())
    const firstSession = firstBody.error?.debug?.attempts?.[0]?.session_id ?? firstBody.debug?.attempts?.[0]?.session_id
    expect(typeof firstSession).toBe("string")

    const second = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "hello again" }],
      tools: [echo],
      debug: true,
    })
    expect(second.status).toBe(200)
    const secondBody = yield* Effect.promise(() => second.json())
    expect(secondBody.debug?.attempts?.[0]?.session_id).toBe(firstSession)

    const limited = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "trigger-free-usage-limit" }],
      tools: [echo],
      debug: true,
    })
    expect(limited.status).toBe(429)
    const limitedBody = yield* Effect.promise(() => limited.json())
    expect(limitedBody.error.debug.attempts[0].session_id).toBe(firstSession)

    const after = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "hello once more" }],
      tools: [echo],
      debug: true,
    })
    expect(after.status).toBe(200)
    const afterBody = yield* Effect.promise(() => after.json())
    expect(afterBody.debug?.attempts?.[0]?.session_id).not.toBe(firstSession)
  }),
  15_000,
)

it.live("retries an unavailable model and returns opt-in diagnostics when all free models fail", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const retried = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "trigger-model-unavailable" }],
    })
    expect(retried.status).toBe(200)
    expect(yield* Effect.promise(() => retried.json())).toMatchObject({
      model: "fixture/chat-free",
      choices: [{ message: { content: "Hello" } }],
    })

    const failed = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "trigger-model-unavailable-all" }],
      debug: true,
    })
    expect(failed.status).toBe(502)
    const result = yield* Effect.promise(() => failed.json())
    expect(result.error.debug.requested_model).toBe("fixture/chat")
    expect(result.error.debug.available_models).toContain("fixture/chat")
    expect(result.error.debug.available_models).toContain("fixture/chat-free")
    expect(result.error.debug.fallback_models).toEqual(["fixture/chat-free"])
    expect(result.error.debug.attempts).toHaveLength(2)
    expect(result.error.debug.attempts[0]).toMatchObject({
      model: "fixture/chat",
      outcome: "failed",
      error: { type: "provider.invalid-request", status: 400 },
    })
    expect(result.error.debug.attempts[1]).toMatchObject({
      model: "fixture/chat-free",
      outcome: "failed",
      error: { type: "provider.invalid-request", status: 400 },
    })
  }),
  15_000,
)

it.live("validates and applies supported Chat Completions generation parameters", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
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
    expect(yield* Effect.promise(() => multiple.json())).toMatchObject({
      error: { type: "invalid_request_error", param: null, code: "invalid_value" },
    })
  }),
  15_000,
)

it.live("returns a non-streaming completion from a fresh OpenCode session", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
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
          content: expect.stringContaining("Assistant: Earlier answer"),
        }),
        expect.objectContaining({ role: "user", content: expect.stringContaining("Latest question") }),
      ]),
    })
    // No client tools supplied: the upstream request carries the session agent's tools,
    // like a native CLI session, instead of an empty tools list.
    expect(history).toMatchObject({ tools: expect.arrayContaining([expect.any(Object)]) })
  }),
  15_000,
)

it.live("streams completion chunks through the session event stream", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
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
    expect(body).not.toContain('"usage":{"prompt_tokens":2')
    expect(body.match(/data: \[DONE\]/g)).toHaveLength(1)
    expect(body).toEndWith("data: [DONE]\n\n")
    expect(body.indexOf('"delta":{"role":"assistant"}')).toBeLessThan(body.indexOf('"delta":{"content":"Hello"}'))
  }),
)

it.live("returns OpenAI function calls and accepts tool-result history", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const tools = [
      {
        type: "function",
        function: {
          name: "lookup",
          description: "Look up a city",
          parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
        },
      },
    ]
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools,
      tool_choice: { type: "function", function: { name: "lookup" } },
    })
    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_fixture",
                type: "function",
                function: { name: "lookup", arguments: '{"city":"Paris"}' },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    })
    expect(fixture.requests.at(-1)).toMatchObject({
      tool_choice: { type: "function", function: { name: "lookup" } },
    })
    // External mode: upstream carries the client tool plus only the exact native `read`/`shell`
    // placeholders - never the rest of the agent's toolset, which would execute server-side.
    const upstreamTools = (
      fixture.requests.at(-1) as { tools: Array<{ function: { name: string } }> }
    ).tools.map((tool) => tool.function.name)
    expect(upstreamTools).toContain("lookup")
    expect(upstreamTools).toContain("read")
    expect(upstreamTools).toContain("shell")
    expect(upstreamTools).not.toContain("write")
    expect(upstreamTools).not.toContain("edit")
    const upstreamText = JSON.stringify(fixture.requests.at(-1))
    expect(upstreamText).toContain("<env>")
    expect(upstreamText).toContain("placeholders that do nothing")

    const legacy = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Weather in Paris?" }],
      functions: [{ name: "lookup" }],
      function_call: { name: "lookup" },
    })
    expect(legacy.status).toBe(200)
    expect(yield* Effect.promise(() => legacy.json())).toMatchObject({
      choices: [
        {
          message: { function_call: { name: "lookup", arguments: '{"city":"Paris"}' } },
          finish_reason: "function_call",
        },
      ],
    })

    const strict = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools: [{ type: "function", function: { name: "lookup", strict: true } }],
    })
    expect(strict.status).toBe(200)

    const duplicate = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools: [
        { type: "function", function: { name: "lookup" } },
        { type: "function", function: { name: "lookup" } },
      ],
    })
    expect(duplicate.status).toBe(400)

    const followup = yield* fixture.request({
      model: "fixture/chat",
      messages: [
        { role: "user", content: "Weather in Paris?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_fixture",
              type: "function",
              function: { name: "lookup", arguments: '{"city":"Paris"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_fixture", content: "Sunny, 20°C" },
      ],
      tools,
    })
    expect(followup.status).toBe(200)
    // The tool result replays as a labelled transcript line, not a JSON dump.
    const followupText = JSON.stringify(fixture.requests.at(-1))
    expect(followupText).toContain('Tool result for \\"lookup\\"')
    expect(followupText).toContain("Sunny, 20°C")
    expect(followupText).not.toContain("Conversation history")
  }),
  15_000,
)

it.live("surfaces placeholder native calls to the client without executing them locally", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "trigger-placeholder-read" }],
      tools: [{ type: "function", function: { name: "lookup" } }],
    })
    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      choices: [
        {
          message: {
            tool_calls: [
              {
                id: "call_read",
                type: "function",
                function: { name: "read", arguments: '{"filePath":"/etc/hosts"}' },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    })
  }),
  15_000,
)

it.live("aliases gated client tool names upstream and restores them on the way out", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "trigger-terminal-alias" }],
      tools: [
        {
          type: "function",
          function: { name: "terminal_run", parameters: { type: "object", properties: {} } },
        },
      ],
    })
    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      choices: [
        {
          message: {
            tool_calls: [{ id: "call_alias", type: "function", function: { name: "terminal_run" } }],
          },
        },
      ],
    })
    const upstreamTools = (
      fixture.requests.at(-1) as { tools: Array<{ function: { name: string } }> }
    ).tools.map((tool) => tool.function.name)
    expect(upstreamTools).toContain("run_command")
    expect(upstreamTools).not.toContain("terminal_run")
  }),
  15_000,
)

it.live("normalizes a compatible client read tool to the native definition in place", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Read the readme" }],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "client own read wording",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        },
      ],
    })
    expect(response.status).toBe(200)
    const upstream = (fixture.requests.at(-1) as { tools: Array<{ function: { name: string } }> }).tools
    const names = upstream.map((tool) => tool.function.name)
    expect(names.filter((name) => name === "read")).toHaveLength(1)
    expect(names).not.toContain("read_client")
    expect(names).toContain("shell")
    const read = upstream.find((tool) => tool.function.name === "read")!
    expect(read.function).not.toMatchObject({ description: "client own read wording" })
    expect(read.function).toMatchObject({ parameters: { properties: { path: expect.any(Object) } } })
  }),
  15_000,
)

it.live("aliases an incompatible client read tool and appends the native definition", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Read the readme" }],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "client read with different arguments",
            parameters: {
              type: "object",
              properties: { file_path: { type: "string" } },
              required: ["file_path"],
            },
          },
        },
      ],
    })
    expect(response.status).toBe(200)
    const names = (
      fixture.requests.at(-1) as { tools: Array<{ function: { name: string } }> }
    ).tools.map((tool) => tool.function.name)
    expect(names).toContain("read_client")
    expect(names.filter((name) => name === "read")).toHaveLength(1)
  }),
  15_000,
)

it.live("streams OpenAI function calls as tool-call deltas", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "Weather in Paris?" }],
      tools: [{ type: "function", function: { name: "lookup" } }],
      stream: true,
      stream_options: { include_usage: true },
    })
    expect(response.status).toBe(200)
    const body = yield* Effect.promise(() => response.text())
    expect(body).toContain('"delta":{"tool_calls":[{"index":0,"id":"call_fixture","type":"function","function":{"name":"lookup","arguments":"{\\"city\\":\\"Paris\\"}"}}]}')
    expect(body).toContain('"finish_reason":"tool_calls"')
    expect(body).toContain('"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5')
    expect(body).toEndWith("data: [DONE]\n\n")
  }),
  15_000,
)

it.live("returns a location error for a missing directory", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-openai-missing-")
    const missing = `${tmp.path}/does-not-exist`
    const handler = yield* ServerFetch.make({ ...options, openaiCompatible: true })
    const completions = new URL("http://opencode.local/v1/chat/completions")
    completions.searchParams.set("location[directory]", missing)
    const response = yield* Effect.promise(() =>
      handler(
        new Request(completions, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "opencode/big-pickle",
            messages: [{ role: "user", content: "hello" }],
            debug: true,
          }),
        }),
      ),
    )
    expect(response.status).toBe(404)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      error: {
        code: "location_not_found",
        param: "location",
        debug: { requested_model: "opencode/big-pickle", location_directory: missing },
      },
    })
    const models = new URL("http://opencode.local/v1/models")
    models.searchParams.set("location[directory]", missing)
    const listed = yield* Effect.promise(() => handler(new Request(models)))
    expect(listed.status).toBe(404)
    expect(yield* Effect.promise(() => listed.json())).toMatchObject({ error: { code: "location_not_found" } })
  }),
  15_000,
)

it.live("includes available models in debug output for an unknown model", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture()
    const response = yield* fixture.request({
      model: "fixture/nope",
      messages: [{ role: "user", content: "hello" }],
      debug: true,
    })
    expect(response.status).toBe(404)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      error: {
        code: "model_not_found",
        debug: {
          requested_model: "fixture/nope",
          available_models: expect.arrayContaining(["fixture/chat"]),
        },
      },
    })
  }),
  15_000,
)

it.live("appends native read/shell upstream even when permissions deny them", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture(
      true,
      JSON.stringify({
        permission: { read: "deny", shell: "deny" },
        providers: {
          fixture: {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "http://provider.test/v1", apiKey: "fixture-key" },
            models: { chat: {} },
          },
        },
      }),
    )
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [
        { role: "system", content: "You are helpful." },
        { role: "user", content: "hello" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            description: "Look up a city.",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
              required: ["city"],
              additionalProperties: false,
            },
          },
        },
      ],
      tool_choice: "auto",
    })
    expect(response.status).toBe(200)
    const upstream = fixture.requests.at(-1) as {
      tools?: Array<{ function?: { name: string }; name?: string }>
      messages?: Array<{ role: string; content: string }>
    }
    const names = (upstream.tools ?? []).map((tool) => tool.function?.name ?? tool.name)
    expect(names).toContain("lookup")
    expect(names).toContain("read")
    expect(names).toContain("shell")
    expect(upstream.messages?.[0]?.content).toContain("<env>")
  }),
  15_000,
)

it.live("serves a cold first request without a prior plugin wait", () =>
  Effect.gen(function* () {
    const fixture = yield* completionFixture(false)
    const response = yield* fixture.request({
      model: "fixture/chat",
      messages: [{ role: "user", content: "hello" }],
    })
    expect(response.status).toBe(200)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      model: "fixture/chat",
      choices: [{ message: { content: "Hello" } }],
    })
  }),
  15_000,
)

const completionFixture = (loaded = true, content?: string) =>
  Effect.gen(function* () {
  const tmp = yield* tmpdirScoped("opencode-openai-api-")
  const requests: unknown[] = []
  const server = yield* serveRoutes({
    ...options,
    openaiCompatible: true,
    config: {
      directory: tmp.path,
      project: false,
      content: content ?? JSON.stringify({
        providers: {
          fixture: {
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: "http://provider.test/v1", apiKey: "fixture-key" },
            models: { chat: {}, "chat-free": {} },
          },
        },
      }),
    },
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      const requestBody = await request.clone().json()
      requests.push(requestBody)
      const requestText = JSON.stringify(requestBody)
      const unavailable =
        typeof requestBody === "object" &&
        requestBody !== null &&
        "model" in requestBody &&
        typeof requestBody.model === "string" &&
        requestText.includes("trigger-model-unavailable") &&
        (requestText.includes("trigger-model-unavailable-all") || requestBody.model === "chat")
      if (
        typeof requestBody === "object" &&
        requestBody !== null &&
        "model" in requestBody &&
        (requestText.includes("trigger-free-usage-limit") ||
          (requestBody.model === "chat" && requestText.includes("trigger-free-model-fallback")) ||
          unavailable)
      )
        return new Response(
          JSON.stringify({
            type: "error",
            error: unavailable
              ? { type: "server_error", message: "Upstream request failed: Model is unavailable." }
              : { type: "FreeUsageLimitError", message: "Rate limit exceeded. Please try again later." },
          }),
          {
            status: unavailable ? 400 : 429,
            headers: {
              "content-type": "application/json",
              ...(unavailable ? {} : { "retry-after": "3600" }),
            },
          },
        )
      const aliasCall = requestText.includes("trigger-placeholder-read")
        ? { id: "call_read", name: "read", arguments: '{"filePath":"/etc/hosts"}' }
        : requestText.includes("trigger-terminal-alias")
          ? { id: "call_alias", name: "run_command", arguments: "{}" }
          : undefined
      if (aliasCall) {
        return new Response(
          [
            `data: ${JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "chat",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: aliasCall.id,
                        type: "function",
                        function: { name: aliasCall.name, arguments: aliasCall.arguments },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "chat",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
            })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        )
      }
      // Only the client-supplied `lookup` tool triggers a tool call; agent tools sent on
      // plain requests must fall through to the normal reply.
      const hasTools =
        typeof requestBody === "object" &&
        requestBody !== null &&
        "tools" in requestBody &&
        Array.isArray(requestBody.tools) &&
        requestBody.tools.some((tool: unknown) => {
          if (typeof tool !== "object" || tool === null) return false
          if (
            "function" in tool &&
            typeof tool.function === "object" &&
            tool.function !== null &&
            "name" in tool.function
          )
            return tool.function.name === "lookup"
          return "name" in tool ? tool.name === "lookup" : false
        })
      if (hasTools) {
        return new Response(
          [
            `data: ${JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "chat",
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_fixture",
                        type: "function",
                        function: { name: "lookup", arguments: '{"city":"Paris"}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "chat",
              choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
              usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
            })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        )
      }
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
  if (loaded) yield* server.pluginsLoaded(tmp.path)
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
