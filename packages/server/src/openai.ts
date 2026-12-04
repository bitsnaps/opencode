import { Bus } from "@opencode/core/bus"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { Session } from "@opencode/core/session"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionEvent } from "@opencode/core/session/event"
import { TokenUsage } from "@opencode/schema/token-usage"
import { Clock, Context, Effect, Layer, Ref, Schema, Stream } from "effect"
import type { Pull } from "effect/Pull"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ServerAuth } from "./auth"
import { requestRef } from "./location"
import { authorizedBearerRequest } from "./middleware/authorization"
import type { ServerOptions } from "./options"

const ChatRequest = Schema.Struct({
  model: Schema.String,
  messages: Schema.Array(
    Schema.Struct({
      role: Schema.Literals(["system", "developer", "user", "assistant", "tool"]),
      content: Schema.optional(Schema.NullOr(Schema.String)),
      name: Schema.optional(Schema.String),
      tool_call_id: Schema.optional(Schema.String),
      tool_calls: Schema.optional(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            type: Schema.Literal("function"),
            function: Schema.Struct({
              name: Schema.String,
              arguments: Schema.String,
            }),
          }),
        ),
      ),
    }),
  ),
  stream: Schema.optional(Schema.NullOr(Schema.Boolean)),
  n: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 128 })))),
  max_tokens: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  max_completion_tokens: Schema.optional(Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0)))),
  reasoning_effort: Schema.optional(
    Schema.NullOr(Schema.Literals(["none", "minimal", "low", "medium", "high", "xhigh", "max"])),
  ),
  temperature: Schema.optional(Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 2 })))),
  top_p: Schema.optional(Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })))),
  frequency_penalty: Schema.optional(
    Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: -2, maximum: 2 }))),
  ),
  presence_penalty: Schema.optional(
    Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: -2, maximum: 2 }))),
  ),
  seed: Schema.optional(Schema.NullOr(Schema.Int)),
  stop: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.String,
        Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
      ]),
    ),
  ),
  verbosity: Schema.optional(Schema.NullOr(Schema.Literals(["low", "medium", "high"]))),
  service_tier: Schema.optional(Schema.NullOr(Schema.String)),
  tools: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          type: Schema.Literal("function"),
          function: Schema.Struct({
            name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64), Schema.isPattern(/^[\w-]+$/u)),
            description: Schema.optional(Schema.NullOr(Schema.String)),
            parameters: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
            strict: Schema.optional(Schema.NullOr(Schema.Boolean)),
          }),
        }),
      ).check(Schema.isMaxLength(128)),
    ),
  ),
  tool_choice: Schema.optional(
    Schema.NullOr(
      Schema.Union([
        Schema.Literals(["none", "auto", "required"]),
        Schema.Struct({
          type: Schema.Literal("function"),
          function: Schema.Struct({ name: Schema.String }),
        }),
      ]),
    ),
  ),
  parallel_tool_calls: Schema.optional(Schema.NullOr(Schema.Boolean)),
})

type ChatRequest = typeof ChatRequest.Type
type FunctionCall = { readonly id: string; readonly name: string; readonly arguments: string }
type TerminalEvent =
  | typeof SessionEvent.Execution.Succeeded.Type
  | typeof SessionEvent.Execution.Failed.Type
  | typeof SessionEvent.Execution.Interrupted.Type
const terminalEvents = [
  SessionEvent.Text.Delta,
  SessionEvent.Step.Ended,
  SessionEvent.Tool.Input.Started,
  SessionEvent.Tool.Called,
  SessionEvent.Execution.Succeeded,
  SessionEvent.Execution.Failed,
  SessionEvent.Execution.Interrupted,
] as const

type ObservedEvent =
  | typeof SessionEvent.Text.Delta.Type
  | typeof SessionEvent.Step.Ended.Type
  | typeof SessionEvent.Tool.Input.Started.Type
  | typeof SessionEvent.Tool.Called.Type
  | typeof SessionEvent.Execution.Succeeded.Type
  | typeof SessionEvent.Execution.Failed.Type
  | typeof SessionEvent.Execution.Interrupted.Type
type EventPull = Pull<readonly [ObservedEvent, ...ObservedEvent[]], never, void>

const CompletionTimeout = "2 minutes"

export function routes(options: ServerOptions) {
  if (!options.openaiCompatible) return Layer.empty
  return Layer.merge(
    HttpRouter.add("GET", "/v1/models", (request) => models(request)),
    HttpRouter.add("POST", "/v1/chat/completions", (request) => completion(request)),
  )
}

function models(request: HttpServerRequest.HttpServerRequest) {
  return authorize(request).pipe(
    Effect.flatMap(() =>
      Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        const locationContext = yield* Layer.build(locations.get(requestRef(request)))
        const available = yield* Effect.gen(function* () {
          const models = yield* Model.Service
          return yield* models.available()
        }).pipe(Effect.provideContext(locationContext))
        return HttpServerResponse.jsonUnsafe({
          object: "list",
          data: available.map((model) => ({
            id: `${model.providerID}/${model.id}`,
            object: "model",
            created: 0,
            owned_by: model.providerID,
          })),
        })
      }),
    ),
    Effect.catch((error) => failure(error)),
  )
}

function completion(request: HttpServerRequest.HttpServerRequest) {
  return authorize(request).pipe(
    Effect.flatMap(() => parseBody(request)),
    Effect.flatMap((body) =>
      Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        const sessions = yield* Session.Service
        const instructions = yield* InstructionEntry.Service
        const bus = yield* Bus.Service
        const location = requestRef(request)
        const locationLayer = locations.get(location)
        const locationContext = yield* Layer.build(locationLayer)
        const selected = yield* Effect.gen(function* () {
          const models = yield* Model.Service
          return (yield* models.available()).find((model) => `${model.providerID}/${model.id}` === body.model)
        }).pipe(Effect.provideContext(locationContext))
        if (!selected)
          return yield* failureResponse(
            400,
            `Unknown model "${body.model}". Use an exact model ID from GET /v1/models.`,
          )
        if (body.messages.length === 0)
          return yield* failureResponse(400, 'The "messages" field must contain at least one message.')
        const latest = body.messages.at(-1)
        if (!latest || (latest.role !== "user" && latest.role !== "tool"))
          return yield* failureResponse(400, "The final message must have the user or tool role.")
        if (
          body.messages.some(
            (message) =>
              (message.role === "user" || message.role === "system" || message.role === "developer") &&
              message.content == null,
          )
        )
          return yield* failureResponse(400, "User, system, and developer messages must include text content.")
        if (body.messages.some((message) => message.role === "tool" && !message.tool_call_id))
          return yield* failureResponse(400, 'Tool messages must include "tool_call_id".')
        if (
          body.messages.some(
            (message) =>
            (message.role !== "assistant" && message.tool_calls !== undefined) ||
            (message.role !== "tool" && message.tool_call_id !== undefined),
          )
        )
          return yield* failureResponse(
            400,
            '"tool_calls" is valid only on assistant messages and "tool_call_id" only on tool messages.',
          )
        if (body.messages.some((message) => message.role === "assistant" && message.content == null && !message.tool_calls))
          return yield* failureResponse(400, "Assistant messages must include text content or tool calls.")
        const requestedTool = body.tool_choice
        const ref = { id: selected.id, providerID: selected.providerID }
        const session = yield* sessions.create({ location, model: ref })
        const system = body.messages.filter((message) => message.role === "system" || message.role === "developer")
        if (system.length) {
          yield* instructions.put({
            sessionID: session.id,
            key: InstructionEntry.Key.make("openai-instructions"),
            value: `System and developer instructions from the client (apply them to this response):\n${system
              .map((message) => `${message.role}:\n${message.content}`)
              .join("\n\n")}`,
          })
        }
        const conversation = body.messages.filter((message) => message.role !== "system" && message.role !== "developer")
        const prompt = conversation.length > 1
          ? `Conversation history, in original role order (JSON-encoded):\n${JSON.stringify(conversation.slice(0, -1))}\n\nRespond to the latest message:\n${JSON.stringify(latest)}`
          : latest.content ?? ""
        const requestedChoice =
          requestedTool == null
            ? undefined
            : typeof requestedTool === "string"
              ? { type: requestedTool as "none" | "auto" | "required" }
              : { type: "tool" as const, name: requestedTool.function.name }
        const toolChoice =
          requestedChoice || (body.parallel_tool_calls === false && (body.tools?.length ?? 0) > 0)
            ? {
                ...(requestedChoice ?? { type: "auto" as const }),
                ...(body.parallel_tool_calls === false && body.tools && body.tools.length > 0
                  ? { disableParallelToolUse: true }
                  : {}),
              }
            : undefined
        const toolNames = new Set(body.tools?.map((tool) => tool.function.name) ?? [])
        const pull = yield* Stream.toPull(bus.subscribe(terminalEvents)).pipe(Effect.provideContext(locationContext))
        yield* sessions
          .prompt({
            sessionID: session.id,
            text: prompt,
            metadata: {
              openaiCompatible: {
                maxTokens: body.max_tokens ?? body.max_completion_tokens ?? undefined,
                reasoningEffort: body.reasoning_effort ?? undefined,
                temperature: body.temperature ?? undefined,
                topP: body.top_p ?? undefined,
                frequencyPenalty: body.frequency_penalty ?? undefined,
                presencePenalty: body.presence_penalty ?? undefined,
                seed: body.seed ?? undefined,
                stop: body.stop == null ? undefined : Array.isArray(body.stop) ? body.stop : [body.stop],
                textVerbosity: body.verbosity ?? undefined,
                serviceTier: body.service_tier ?? undefined,
                tools: (body.tools ?? []).map((tool) => ({
                  name: tool.function.name,
                  description: tool.function.description ?? "",
                  inputSchema: tool.function.parameters ?? { type: "object", properties: {} },
                })),
                toolChoice,
              },
            },
          })
          .pipe(Effect.provideContext(locationContext))
        const id = `chatcmpl-${crypto.randomUUID()}`
        const created = Math.floor((yield* Clock.currentTimeMillis) / 1000)
        if (body.stream) {
          const completed = yield* Ref.make(false)
          const finish = yield* Ref.make<string | undefined>(undefined)
          const tokens = yield* Ref.make(emptyUsage())
          const context = Context.merge(yield* Effect.context(), locationContext)
          return streamResponse({
            pull,
            sessionID: session.id,
            id,
            created,
            model: body.model,
            sessions,
            completed,
            finish,
            tokens,
            calls: yield* Ref.make<Array<FunctionCall>>([]),
            toolNames,
            callNames: yield* Ref.make<ReadonlyMap<string, string>>(new Map()),
            context,
          })
        }
        const result = yield* collect(pull, session.id, toolNames).pipe(
          Effect.provideContext(locationContext),
          Effect.onInterrupt(() =>
            sessions.interrupt(session.id).pipe(Effect.provideContext(locationContext), Effect.asVoid),
          ),
          Effect.timeoutOption(CompletionTimeout),
        )
        if (result._tag === "None") {
          yield* sessions.interrupt(session.id).pipe(Effect.provideContext(locationContext))
          return yield* failureResponse(504, "The request timed out while waiting for OpenCode execution.")
        }
        if (result.value.terminal?.type === SessionEvent.Execution.Failed.type)
          return yield* failureResponse(502, result.value.terminal.data.error.message)
        if (result.value.terminal?.type === SessionEvent.Execution.Interrupted.type)
          return yield* failureResponse(502, "OpenCode execution was interrupted.")
        const usage = openAIUsage(result.value.tokens)
        return HttpServerResponse.jsonUnsafe({
          id,
          object: "chat.completion",
          created,
          model: body.model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: result.value.text || (result.value.calls.length > 0 ? null : ""),
                ...(result.value.calls.length > 0
                  ? {
                      tool_calls: result.value.calls.map((call) => ({
                        id: call.id,
                        type: "function",
                        function: { name: call.name, arguments: call.arguments },
                      })),
                    }
                  : {}),
              },
              finish_reason: result.value.calls.length > 0 ? "tool_calls" : finishReason(result.value.finish),
            },
          ],
          ...(usage ? { usage } : {}),
        })
      }),
    ),
    Effect.catch((error) => failure(error)),
  )
}

function parseBody(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    const raw = yield* request.json.pipe(Effect.mapError(() => requestError("Malformed JSON request body.")))
    const record = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))(raw).pipe(
      Effect.mapError(() => requestError("The request body must be a JSON object.")),
    )
    const unsupported = Object.keys(record).find((key) => !Object.hasOwn(ChatRequest.fields, key))
    if (unsupported) return yield* requestError(`Unsupported request field: "${unsupported}".`)
    if (!Array.isArray(record.messages))
      return yield* requestError('The "messages" field must be an array of text messages.')
    for (const [index, item] of record.messages.entries()) {
      const message = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))(item)
      if (message._tag === "None") continue
      const allowed = {
        assistant: ["role", "content", "name", "tool_calls"],
        developer: ["role", "content", "name"],
        system: ["role", "content", "name"],
        tool: ["role", "content", "name", "tool_call_id"],
        user: ["role", "content", "name"],
      }[String(message.value.role)]
      const key = Object.keys(message.value).find((field) => !allowed?.includes(field))
      if (key) return yield* requestError(`Unsupported message field "${key}" at messages[${index}].`)
    }
    const body = yield* Schema.decodeUnknownEffect(ChatRequest)(record).pipe(
      Effect.mapError(() => requestError("One or more Chat Completions request fields have invalid values.")),
    )
    if (body.max_tokens != null && body.max_completion_tokens != null)
      return yield* requestError('Specify only one of "max_tokens" or "max_completion_tokens".')
    if (body.n != null && body.n !== 1)
      return yield* requestError('Only one completion choice is supported; specify "n": 1.')
    if (body.tools?.some((tool) => tool.function.strict === true))
      return yield* requestError('Strict function schemas are not supported; omit "strict" or set it to false.')
    if (body.tools && new Set(body.tools.map((tool) => tool.function.name)).size !== body.tools.length)
      return yield* requestError("Function tool names must be unique.")
    const requestedTool = body.tool_choice
    if (
      typeof requestedTool === "object" &&
      requestedTool !== null &&
      (!body.tools || !body.tools.some((tool) => tool.function.name === requestedTool.function.name))
    )
      return yield* requestError('The selected "tool_choice" must name a tool in "tools".')
    if (body.tool_choice === "required" && !body.tools?.length)
      return yield* requestError('The "required" tool choice requires at least one function in "tools".')
    return body
  })
}

function authorize(request: HttpServerRequest.HttpServerRequest) {
  return Effect.gen(function* () {
    const config = yield* ServerAuth.Config
    if (!ServerAuth.required(config)) return
    if (yield* authorizedBearerRequest(request, config)) return
    return yield* requestError("Authentication required.", 401)
  })
}

function streamResponse<R>(input: {
  pull: EventPull
  sessionID: Session.ID
  id: string
  created: number
  model: string
  sessions: Session.Interface
  completed: Ref.Ref<boolean>
  finish: Ref.Ref<string | undefined>
  tokens: Ref.Ref<TokenUsage.Info>
  calls: Ref.Ref<Array<FunctionCall>>
  toolNames: ReadonlySet<string>
  callNames: Ref.Ref<ReadonlyMap<string, string>>
  context: Context.Context<R>
}) {
  const encode = (delta: unknown, reason: string | null, usage?: ReturnType<typeof openAIUsage>) =>
    `data: ${JSON.stringify({
      id: input.id,
      object: "chat.completion.chunk",
      created: input.created,
      model: input.model,
      choices: [{ index: 0, delta, finish_reason: reason }],
      ...(usage ? { usage } : {}),
    })}\n\n`
  const events = Stream.fromPull(Effect.succeed(input.pull)).pipe(
    Stream.filter((event) => event.data.sessionID === input.sessionID),
    Stream.takeUntil(isTerminal),
    Stream.mapEffect((event) =>
      Effect.gen(function* () {
        if (event.type === SessionEvent.Text.Delta.type) return encode({ content: event.data.delta }, null)
        if (event.type === SessionEvent.Step.Ended.type) {
          yield* Ref.set(input.finish, event.data.finish)
          yield* Ref.update(input.tokens, (tokens) => addUsage(tokens, event.data.tokens))
          return ""
        }
        if (event.type === SessionEvent.Tool.Input.Started.type) {
          const names = yield* Ref.get(input.callNames)
          yield* Ref.set(input.callNames, new Map(names).set(event.data.id, event.data.name))
          return ""
        }
        if (event.type === SessionEvent.Tool.Called.type) {
          const name = (yield* Ref.get(input.callNames)).get(event.data.id)
          if (!event.data.executed || !name || !input.toolNames.has(name)) return ""
          const call = {
            id: event.data.id,
            name,
            arguments: JSON.stringify(event.data.input),
          }
          const calls = yield* Ref.get(input.calls)
          yield* Ref.set(input.calls, [...calls, call])
          return encode(
            {
              tool_calls: [
                {
                  index: calls.length,
                  id: call.id,
                  type: "function",
                  function: { name: call.name, arguments: call.arguments },
                },
              ],
            },
            null,
          )
        }
        if (event.type === SessionEvent.Execution.Succeeded.type) {
          yield* Ref.set(input.completed, true)
          return (
            encode(
              {},
              (yield* Ref.get(input.calls)).length > 0 ? "tool_calls" : finishReason(yield* Ref.get(input.finish)),
              openAIUsage(yield* Ref.get(input.tokens)),
            ) +
            "data: [DONE]\n\n"
          )
        }
        yield* Ref.set(input.completed, true)
        const message =
          event.type === SessionEvent.Execution.Failed.type
            ? event.data.error.message
            : "OpenCode execution was interrupted."
        return `data: ${JSON.stringify({ error: { message, type: "server_error" } })}\n\ndata: [DONE]\n\n`
      }),
    ),
    Stream.filter((chunk) => chunk !== ""),
    Stream.timeoutOrElse({
      duration: CompletionTimeout,
      orElse: () =>
        Stream.make(
          `data: ${JSON.stringify({ error: { message: "The request timed out.", type: "server_error" } })}\n\ndata: [DONE]\n\n`,
        ),
    }),
    Stream.ensuring(
      Effect.gen(function* () {
        if (!(yield* Ref.get(input.completed)))
          yield* input.sessions
            .interrupt(input.sessionID)
            .pipe(
              Effect.provideContext(input.context),
              Effect.catch((error) =>
                Effect.logWarning("Could not interrupt disconnected OpenAI-compatible request", { error }),
              ),
            )
      }),
    ),
  )
  const body = Stream.concat(Stream.make(encode({ role: "assistant" }, null)), events).pipe(
    Stream.provideContext(input.context),
    Stream.encodeText,
  )
  return HttpServerResponse.stream(body, {
    contentType: "text/event-stream",
    headers: {
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      "X-Content-Type-Options": "nosniff",
    },
  })
}

function collect(pull: EventPull, sessionID: Session.ID, toolNames: ReadonlySet<string>) {
  return Stream.runFold(
    Stream.fromPull(Effect.succeed(pull)).pipe(
      Stream.filter((event) => event.data.sessionID === sessionID),
      Stream.takeUntil(isTerminal),
    ),
    () => ({
      text: "",
      finish: undefined as string | undefined,
      terminal: undefined as TerminalEvent | undefined,
      tokens: emptyUsage(),
      calls: [] as Array<FunctionCall>,
      callNames: new Map<string, string>(),
    }),
    (state, event) => {
      const name =
        event.type === SessionEvent.Tool.Called.type ? state.callNames.get(event.data.id) : undefined
      return {
        text: event.type === SessionEvent.Text.Delta.type ? state.text + event.data.delta : state.text,
        finish: event.type === SessionEvent.Step.Ended.type ? event.data.finish : state.finish,
        terminal: isTerminal(event) ? event : state.terminal,
        tokens: event.type === SessionEvent.Step.Ended.type ? addUsage(state.tokens, event.data.tokens) : state.tokens,
        callNames:
          event.type === SessionEvent.Tool.Input.Started.type
            ? new Map(state.callNames).set(event.data.id, event.data.name)
            : state.callNames,
        calls:
          event.type === SessionEvent.Tool.Called.type &&
          event.data.executed &&
          name &&
          toolNames.has(name)
            ? [
                ...state.calls,
                {
                  id: event.data.id,
                  name,
                  arguments: JSON.stringify(event.data.input),
                },
              ]
            : state.calls,
      }
    },
  )
}

function isTerminal(event: ObservedEvent): event is TerminalEvent {
  return (
    event.type === SessionEvent.Execution.Succeeded.type ||
    event.type === SessionEvent.Execution.Failed.type ||
    event.type === SessionEvent.Execution.Interrupted.type
  )
}

function openAIUsage(tokens: TokenUsage.Info) {
  const prompt = tokens.input + tokens.cache.read + tokens.cache.write
  const completion = tokens.output + tokens.reasoning
  if (prompt + completion === 0) return undefined
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

function emptyUsage(): TokenUsage.Info {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
}

function addUsage(left: TokenUsage.Info, right: TokenUsage.Info): TokenUsage.Info {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    reasoning: left.reasoning + right.reasoning,
    cache: {
      read: left.cache.read + right.cache.read,
      write: left.cache.write + right.cache.write,
    },
  }
}

function finishReason(reason: string | undefined) {
  if (reason === "length") return "length"
  if (reason === "content-filter") return "content_filter"
  return "stop"
}

function failure(error: unknown) {
  if (error instanceof RequestError) return failureResponse(error.status, error.message)
  return failureResponse(500, "OpenCode could not complete the request.")
}

function failureResponse(status: number, message: string) {
  return Effect.succeed(
    HttpServerResponse.jsonUnsafe(
      { error: { message, type: status === 401 ? "authentication_error" : "invalid_request_error" } },
      { status, headers: status === 401 ? { "www-authenticate": "Bearer" } : undefined },
    ),
  )
}

function requestError(message: string, status = 400) {
  return new RequestError({ message, status })
}

class RequestError extends Schema.TaggedError<RequestError>()("OpenAI.RequestError", {
  message: Schema.String,
  status: Schema.Int,
}) {}
